/**
 * 초고속 실시간 동기화 엔진 (SyncEngine v2)
 * - 중복 요청(레이스 컨디션) 완전 차단 (inFlight + generation + pendingImmediate)
 * - 푸시 수신 / 창 복귀 / 네트워크 복구 시 즉시 동기화(syncNow)
 * - GAS CacheService 증발 시에도 메시지가 누락되지 않도록 주기적 강제 버전 재검증
 * - 앱이 백그라운드로 내려가면 sendBeacon으로 즉시 서버 viewing 상태 해제 → 모바일 푸시 누락 방지
 */
import { CONFIG } from '../config.js';
import { callApi, sendBackgroundPresenceClear } from './api.js';

const SPEED_MAP = {
  fast: { active: 250, list: 1500, idle: 5000 },
  normal: { active: 600, list: 2500, idle: 8000 },
  eco: { active: 2000, list: 5000, idle: 12000 },
};

export class SyncEngine {
  constructor(onUpdate, syncSpeed = 'fast') {
    this.onUpdate = onUpdate;
    this.timer = null;
    this.running = false;
    this.inFlight = false;
    this.pendingImmediate = false;
    this.forceRefreshNext = false;
    this.generation = 0;
    this.abortCtrl = null;

    this.openRoomId = null;
    this.knownUserVer = 0;
    this.knownRoomVer = 0;
    this.lastSeq = 0;
    this.lastActivity = Date.now();
    this.lastRoomCheck = Date.now();
    this.syncSpeed = SPEED_MAP[syncSpeed] ? syncSpeed : 'fast';
    this.realtimeBacked = false;
  }

  setRealtimeBacked(enabled) {
    const next = Boolean(enabled);
    if (this.realtimeBacked === next) return;
    this.realtimeBacked = next;
    if (this.running && !this.inFlight) {
      this.schedule();
    }
  }

  _abortInFlight() {
    if (this.abortCtrl) {
      try {
        this.abortCtrl.abort();
      } catch {}
      this.abortCtrl = null;
    }
  }

  setSyncSpeed(speed) {
    if (SPEED_MAP[speed]) {
      this.syncSpeed = speed;
      if (this.running && !this.inFlight) {
        this.schedule();
      }
    }
  }

  touch() {
    this.lastActivity = Date.now();
  }

  setOpenRoom(roomId, lastSeq = 0, knownRoomVer = 0) {
    const roomChanged = this.openRoomId !== (roomId || null);
    this.generation += 1;
    this.openRoomId = roomId || null;
    this.knownRoomVer = knownRoomVer || 0;
    this.lastSeq = lastSeq || 0;
    this.lastRoomCheck = Date.now();
    this.touch();
    if (roomChanged) this._abortInFlight();
    if (this.running) {
      this.syncNow(false);
    }
  }

  start() {
    if (this.running || CONFIG.MOCK_MODE) return;
    this.running = true;
    this.touch();
    document.addEventListener('visibilitychange', this._onVis);
    window.addEventListener('focus', this._onFocus);
    window.addEventListener('online', this._onOnline);
    window.addEventListener('pagehide', this._onPageHide);
    window.addEventListener('pointerdown', this._onActivity, { passive: true });
    window.addEventListener('keydown', this._onActivity, { passive: true });
    window.addEventListener('touchstart', this._onActivity, { passive: true });
    this.schedule(60);
  }

  stop() {
    this.running = false;
    clearTimeout(this.timer);
    this._abortInFlight();
    document.removeEventListener('visibilitychange', this._onVis);
    window.removeEventListener('focus', this._onFocus);
    window.removeEventListener('online', this._onOnline);
    window.removeEventListener('pagehide', this._onPageHide);
    window.removeEventListener('pointerdown', this._onActivity);
    window.removeEventListener('keydown', this._onActivity);
    window.removeEventListener('touchstart', this._onActivity);
  }

  _onActivity = () => {
    this.lastActivity = Date.now();
  };

  _onVis = () => {
    if (document.visibilityState === 'visible') {
      this.touch();
      // 백그라운드에서 복귀 시 캐시 버전 미스 방지를 위해 강제 재확인
      this.syncNow(true);
    } else {
      clearTimeout(this.timer);
      // 진행 중이던 sync 요청을 먼저 중단해야 서버 viewing 상태가 다시 덮어써지지 않음
      this._abortInFlight();
      // 백그라운드 전환 즉시 서버 viewing 상태 해제 → 바로 푸시 수신 가능
      sendBackgroundPresenceClear();
    }
  };

