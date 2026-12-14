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
  fast: { active: 1000, list: 2500, idle: 7000 },
  normal: { active: 1500, list: 3800, idle: 10000 },
  eco: { active: 3000, list: 6000, idle: 14000 },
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

    this.openRoomId = null;
    this.knownUserVer = 0;
    this.knownRoomVer = 0;
    this.lastSeq = 0;
    this.lastActivity = Date.now();
    this.lastFullCheck = Date.now();
    this.syncSpeed = SPEED_MAP[syncSpeed] ? syncSpeed : 'fast';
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
    this.generation += 1;
    this.openRoomId = roomId || null;
    this.knownRoomVer = knownRoomVer || 0;
    this.lastSeq = lastSeq || 0;
    this.lastFullCheck = Date.now();
    this.touch();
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
    this.schedule(80);
  }

  stop() {
    this.running = false;
    clearTimeout(this.timer);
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
      // 백그라운드 전환 즉시 서버 viewing 상태 해제 → 바로 푸시 수신 가능
      sendBackgroundPresenceClear();
    }
  };

  _onPageHide = () => {
    clearTimeout(this.timer);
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
    this.schedule(20);
  }

  _nextDelay() {
    if (document.visibilityState !== 'visible') return null;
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

    // 15초마다 한 번은 강제로 roomVer=0을 보내 GAS CacheService 초기화로 인한 누락 방지
    const now = Date.now();
    const shouldForce = this.forceRefreshNext || (Boolean(reqRoomId) && now - this.lastFullCheck > 15000);
    this.forceRefreshNext = false;
    if (shouldForce) this.lastFullCheck = now;

    try {
      const res = await callApi(
        'sync',
        {
          knownUserVer: shouldForce ? 0 : this.knownUserVer,
          openRoomId: reqRoomId,
          knownRoomVer: shouldForce ? 0 : this.knownRoomVer,
          lastSeq: this.lastSeq,
        },
        { retries: 1, timeoutMs: 12000 }
      );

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
      this.inFlight = false;
      if (this.running && document.visibilityState === 'visible') {
        if (this.pendingImmediate) {
          this.pendingImmediate = false;
          this.schedule(40);
        } else {
          this.schedule();
        }
      }
    }
  }
}