  _onPageHide = () => {
    clearTimeout(this.timer);
    this._abortInFlight();
    sendBackgroundPresenceClear();
  };

  _onFocus = () => {
    if (document.visibilityState === 'visible') {
      this.touch();
      this.syncNow(false);
    }
  };

  _onOnline = () => {
    if (document.visibilityState === 'visible') {
      this.touch();
      this.syncNow(true);
    }
  };

  /** 즉시 1회 동기화 요청 (푸시 수신 / 방 복귀 / 메시지 전송 직후 등) */
  syncNow(forceRefresh = false) {
    if (!this.running || document.visibilityState !== 'visible') return;
    if (forceRefresh) this.forceRefreshNext = true;
    if (this.inFlight) {
      this.pendingImmediate = true;
      return;
    }
    this.schedule(15);
  }

  _nextDelay() {
    if (document.visibilityState !== 'visible') return null;
    if (this.realtimeBacked) {
      // Firebase Firestore 실시간 소켓 연결 중: GAS는 백그라운드 정합성 확인만 가볍게 수행
      const idleMs = Date.now() - this.lastActivity;
      if (idleMs > CONFIG.POLL_INTERVALS.IDLE_THRESHOLD) return 35000;
      return this.openRoomId ? 12000 : 20000;
    }
    const profile = SPEED_MAP[this.syncSpeed] || SPEED_MAP.fast;
    const idleMs = Date.now() - this.lastActivity;
    const base = this.openRoomId ? profile.active : profile.list;
    if (idleMs > CONFIG.POLL_INTERVALS.IDLE_THRESHOLD) {
      return profile.idle;
    }
    return base;
  }

  schedule(ms) {
    clearTimeout(this.timer);
    if (!this.running) return;
    const wait = ms ?? this._nextDelay();
    if (wait === null) return;
    this.timer = setTimeout(() => this.tick(), wait);
  }

  async tick() {
    if (!this.running || document.visibilityState !== 'visible') return;
    if (this.inFlight) {
      this.pendingImmediate = true;
      return;
    }

    this.inFlight = true;
    const reqGen = this.generation;
    const reqRoomId = this.openRoomId;
    const ctrl = typeof AbortController !== 'undefined' ? new AbortController() : null;
    this.abortCtrl = ctrl;

    const now = Date.now();
    // 명시적 강제 복귀(백그라운드 복귀/네트워크 복구) 시에만 userVer 포함 전체 재확인,
    // 평상시에는 45초마다 현재 방(roomVer)만 가볍게 재검증해 불필요한 전체 시트 스캔 방지!
    const forceFull = this.forceRefreshNext;
    const periodicRoomCheck = Boolean(reqRoomId) && now - this.lastRoomCheck > 45000;
    this.forceRefreshNext = false;
    if (forceFull || periodicRoomCheck) this.lastRoomCheck = now;

    try {
      const res = await callApi(
        'sync',
        {
          knownUserVer: forceFull ? 0 : this.knownUserVer,
          openRoomId: reqRoomId,
          knownRoomVer: forceFull || periodicRoomCheck ? 0 : this.knownRoomVer,
          lastSeq: this.lastSeq,
        },
        { retries: 0, timeoutMs: 10000, signal: ctrl?.signal }
      );

      if (res.aborted) return;

      // 요청 도중 사용자가 다른 방으로 이동했다면 이전 응답의 방 버전은 무시
      if (res.ok && res.data) {
        if (res.data.userVer) this.knownUserVer = res.data.userVer;
        if (reqGen === this.generation && reqRoomId === this.openRoomId) {
          if (res.data.roomVer) this.knownRoomVer = res.data.roomVer;
          if (Array.isArray(res.data.newMessages) && res.data.newMessages.length > 0) {
            this.touch();
          }
          if (this.onUpdate) this.onUpdate(res.data, reqRoomId);
        } else if (res.data.rooms && this.onUpdate) {
          this.onUpdate({ rooms: res.data.rooms }, null);
        }
      }
    } finally {
      if (this.abortCtrl === ctrl) this.abortCtrl = null;
      this.inFlight = false;
      if (this.running && document.visibilityState === 'visible') {
        if (this.pendingImmediate) {
          this.pendingImmediate = false;
          this.schedule(25);
        } else {
          this.schedule();
        }
      }
    }
  }
}
