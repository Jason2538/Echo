/**
 * Echo 메신저 메인 애플리케이션 — 실제 Google Apps Script & Google Drive 연동
 * - 인플레이스 DOM 패치로 모바일·태블릿 키보드 깜빡임/사라짐 완전 방지
 * - VisualViewport 높이 동기화(--app-vh)로 가상 키보드 열림/닫힘 시 레이아웃 안정화
 * - SyncEngine v2 + 푸시 수신 즉시 동기화(syncNow) + 낙관적 전송 중복 제거
 * - 앱 시작/로그인 시 백그라운드 푸시 토큰 자동 동기화 및 서비스워커 상태 공유
 */
import { callApi, getToken, getTokenSync, setToken, setCustomGasUrl, onConnectionChange } from './api.js';
import { SyncEngine } from './sync.js';
import { loadPrefs, loadPrefsSync, savePrefs, applyPrefsToDom, kvGet, kvGetSync, kvSet, kvDel } from './store.js';
import {
  el,
  icon,
  avatarEl,
  showToast,
  showInAppBanner,
  playChime,
  vibrateDevice,
  isQuietHoursNow,
  openSheet,
} from './ui/dom.js';
import { renderAuthScreen } from './auth.js';
import { renderDiscordChat } from './chat.js';
import { renderAppleApp } from './apple-ui.js';
import { openExpandedSettingsModal } from './settings-modal.js';
import {
  registerServiceWorker,
  drainPendingPushMessages,
  ensurePushSynced,
  verifyPushSubscriptionHealth,
  requestNotificationPermission,
  updateAppBadge,
  setNotificationRoomHandler,
  setPushReceivedHandler,
  setPrefsProvider,
  notifySwActiveRoom,
  syncPrefsToSw,
  initPwaInstallPrompt,
  canInstallPwa,
  promptPwaInstall,
  onPwaInstallStateChange,
} from './push.js';
import {
  initRealtimeEngine,
  isRealtimeConnected,
  onRealtimeStatusChange,
  subscribeRealtimeRoom,
  unsubscribeRealtimeRoom,
  subscribeRealtimeInbox,
  stopRealtimeEngine,
  publishRealtimeMessage,
  confirmRealtimeMessage,
  publishRealtimeTyping,
  publishRealtimeRead,
  publishRealtimeRoomEvent,
  syncUserDirectoryProfile,
  syncKnownUsersToDirectory,
  subscribeAdminBroadcast,
  subscribeMyAdminAccountState,
} from './realtime-fb.js';

/** 관리자 계정(lee0503 → lsj0503 / 이서준 → ㅇㅅㅈ / admin) 클라이언트 정규화 */
function normalizeAccount(u) {
  if (!u || typeof u !== 'object') return u;
  const lid = String(u.loginId || '').toLowerCase();
  const isTargetAdmin = lid === 'lee0503' || lid === 'lsj0503';
  if (!isTargetAdmin && u.displayName !== '이서준') return u;
  return {
    ...u,
    loginId: isTargetAdmin ? 'lsj0503' : u.loginId,
    displayName: !u.displayName || u.displayName === '이서준' ? 'ㅇㅅㅈ' : u.displayName,
    role: isTargetAdmin ? 'admin' : u.role || 'member',
  };
}

function normalizeRooms(rooms) {
  return (rooms || []).map((r) => {
    const members = (r.members || []).map((m) => normalizeAccount(m));
    const title = r.title === '이서준' ? 'ㅇㅅㅈ' : r.title;
    return { ...r, title, members };
  });
}

function normalizeMessages(messages) {
  return (messages || []).map((m) => {
    if (!m) return m;
    if (m.senderName === '이서준' || (state.me?.loginId === 'lsj0503' && m.senderId === state.me.userId && m.senderName === '이서준')) {
      return { ...m, senderName: state.me?.displayName || 'ㅇㅅㅈ' };
    }
    return m;
  });
}

function syncMigratedProfileIfNeeded(rawUser) {
  if (!rawUser) return;
  const lid = String(rawUser.loginId || '').toLowerCase();
  if ((lid === 'lee0503' || lid === 'lsj0503') && rawUser.displayName === '이서준') {
    callApi(
      'updateProfile',
      { displayName: 'ㅇㅅㅈ', statusMessage: rawUser.statusMessage || '' },
      { retries: 1 }
    ).catch(() => {});
  }
}

let prefs = null;
let syncEngine = null;
let connectionStatus = 'online';

const state = {
  me: null,
  friends: [],
  rooms: [],
  messagesByRoom: {},
  memberReadByRoom: {},
  typingByRoom: {},
  storage: { usedBytes: 0, limitBytes: 15 * 1024 * 1024 * 1024 },
};

// 방별 임시 입력 내용 (키보드/화면 전환 시에도 입력 중인 글 보존)
const draftByRoom = {};

// 현재 선택된 뷰
let activeMode = 'home'; // 'home' (DM & 친구) | 'groups' (그룹 서버)
let homeView = 'friends'; // 'friends' | 'dm'
let activeRoomId = null;
let showMembers = window.innerWidth >= 1024;
let mobileNavOpen = window.innerWidth < 768;
let markReadTimer = null;

// 현재 마운트된 채팅 뷰 핸들 (키보드/입력창 파괴 없이 인플레이스 업데이트!)
let mountedChatApi = null;
let mountedAppleApi = null;
let mountedSidebarNodes = null;
let lastWindowWidth = window.innerWidth;
let pushBannerDismissed = false;

// 같은 기기 내 여러 탭/창 간 초저지연(<5ms) 메시지 동기화 채널
const realtimeChannel = typeof BroadcastChannel !== 'undefined' ? new BroadcastChannel('echo_realtime_v1') : null;
if (realtimeChannel) {
  realtimeChannel.onmessage = (ev) => {
    const msg = ev.data || {};
    if (msg.type === 'NEW_MESSAGE' && msg.roomId && msg.message && state.me) {
      injectInstantMessage(msg.roomId, msg.message, { fromPush: false });
    }
  };
}

const hydratedRoomsFromCache = new Set();

/** 방별 로컬 메시지 캐시를 0ms 동기 복원 (푸시 메시지가 먼저 들어와도 기존 50개 캐시 보존!) */
function hydrateRoomCacheSync(roomId) {
  if (!roomId || hydratedRoomsFromCache.has(roomId)) return;
  hydratedRoomsFromCache.add(roomId);
  const syncCached = kvGetSync(`msgs_${roomId}`, null);
  if (Array.isArray(syncCached) && syncCached.length > 0) {
    mergeRoomMessages(roomId, normalizeMessages(syncCached));
  }
}

/** FCM 푸시 또는 동일 기기 탭에서 도착한 메시지를 폴링 대기 없이 즉시 화면에 반영 */
function injectInstantMessage(roomId, rawMsg, { fromPush = false } = {}) {
  if (!roomId || !rawMsg) return false;
  hydrateRoomCacheSync(roomId);
  const normalized = normalizeMessages([rawMsg])[0];
  const { addedOrUpdated, maxSeq } = mergeRoomMessages(roomId, [normalized]);

  const targetRoom = state.rooms.find((r) => r.roomId === roomId);
  if (targetRoom) {
    targetRoom.lastMessagePreview =
      normalized.text ? String(normalized.text).slice(0, 80) : normalized.fileName || '새 메시지';
    targetRoom.lastMessageAt = normalized.createdAt || Date.now();
    if (roomId !== activeRoomId && normalized.senderId !== state.me?.userId && addedOrUpdated) {
      targetRoom.unreadCount = (targetRoom.unreadCount || 0) + 1;
    }
  }

  if (addedOrUpdated) {
    const list = state.messagesByRoom[roomId] || [];
    kvSet(`msgs_${roomId}`, list.slice(-50));
  }

  if (roomId === activeRoomId) {
    if (syncEngine && maxSeq > 0) syncEngine.lastSeq = Math.max(syncEngine.lastSeq, maxSeq);
    if (maxSeq > 0) scheduleMarkRead(roomId, maxSeq);
    if (addedOrUpdated && !patchActiveRoomMessages(roomId, false)) {
      render();
    }
  } else if (addedOrUpdated) {
    patchDiscordSidebarOnly();
  }

  if (fromPush && syncEngine && !isRealtimeConnected()) {
    // 메시지는 이미 화면에 즉시 반영됐으므로 가벼운 동기화로 읽음·방 목록만 정합성 맞춤
    syncEngine.syncNow(false);
  }
  return addedOrUpdated;
}

/** 방의 나를 제외한 수신 대상 userId 목록 추출 */
function getRoomRecipientIds(roomId) {
  const room = state.rooms.find((r) => r.roomId === roomId);
  if (!room?.members) return [];
  return room.members.map((m) => m.userId).filter((uid) => uid && uid !== state.me?.userId);
}

/** Firestore 관리자 디렉토리에 내 계정 + 알고 있는 친구/방 멤버 비차단 동기화 */
function syncAdminDirectoryNow() {
  if (!state.me?.userId || !isRealtimeConnected()) return;
  const pushOn =
    typeof Notification !== 'undefined' &&
    Notification.permission === 'granted' &&
    prefs?.notifications !== false;
  syncUserDirectoryProfile(state.me, {
    pushRegistered: pushOn,
    roomsCount: (state.rooms || []).length,
  });
  const known = [];
  for (const f of state.friends || []) if (f?.userId) known.push(f);
  for (const r of state.rooms || []) {
    for (const m of r.members || []) if (m?.userId && m.userId !== state.me.userId) known.push(m);
  }
  if (known.length > 0) syncKnownUsersToDirectory(known);
}

/** Firebase 실시간 인박스 + 공지 + 계정 권한 구독 연결 (다른 방 새 메시지 ~50ms 즉시 반영) */
function attachRealtimeInbox() {
  if (!state.me?.userId || !isRealtimeConnected()) return;
  syncAdminDirectoryNow();

  subscribeAdminBroadcast(state.me.userId, (bc) => {
    const title = bc?.title || 'Echo 공지사항';
    const body = bc?.body || '';
    if (!body) return;
    if (prefs?.sound !== false) playChime(prefs?.soundStyle || 'chime');
    if (prefs?.vibration !== false) vibrateDevice([120, 60, 120]);
    showInAppBanner({ title, body });
    try {
      if (typeof Notification !== 'undefined' && Notification.permission === 'granted' && navigator.serviceWorker?.controller) {
        navigator.serviceWorker.controller.postMessage({
          type: 'LOCAL_TEST_NOTIFICATION',
          delayMs: 0,
          title,
          body,
        });
      }
    } catch {}
  });

  subscribeMyAdminAccountState(state.me.userId, async (u) => {
    if (!state.me || String(u.userId) !== String(state.me.userId)) return;
    if (u.deleted) {
      showToast('관리자에 의해 계정이 정지되었습니다.');
      stopRealtimeEngine();
      if (syncEngine) syncEngine.stop();
      await setToken(null);
      state.me = null;
      activeRoomId = null;
      render();
      return;
    }
    if (u.editedByAdmin) {
      let changed = false;
      if (u.displayName && u.displayName !== state.me.displayName) {
        state.me.displayName = u.displayName;
        changed = true;
      }
      if (u.loginId && u.loginId !== state.me.loginId) {
        state.me.loginId = u.loginId;
        changed = true;
      }
      if (u.role && u.role !== state.me.role) {
        state.me.role = u.role;
        changed = true;
      }
      if (changed) {
        saveAppSnapshot();
        render();
      }
    }
  });

  subscribeRealtimeInbox(state.me.userId, (evt) => {
    if (!evt?.roomId || evt.senderId === state.me?.userId) return;
    const hasRoom = state.rooms.some((r) => r.roomId === evt.roomId);
    if (!hasRoom) {
      loadInitialData({ background: true });
      return;
    }
    const added = evt.message
      ? injectInstantMessage(evt.roomId, evt.message, { fromPush: false })
      : false;
    if (evt.roomId !== activeRoomId && added) {
      const targetRoom = state.rooms.find((r) => r.roomId === evt.roomId);
      if (targetRoom && !targetRoom.muted && !isQuietHoursNow(prefs)) {
        if (prefs?.sound !== false) playChime(prefs?.soundStyle || 'chime');
        if (prefs?.vibration !== false) vibrateDevice([90, 40, 90]);
        showInAppBanner({
          title: targetRoom.title || evt.senderName || 'Echo',
          body: prefs?.hidePreview ? '새 메시지가 도착했습니다' : evt.preview || '새 메시지',
          onClick: () => selectRoom(evt.roomId, true),
        });
      }
      updateTotalBadge();
    }
  });
}

/** 현재 활성 채팅방에 Firebase 실시간 소켓(~50ms) 연결 */
function attachRealtimeForRoom(roomId) {
  if (!roomId || !state.me?.userId || !isRealtimeConnected()) {
    unsubscribeRealtimeRoom();
    return;
  }
  let initialSnapshotDone = false;
  subscribeRealtimeRoom(roomId, state.me.userId, {
    onMessages: (rid, msgs) => {
      if (rid !== activeRoomId) return;
      hydrateRoomCacheSync(rid);
      const prevLen = (state.messagesByRoom[rid] || []).length;
      const { addedOrUpdated, maxSeq } = mergeRoomMessages(rid, normalizeMessages(msgs));
      if (addedOrUpdated) {
        const list = state.messagesByRoom[rid] || [];
        kvSet(`msgs_${rid}`, list.slice(-50));
        const latest = list[list.length - 1];
        const targetRoom = state.rooms.find((r) => r.roomId === rid);
        if (targetRoom && latest) {
          targetRoom.lastMessagePreview = latest.text
            ? String(latest.text).slice(0, 80)
            : latest.fileName || '새 메시지';
          targetRoom.lastMessageAt = latest.createdAt || Date.now();
        }
        if (syncEngine && maxSeq > 0) syncEngine.lastSeq = Math.max(syncEngine.lastSeq, maxSeq);
        if (maxSeq > 0) scheduleMarkRead(rid, maxSeq);
        if (!patchActiveRoomMessages(rid, false)) render();

        if (initialSnapshotDone && list.length > prevLen && latest && latest.senderId !== state.me?.userId) {
          if (!isQuietHoursNow(prefs) && prefs?.sound !== false) {
            playChime(prefs?.soundStyle || 'chime');
          }
        }
      }
      initialSnapshotDone = true;
    },
    onTyping: (rid, names) => {
      if (rid !== activeRoomId) return;
      const prev = (state.typingByRoom[rid] || []).join(',');
      if (prev !== names.join(',')) {
        state.typingByRoom[rid] = names;
        patchActiveRoomTyping(rid);
      }
    },
    onReads: (rid, readMap) => {
      if (rid !== activeRoomId) return;
      const cur = state.memberReadByRoom[rid] || (state.memberReadByRoom[rid] = {});
      let changed = false;
      for (const [uid, seq] of Object.entries(readMap)) {
        if (seq > (cur[uid] || 0)) {
          cur[uid] = seq;
          changed = true;
        }
      }
      if (changed) patchActiveRoomMessages(rid, false);
    },
    onRoomEvent: (rid) => {
      if (rid === activeRoomId) {
        selectRoom(rid, false);
      }
    },
  });
}

onRealtimeStatusChange(({ connected }) => {
  syncEngine?.setRealtimeBacked(connected);
  if (connected && state.me) {
    attachRealtimeInbox();
    if (activeRoomId) attachRealtimeForRoom(activeRoomId);
  }
});

/** 로그인/방/친구 스냅샷 로컬 저장 (알림 클릭 콜드 스타트 0초 복원용) */
function saveAppSnapshot() {
  if (!state.me) return;
  kvSet('app_snapshot', {
    me: state.me,
    rooms: state.rooms.slice(0, 60),
    friends: state.friends.slice(0, 120),
    savedAt: Date.now(),
  });
}

/** 서비스워커 인박스에 쌓인 백그라운드 푸시 메시지를 0ms에 가깝게 회수해 화면에 즉시 반영 */
async function drainAndApplyPushInbox({ triggerSync = false } = {}) {
  const pending = await drainPendingPushMessages();
  if (!pending.length) return 0;
  let count = 0;
  for (const pm of pending) {
    if (pm?.roomId) {
      if (injectInstantMessage(pm.roomId, pm, { fromPush: false })) count += 1;
    }
  }
  if (triggerSync && syncEngine) {
    syncEngine.syncNow(false);
  }
  return count;
}

/** 알림 클릭(OPEN_ROOM) 시 해당 방 + 알림 메시지를 즉시 표시 */
async function openRoomFromNotification(roomId, pushMessage = null) {
  if (!roomId || !state.me) return;
  if (pushMessage && pushMessage.roomId === roomId) {
    injectInstantMessage(roomId, pushMessage, { fromPush: false });
  }
  // 방이 캐시에 있으면 0ms 즉시 열기, 없으면 서버 방 목록 로드 후 열기
  if (state.rooms.some((r) => r.roomId === roomId)) {
    selectRoom(roomId, true, false, pushMessage);
  } else {
    await loadInitialData({ background: false });
    if (state.rooms.some((r) => r.roomId === roomId)) {
      selectRoom(roomId, true, false, pushMessage);
    }
  }
  drainAndApplyPushInbox({ triggerSync: false });
}

/** 알림 권한이 이미 허용되어 있으면 자동으로 백그라운드 FCM 토큰 동기화 */
async function autoSyncPushIfPermitted() {
  if (typeof Notification === 'undefined') return;
  if (Notification.permission === 'granted' && !prefs?.notificationsUserDisabled) {
    if (!prefs?.notifications) {
      prefs = await savePrefs({ notifications: true });
      syncPrefsToSw(prefs);
    }
    ensurePushSynced({ silent: true });
  }
}

/** 모바일/태블릿 가상 키보드 높이 추적 (DOM 재렌더링 없이 CSS 변수만 갱신) */
function setupVisualViewportSync() {
  const applyHeight = () => {
    const vv = window.visualViewport;
    const h = vv ? vv.height : window.innerHeight;
    document.documentElement.style.setProperty('--app-vh', `${Math.round(h)}px`);
    // iOS Safari에서 키보드 올라올 때 body가 밀리는 현상 방지
    if (vv && vv.offsetTop > 0) {
      window.scrollTo(0, 0);
    }
  };
  applyHeight();
  if (window.visualViewport) {
    window.visualViewport.addEventListener('resize', applyHeight);
    window.visualViewport.addEventListener('scroll', applyHeight);
  }
  window.addEventListener('orientationchange', () => setTimeout(applyHeight, 120));
}

onConnectionChange((st) => {
  connectionStatus = st;
  if (mountedSidebarNodes?.statusEl && state.me) {
    mountedSidebarNodes.statusEl.textContent =
      connectionStatus === 'reconnecting' ? '연결 중…' : `@${state.me.loginId}`;
  }
});

function updateTotalBadge() {
  const total = state.rooms.reduce((s, r) => s + (r.unreadCount || 0), 0);
  updateAppBadge(total);
  return total;
}

/** 현재 활성 채팅방이 이미 마운트돼 있으면 키보드를 유지한 채 메시지만 인플레이스 갱신 */
function patchActiveRoomMessages(roomId, forceBottom = false) {
  if (!roomId || roomId !== activeRoomId) return false;
  const room = state.rooms.find((r) => r.roomId === roomId);
  const msgs = state.messagesByRoom[roomId] || [];

  if (prefs?.uiStyle === 'apple' && mountedAppleApi && mountedAppleApi.roomId === roomId) {
    mountedAppleApi.patchMessages(msgs, room?.members || [], forceBottom);
    mountedAppleApi.patchSidebar();
    return true;
  }
  if (prefs?.uiStyle !== 'apple' && mountedChatApi && mountedChatApi.roomId === roomId) {
    mountedChatApi.patchMessages(msgs, room?.members || [], forceBottom);
    patchDiscordSidebarOnly();
    return true;
  }
  return false;
}

/** 현재 활성 채팅방 타이핑 표시만 인플레이스 갱신 */
function patchActiveRoomTyping(roomId) {
  if (!roomId || roomId !== activeRoomId) return false;
  const typing = state.typingByRoom[roomId] || [];
  if (prefs?.uiStyle === 'apple' && mountedAppleApi && mountedAppleApi.roomId === roomId) {
    mountedAppleApi.patchTyping(typing);
    return true;
  }
  if (prefs?.uiStyle !== 'apple' && mountedChatApi && mountedChatApi.roomId === roomId) {
    mountedChatApi.patchTyping(typing);
    return true;
  }
  return false;
}

/** 디스코드 사이드바/레일/모바일탭바의 배지·미리보기만 인플레이스 교체 (채팅창/키보드 절대 안 건드림!) */
function patchDiscordSidebarOnly() {
  if (prefs?.uiStyle === 'apple') {
    mountedAppleApi?.patchSidebar();
    return;
  }
  if (!mountedSidebarNodes?.shell) return;
  const dmRooms = state.rooms.filter((r) => r.type === 'dm');
  const groupRooms = state.rooms.filter((r) => r.type === 'group');
  const dmUnread = dmRooms.reduce((s, r) => s + (r.unreadCount || 0), 0);
  const groupUnread = groupRooms.reduce((s, r) => s + (r.unreadCount || 0), 0);
  updateTotalBadge();

  const newRail = renderServerRail(dmUnread, groupRooms, groupUnread);
  const newSidebar = renderChannelSidebar(dmRooms, groupRooms);
  const newTabbar = renderMobileTabbar(dmUnread, groupUnread);

  mountedSidebarNodes.rail.replaceWith(newRail);
  mountedSidebarNodes.sidebar.replaceWith(newSidebar);
  mountedSidebarNodes.tabbar.replaceWith(newTabbar);

  mountedSidebarNodes.rail = newRail;
  mountedSidebarNodes.sidebar = newSidebar;
  mountedSidebarNodes.tabbar = newTabbar;
}

/** 메시지 목록 병합 + 낙관적/알림미리보기 임시 메시지 중복 제거 (seq & clientMsgId & 텍스트 매칭) */
function mergeRoomMessages(roomId, incoming) {
  const list = state.messagesByRoom[roomId] || (state.messagesByRoom[roomId] = []);
  let addedOrUpdated = false;
  let maxSeq = list.reduce((mx, m) => Math.max(mx, Number(m.seq || 0)), 0);

  for (const m of incoming) {
    if (!m) continue;
    const isConfirmed = Number(m.seq || 0) > 0 && !m._fromNotification;
    const bySeqIdx = m.seq ? list.findIndex((x) => x.seq === m.seq) : -1;
    const byClientIdx = m.clientMsgId
      ? list.findIndex((x) => x.clientMsgId && x.clientMsgId === m.clientMsgId)
      : -1;

    if (bySeqIdx !== -1) {
      // 기존 메시지 수정/삭제/반응 반영
      const prevStr = JSON.stringify(list[bySeqIdx]);
      Object.assign(list[bySeqIdx], m, {
        _pending: false,
        _failed: false,
        _fromNotification: false,
        _fromRealtime: false,
      });
      if (JSON.stringify(list[bySeqIdx]) !== prevStr) addedOrUpdated = true;
    } else if (byClientIdx !== -1) {
      // 낙관적 전송 / 실시간 / 알림 미리보기 메시지가 서버 확정본으로 돌아온 경우 제자리 치환
      const prev = list[byClientIdx];
      const nextSeq = Math.max(Number(prev.seq || 0), Number(m.seq || 0));
      const merged = {
        ...prev,
        ...m,
        seq: nextSeq,
        _pending: nextSeq > 0 ? false : Boolean(prev._pending && m._pending),
        _failed: false,
        _fromNotification: false,
        _fromRealtime: nextSeq === 0 && Boolean(m._fromRealtime || prev._fromRealtime),
      };
      if (JSON.stringify(prev) !== JSON.stringify(merged)) {
        Object.assign(prev, merged);
        addedOrUpdated = true;
      }
    } else if (m._fromNotification) {
      // 이미 동일 내용의 확정 메시지가 최근에 들어와 있다면 임시 알림 미리보기 중복 추가 생략
      const mText = String(m.text || '').trim();
      const dupConfirmed = list.some(
        (x) =>
          !x._fromNotification &&
          String(x.text || '').trim() === mText &&
          Math.abs(Number(x.createdAt || 0) - Number(m.createdAt || 0)) < 180000
      );
      const dupNotif = list.some(
        (x) =>
          x._fromNotification &&
          String(x.text || '').trim() === mText &&
          Math.abs(Number(x.createdAt || 0) - Number(m.createdAt || 0)) < 30000
      );
      if (!dupConfirmed && !dupNotif) {
        list.push(m);
        addedOrUpdated = true;
      }
    } else {
      // 서버 확정 메시지 도착 시 매칭되는 _fromNotification 임시 항목을 제자리 교체
      const mText = String(m.text || '').trim();
      const notifIdx = isConfirmed
        ? list.findIndex(
            (x) =>
              x._fromNotification &&
              (String(x.text || '').trim() === mText ||
                Math.abs(Number(x.createdAt || 0) - Number(m.createdAt || 0)) < 60000)
          )
        : -1;
      if (notifIdx !== -1) {
        Object.assign(list[notifIdx], m, {
          _pending: false,
          _failed: false,
          _fromNotification: false,
          _fromRealtime: false,
        });
      } else {
        list.push(m);
      }
      addedOrUpdated = true;
    }
    if (Number(m.seq || 0) > maxSeq) maxSeq = Number(m.seq);
  }

  // seq 기준 정렬 (임시 전송/알림 미리보기 메시지는 맨 뒤 유지)
  list.sort((a, b) => {
    const sa = Number(a.seq || 0);
    const sb = Number(b.seq || 0);
    if (sa === 0 && sb === 0) return (a.createdAt || 0) - (b.createdAt || 0);
    if (sa === 0) return 1;
    if (sb === 0) return -1;
    return sa - sb;
  });

  return { addedOrUpdated, maxSeq };
}

/** 서버에서 초기 데이터 로드 (방 목록, 친구 목록, 저장 공간) */
async function loadInitialData({ background = false } = {}) {
  const [roomsRes, friendsRes, storageRes] = await Promise.all([
    callApi('listRooms'),
    callApi('listFriends'),
    callApi('storageInfo'),
  ]);

  if (roomsRes.ok && roomsRes.data?.rooms) {
    state.rooms = normalizeRooms(roomsRes.data.rooms);
    for (const r of state.rooms) {
      const reads = {};
      for (const m of r.members || []) reads[m.userId] = m.lastReadSeq || 0;
      state.memberReadByRoom[r.roomId] = reads;
    }
    if (syncEngine && roomsRes.data.userVer) syncEngine.knownUserVer = roomsRes.data.userVer;
  }

  if (friendsRes.ok && friendsRes.data?.friends) {
    state.friends = friendsRes.data.friends.map((f) => normalizeAccount(f));
  }

  if (storageRes.ok && storageRes.data) {
    state.storage = storageRes.data;
  }

  saveAppSnapshot();
  syncAdminDirectoryNow();

  // URL 해시에 #room/<id>가 있으면 알림 탭 진입 처리
  const hashMatch = window.location.hash.match(/^#room\/(.+)$/);
  if (hashMatch) {
    const targetId = decodeURIComponent(hashMatch[1]);
    if (state.rooms.some((r) => r.roomId === targetId)) {
      if (!background || activeRoomId !== targetId) {
        await selectRoom(targetId, true);
      } else {
        patchDiscordSidebarOnly();
      }
      return;
    }
  }

  // 방이 있으면 첫 방을 기본 선택 (데스크톱)
  if (!activeRoomId && state.rooms.length > 0 && window.innerWidth >= 768) {
    await selectRoom(state.rooms[0].roomId, false);
    return;
  }

  if (background && activeRoomId && (mountedChatApi || mountedAppleApi)) {
    patchDiscordSidebarOnly();
    return;
  }

  render();
}

/** 방 선택 + 즉시 로컬 캐시/알림 메시지 렌더링 + 백그라운드 히스토리 동기화 */
async function selectRoom(roomId, closeMobileNav = true, forceFullRender = false, initialPushMsg = null) {
  const room = state.rooms.find((r) => r.roomId === roomId);
  if (!room) return;

  const isSameRoom = activeRoomId === roomId;
  activeRoomId = roomId;
  activeMode = room.type === 'group' ? 'groups' : 'home';
  if (room.type === 'dm') homeView = 'dm';
  if (closeMobileNav) mobileNavOpen = false;

  notifySwActiveRoom(roomId, document.visibilityState === 'visible');

  // 1) 동기식 localStorage 캐시에서 0ms 만에 이전 대화 즉시 복원!
  hydrateRoomCacheSync(roomId);

  // 2) 알림 클릭 시 전달된 최신 메시지를 네트워크 기다리지 않고 즉시 합침!
  if (initialPushMsg && initialPushMsg.roomId === roomId) {
    mergeRoomMessages(roomId, normalizeMessages([initialPushMsg]));
  }

  // 3) 0ms 즉시 렌더링 (다른 방으로 전환할 때만 전체 렌더, 같은 방이면 키보드 유지!)
  if (!isSameRoom || forceFullRender || !patchActiveRoomMessages(roomId, true)) {
    render();
  }

  // Firebase Firestore 초고속 실시간 채널(~50ms) 즉시 구독
  attachRealtimeForRoom(roomId);

  // 이미 로컬 캐시에 메시지가 있다면 syncEngine도 즉시 해당 방으로 전환해 빠른 증분 동기화 병행
  const preList = state.messagesByRoom[roomId] || [];
  const preMaxSeq = preList.reduce((mx, m) => Math.max(mx, Number(m.seq || 0)), 0);
  if (syncEngine && preMaxSeq > 0) {
    syncEngine.setOpenRoom(roomId, preMaxSeq, 0);
  }

  // IndexedDB에만 남아있는 캐시 보조 복원 (localStorage 비었을 때만)
  if (preList.length === 0) {
    const idbCached = await kvGet(`msgs_${roomId}`, null);
    if (activeRoomId !== roomId) return;
    if (Array.isArray(idbCached) && idbCached.length > 0) {
      mergeRoomMessages(roomId, normalizeMessages(idbCached));
      if (!patchActiveRoomMessages(roomId, true)) render();
    }
  }

  // 4) 백그라운드에서 서버 최신 히스토리 확인 및 병합
  const hist = await callApi('history', { roomId, limit: 50 });
  if (hist.ok && hist.data?.messages) {
    // 사용자가 history 대기 중 다른 방으로 이미 이동했다면 무시
    if (activeRoomId !== roomId) return;

    const normalizedHist = normalizeMessages(hist.data.messages);
    const histMaxSeq = normalizedHist[normalizedHist.length - 1]?.seq || 0;
    const histLastTime = normalizedHist[normalizedHist.length - 1]?.createdAt || 0;

    // 전송 중인 임시 메시지 & 히스토리보다 최신인 실시간/알림 메시지만 보존하면서 확정 목록 구성
    const prevList = state.messagesByRoom[roomId] || [];
    const preserved = prevList.filter((m) => {
      if (m._pending) {
        return !normalizedHist.some((x) => x.clientMsgId && x.clientMsgId === m.clientMsgId);
      }
      if (m._fromNotification || m._fromRealtime) {
        const matched = normalizedHist.some(
          (x) =>
            (m.clientMsgId && x.clientMsgId === m.clientMsgId) ||
            (String(x.text || '').trim() === String(m.text || '').trim() &&
              Math.abs(Number(x.createdAt || 0) - Number(m.createdAt || 0)) < 180000)
        );
        return !matched && Number(m.createdAt || 0) > histLastTime - 5000;
      }
      // push 또는 Firestore로 이미 seq가 더 큰 최신 메시지가 들어왔으면 유지
      return Number(m.seq || 0) > histMaxSeq;
    });

    state.messagesByRoom[roomId] = [...normalizedHist, ...preserved];
    const finalMaxSeq = Math.max(
      histMaxSeq,
      ...preserved.map((m) => Number(m.seq || 0))
    );

    kvSet(`msgs_${roomId}`, normalizedHist.slice(-50));
    if (syncEngine) {
      syncEngine.setOpenRoom(roomId, finalMaxSeq, hist.data.roomVer || 0);
    }
    scheduleMarkRead(roomId, finalMaxSeq);

    // 핵심: history 응답 도착 시 전체 DOM을 날리지 않고 메시지 영역만 인플레이스 패치!
    if (!patchActiveRoomMessages(roomId, false)) {
      render();
    }
  }
}

/** 읽음 처리 (Firebase 실시간은 즉시 전파, GAS 저장은 0.4초 디바운스) */
function scheduleMarkRead(roomId, seq) {
  if (!roomId || !seq || document.visibilityState !== 'visible') return;
  if (prefs && prefs.sendReadReceipts === false) return;
  if (state.me?.userId && isRealtimeConnected()) {
    publishRealtimeRead(roomId, state.me.userId, seq);
  }
  clearTimeout(markReadTimer);
  markReadTimer = setTimeout(async () => {
    const res = await callApi('markRead', { roomId, seq }, { retries: 1 });
    if (res.ok) {
      const room = state.rooms.find((r) => r.roomId === roomId);
      if (room) room.unreadCount = 0;
      if (!state.memberReadByRoom[roomId]) state.memberReadByRoom[roomId] = {};
      state.memberReadByRoom[roomId][state.me.userId] = seq;
      updateTotalBadge();
      patchDiscordSidebarOnly();
    }
  }, 400);
}

/** SyncEngine 업데이트 핸들러 (키보드 보호를 위해 항상 인플레이스 패치 우선!) */
function handleSyncUpdate(data, syncedRoomId) {
  let sidebarChanged = false;
  let messagesChanged = false;
  let typingChanged = false;

  if (data.rooms) {
    const prevUnread = new Map(state.rooms.map((r) => [r.roomId, r.unreadCount || 0]));
    state.rooms = normalizeRooms(data.rooms);
    for (const r of state.rooms) {
      const reads = {};
      for (const m of r.members || []) reads[m.userId] = m.lastReadSeq || 0;
      state.memberReadByRoom[r.roomId] = reads;

      // 다른 방에 새 메시지 도착 시 인앱 배너 + 알림음
      if (r.roomId !== activeRoomId && (r.unreadCount || 0) > (prevUnread.get(r.roomId) || 0) && !r.muted) {
        if (!isQuietHoursNow(prefs)) {
          if (prefs?.sound !== false) playChime(prefs?.soundStyle || 'chime');
          if (prefs?.vibration !== false) vibrateDevice([100, 50, 100]);
          showInAppBanner({
            title: r.title,
            body: prefs?.hidePreview ? '새 메시지가 도착했습니다' : r.lastMessagePreview || '새 메시지',
            onClick: () => selectRoom(r.roomId, true),
          });
        }
      }
    }
    saveAppSnapshot();
    sidebarChanged = true;
  }

  if (activeRoomId && syncedRoomId === activeRoomId && data.memberReads) {
    const prevJson = JSON.stringify(state.memberReadByRoom[activeRoomId] || {});
    state.memberReadByRoom[activeRoomId] = data.memberReads;
    if (JSON.stringify(data.memberReads) !== prevJson) {
      messagesChanged = true;
    }
  }

  if (activeRoomId && syncedRoomId === activeRoomId && Array.isArray(data.typing)) {
    const room = state.rooms.find((r) => r.roomId === activeRoomId);
    const names = data.typing.map((uid) => {
      const m = room?.members?.find((x) => x.userId === uid);
      return m ? m.displayName : '상대방';
    });
    const prev = (state.typingByRoom[activeRoomId] || []).join(',');
    if (prev !== names.join(',')) {
      state.typingByRoom[activeRoomId] = names;
      typingChanged = true;
    }
  }

  if (activeRoomId && syncedRoomId === activeRoomId && Array.isArray(data.newMessages) && data.newMessages.length > 0) {
    const { addedOrUpdated, maxSeq } = mergeRoomMessages(activeRoomId, normalizeMessages(data.newMessages));
    if (syncEngine && maxSeq > 0) syncEngine.lastSeq = Math.max(syncEngine.lastSeq, maxSeq);
    const list = state.messagesByRoom[activeRoomId] || [];
    kvSet(`msgs_${activeRoomId}`, list.slice(-50));
    scheduleMarkRead(activeRoomId, maxSeq);
    if (addedOrUpdated) {
      messagesChanged = true;
      // 현재 방에 상대방의 새 메시지가 도착했을 때 가벼운 알림음
      const hasOtherNew = data.newMessages.some((m) => m.senderId !== state.me?.userId);
      if (hasOtherNew && !isQuietHoursNow(prefs) && prefs?.sound !== false) {
        playChime(prefs?.soundStyle || 'chime');
      }
    }
  }

  // 전체 DOM 파괴 없이 필요한 영역만 인플레이스 갱신!
  if (messagesChanged) {
    if (!patchActiveRoomMessages(activeRoomId, false)) {
      render();
      return;
    }
  }
  if (typingChanged) {
    patchActiveRoomTyping(activeRoomId);
  }
  if (sidebarChanged && !messagesChanged) {
    if (activeRoomId && (mountedChatApi || mountedAppleApi)) {
      patchDiscordSidebarOnly();
    } else {
      render();
    }
  }
}

/** 메인 렌더링 (방 전환 / 로그인 / 디자인 스타일 변경 등 구조 전환 시에만 호출) */
function render() {
  const app = document.getElementById('app');
  if (!app) return;
  app.innerHTML = '';
  mountedChatApi = null;
  mountedAppleApi = null;
  mountedSidebarNodes = null;

  if (!state.me) {
    app.appendChild(
      renderAuthScreen({
        onLoginSuccess: async (user) => {
          state.me = normalizeAccount(user);
          syncMigratedProfileIfNeeded(user);
          startRealtimeSync();
          initRealtimeEngine().then((ok) => {
            if (ok) attachRealtimeInbox();
          });
          await loadInitialData();
          autoSyncPushIfPermitted();
        },
      })
    );
    return;
  }

  // 애플(iOS / iMessage) 디자인 모드 분기
  if (prefs?.uiStyle === 'apple') {
    updateTotalBadge();
    const appleShell = renderAppleApp({
      state,
      prefs,
      activeRoomId,
      draftByRoom,
      onDraftChange: (rid, val) => {
        draftByRoom[rid] = val;
      },
      onSelectRoom: (rid) => selectRoom(rid, true),
      onCloseRoom: () => {
        activeRoomId = null;
        unsubscribeRealtimeRoom();
        notifySwActiveRoom(null, document.visibilityState === 'visible');
        if (syncEngine) syncEngine.setOpenRoom(null, 0, 0);
        render();
      },
      onOpenDm: async (f) => {
        const res = await callApi('openDm', { targetUserId: f.userId });
        if (!res.ok) return showToast(res.error?.message || 'DM 생성 실패');
        await loadInitialData();
        await selectRoom(res.data.roomId, true);
      },
      onTypingChange: (rid, isTyping) => {
        if (isRealtimeConnected()) {
          publishRealtimeTyping(rid, state.me.userId, state.me.displayName, isTyping);
        } else {
          callApi('typing', { roomId: rid, isTyping }, { retries: 0 });
        }
      },
      onSendMessage: (rid, text, replyToSeq) => sendTextMessage(rid, text, replyToSeq),
      onFileUploaded: (rid, msg) => {
        const fullMsg = { ...msg, senderName: state.me.displayName };
        mergeRoomMessages(rid, [fullMsg]);
        publishRealtimeMessage(rid, fullMsg, getRoomRecipientIds(rid));
        if (!patchActiveRoomMessages(rid, true)) render();
      },
      onReact: async (rid, seq, emoji) => {
        await callApi('react', { roomId: rid, seq, emoji });
        publishRealtimeRoomEvent(rid, state.me.userId, 'react', { seq });
        await selectRoom(rid, false);
      },
      onOpenAddFriend: () => openAddFriendModal(),
      onOpenCreateGroup: () => openCreateGroupModal(),
      onOpenSettings: () => openSettingsModal(),
      onSwitchToDiscord: async () => {
        prefs = await savePrefs({ uiStyle: 'discord' });
        showToast('디스코드 스타일로 전환했습니다');
        render();
      },
    });
    mountedAppleApi = appleShell._appleApi;
    app.appendChild(appleShell);
    return;
  }

  const dmRooms = state.rooms.filter((r) => r.type === 'dm');
  const groupRooms = state.rooms.filter((r) => r.type === 'group');
  const dmUnread = dmRooms.reduce((s, r) => s + (r.unreadCount || 0), 0);
  const groupUnread = groupRooms.reduce((s, r) => s + (r.unreadCount || 0), 0);
  updateTotalBadge();

  const shell = el('div', { className: `discord-shell ${mobileNavOpen ? 'mobile-nav-open' : ''}` });

  const rail = renderServerRail(dmUnread, groupRooms, groupUnread);
  const sidebar = renderChannelSidebar(dmRooms, groupRooms);
  shell.appendChild(rail);
  shell.appendChild(sidebar);

  const activeRoom = state.rooms.find((r) => r.roomId === activeRoomId);
  if (!activeRoom || (activeMode === 'home' && homeView === 'friends')) {
    shell.appendChild(renderFriendsMain());
  } else {
    const msgs = state.messagesByRoom[activeRoom.roomId] || [];
    const other = activeRoom.type === 'dm' ? activeRoom.members.find((m) => m.userId !== state.me.userId) : null;
    const chatStage = renderDiscordChat({
      state,
      prefs,
      channel: {
        roomId: activeRoom.roomId,
        kind: activeRoom.type,
        name: activeRoom.title,
        topic: activeRoom.type === 'group' ? `멤버 ${activeRoom.members.length}명` : '',
        presence: 'online',
        userId: other?.userId || activeRoom.roomId,
        typingUsers: state.typingByRoom[activeRoom.roomId] || [],
      },
      messages: msgs,
      members: activeRoom.members || [],
      showMembers,
      initialDraft: draftByRoom[activeRoom.roomId] || '',
      onDraftChange: (rid, val) => {
        draftByRoom[rid] = val;
      },
      onToggleMembers: () => {
        showMembers = !showMembers;
        render();
      },
      onOpenMobileNav: () => {
        mobileNavOpen = true;
        notifySwActiveRoom(null, document.visibilityState === 'visible');
        render();
      },
      onTypingChange: (rid, isTyping) => {
        if (isRealtimeConnected()) {
          publishRealtimeTyping(rid, state.me.userId, state.me.displayName, isTyping);
        } else {
          callApi('typing', { roomId: rid, isTyping }, { retries: 0 });
        }
      },
      onSendMessage: (rid, text, replyToSeq) => sendTextMessage(rid, text, replyToSeq),
      onFileUploaded: (rid, msg) => {
        const fullMsg = { ...msg, senderName: state.me.displayName };
        mergeRoomMessages(rid, [fullMsg]);
        publishRealtimeMessage(rid, fullMsg, getRoomRecipientIds(rid));
        if (!patchActiveRoomMessages(rid, true)) render();
      },
      onReact: async (rid, seq, emoji) => {
        await callApi('react', { roomId: rid, seq, emoji });
        publishRealtimeRoomEvent(rid, state.me.userId, 'react', { seq });
        await selectRoom(rid, false);
      },
      onEditMessage: async (rid, seq, newText) => {
        const res = await callApi('editMessage', { roomId: rid, seq, text: newText });
        if (!res.ok) return showToast(res.error?.message || '수정 실패');
        publishRealtimeRoomEvent(rid, state.me.userId, 'edit', { seq });
        showToast('메시지를 수정했어요');
        await selectRoom(rid, false);
      },
      onDeleteMessage: async (rid, seq) => {
        const res = await callApi('deleteMessage', { roomId: rid, seq });
        if (!res.ok) return showToast(res.error?.message || '삭제 실패');
        publishRealtimeRoomEvent(rid, state.me.userId, 'delete', { seq });
        showToast('모두에게 삭제했어요');
        await selectRoom(rid, false);
      },
    });
    mountedChatApi = chatStage._chatApi;
    shell.appendChild(chatStage);
  }

  const tabbar = renderMobileTabbar(dmUnread, groupUnread);
  shell.appendChild(tabbar);
  app.appendChild(shell);

  mountedSidebarNodes = {
    shell,
    rail,
    sidebar,
    tabbar,
    statusEl: sidebar.querySelector('.user-panel-status'),
  };
}

/** 1열: 서버 레일 */
function renderServerRail(dmUnread, groupRooms, groupUnread) {
  const rail = el('nav', { className: 'server-rail', 'aria-label': '서버 목록' });

  rail.appendChild(
    el(
      'div',
      { className: `rail-item-wrap ${activeMode === 'home' ? 'active' : ''} ${dmUnread > 0 ? 'has-unread' : ''}` },
      el('span', { className: 'rail-pill' }),
      el(
        'button',
        {
          type: 'button',
          className: 'rail-btn',
          title: '다이렉트 메시지 & 친구',
          onClick: () => {
            activeMode = 'home';
            homeView = 'friends';
            render();
          },
        },
        el('img', { src: 'assets/app-icon/icon-192.png', alt: 'Echo 홈' }),
        dmUnread > 0 ? el('span', { className: 'rail-badge', text: dmUnread > 99 ? '99+' : String(dmUnread) }) : null
      )
    )
  );

  rail.appendChild(el('div', { className: 'rail-sep' }));

  rail.appendChild(
    el(
      'div',
      { className: `rail-item-wrap ${activeMode === 'groups' ? 'active' : ''} ${groupUnread > 0 ? 'has-unread' : ''}` },
      el('span', { className: 'rail-pill' }),
      el(
        'button',
        {
          type: 'button',
          className: 'rail-btn',
          title: '그룹 채널',
          onClick: () => {
            activeMode = 'groups';
            if (groupRooms.length > 0 && !groupRooms.some((r) => r.roomId === activeRoomId)) {
              selectRoom(groupRooms[0].roomId, false);
            } else {
              render();
            }
          },
        },
        'G',
        groupUnread > 0 ? el('span', { className: 'rail-badge', text: String(groupUnread) }) : null
      )
    )
  );

  rail.appendChild(
    el(
      'div',
      { className: 'rail-item-wrap' },
      el('span', { className: 'rail-pill' }),
      el(
        'button',
        {
          type: 'button',
          className: 'rail-btn add-btn',
          title: '새 그룹방 만들기',
          onClick: () => openCreateGroupModal(),
        },
        icon('plus')
      )
    )
  );

  return rail;
}

/** 2열: 채널 / DM 사이드바 */
function renderChannelSidebar(dmRooms, groupRooms) {
  const sidebar = el('aside', { className: 'channel-sidebar' });

  if (activeMode === 'home') {
    sidebar.appendChild(
      el(
        'div',
        { className: 'sidebar-header' },
        el(
          'button',
          { type: 'button', className: 'sidebar-search-btn', onClick: () => openAddFriendModal() },
          icon('search', 'icon icon-sm'),
          '아이디로 친구 추가'
        )
      )
    );

    const list = el('div', { className: 'sidebar-list scroll-y' });
    list.appendChild(
      el(
        'button',
        {
          type: 'button',
          className: `channel-row ${homeView === 'friends' ? 'active' : ''}`,
          onClick: () => {
            homeView = 'friends';
            activeRoomId = null;
            mobileNavOpen = false;
            notifySwActiveRoom(null, document.visibilityState === 'visible');
            render();
          },
        },
        icon('friends'),
        el('span', { className: 'channel-row-name', text: `친구 (${state.friends.length})` })
      )
    );

    list.appendChild(
      el(
        'div',
        { className: 'sidebar-category' },
        el('span', { text: '다이렉트 메시지' }),
        el(
          'button',
          { type: 'button', className: 'icon-btn', style: { minWidth: '22px', minHeight: '22px' }, onClick: () => openAddFriendModal() },
          icon('plus', 'icon icon-sm')
        )
      )
    );

    for (const r of dmRooms) {
      const other = r.members.find((m) => m.userId !== state.me.userId);
      list.appendChild(
        el(
          'button',
          {
            type: 'button',
            className: `channel-row ${homeView === 'dm' && activeRoomId === r.roomId ? 'active' : ''} ${r.unreadCount > 0 ? 'unread' : ''}`,
            onClick: () => selectRoom(r.roomId, true),
          },
          avatarEl({ id: other?.userId || r.roomId, name: r.title, size: 'sm', presence: 'online' }),
          el(
            'div',
            { style: { flex: '1', minWidth: '0' } },
            el('div', { className: 'channel-row-name', text: r.title }),
            el('div', { className: 'channel-row-sub', text: r.lastMessagePreview || '대화를 시작해 보세요' })
          ),
          r.unreadCount > 0 ? el('span', { className: 'badge', text: r.unreadCount > 99 ? '99+' : String(r.unreadCount) }) : null
        )
      );
    }
    sidebar.appendChild(list);
  } else {
    sidebar.appendChild(
      el(
        'div',
        { className: 'sidebar-header' },
        el('span', { text: 'Echo 그룹 채널' }),
        el('button', { type: 'button', className: 'icon-btn', title: '새 그룹방', onClick: () => openCreateGroupModal() }, icon('plus', 'icon icon-sm'))
      )
    );

    const list = el('div', { className: 'sidebar-list scroll-y' });
    list.appendChild(el('div', { className: 'sidebar-category' }, el('span', { text: '텍스트 채널' })));

    if (groupRooms.length === 0) {
      list.appendChild(
        el('div', { style: { padding: '14px 10px', fontSize: '13px', color: 'var(--text-secondary)' }, text: '아직 그룹 채널이 없어요. + 버튼으로 만들어 보세요!' })
      );
    }
    for (const r of groupRooms) {
      list.appendChild(
        el(
          'button',
          {
            type: 'button',
            className: `channel-row ${activeRoomId === r.roomId ? 'active' : ''} ${r.unreadCount > 0 ? 'unread' : ''}`,
            onClick: () => selectRoom(r.roomId, true),
          },
          el('span', { className: 'channel-hash', text: '#' }),
          el('span', { className: 'channel-row-name', text: r.title }),
          r.unreadCount > 0 ? el('span', { className: 'badge', text: String(r.unreadCount) }) : null
        )
      );
    }
    sidebar.appendChild(list);
  }

  // Chrome / Android PWA 원클릭 설치 버튼 (미설치 브라우저에서만 표시)
  if (canInstallPwa()) {
    sidebar.appendChild(
      el(
        'button',
        {
          type: 'button',
          className: 'sidebar-install-btn pressable',
          onClick: async () => {
            const ok = await promptPwaInstall();
            if (!ok) showToast('앱 설치가 취소되었습니다.');
          },
        },
        icon('download', 'icon icon-sm'),
        'Echo 앱 설치'
      )
    );
  }

  // 원클릭 백그라운드 알림 활성화 배너 (권한 미요청 상태일 때)
  if (
    typeof Notification !== 'undefined' &&
    Notification.permission === 'default' &&
    !pushBannerDismissed &&
    !prefs?.notificationsUserDisabled
  ) {
    sidebar.appendChild(
      el(
        'button',
        {
          type: 'button',
          className: 'sidebar-install-btn pressable',
          style: { background: 'rgba(16, 185, 129, 0.14)', borderColor: 'rgba(16, 185, 129, 0.45)' },
          onClick: async () => {
            const res = await requestNotificationPermission();
            if (res === 'granted') {
              prefs = await savePrefs({ notifications: true, notificationsUserDisabled: false });
              syncPrefsToSw(prefs);
            } else {
              pushBannerDismissed = true;
            }
            patchDiscordSidebarOnly();
          },
        },
        icon('bell', 'icon icon-sm'),
        '백그라운드 알림 켜기'
      )
    );
  }

  // 하단 내 상태 바
  const isAdmin = state.me?.role === 'admin' || String(state.me?.loginId || '').toLowerCase() === 'lsj0503';
  sidebar.appendChild(
    el(
      'div',
      { className: 'user-panel' },
      avatarEl({ id: state.me.userId, name: state.me.displayName, size: 'sm', presence: 'online' }),
      el(
        'div',
        { className: 'user-panel-info', onClick: () => openSettingsModal('profile') },
        el(
          'div',
          { className: 'user-panel-name' },
          state.me.displayName,
          isAdmin ? el('span', { className: 'admin-badge', text: '관리자' }) : null
        ),
        el('div', {
          className: 'user-panel-status',
          text: connectionStatus === 'reconnecting' ? '연결 중…' : `@${state.me.loginId}`,
        })
      ),
      el('button', { type: 'button', className: 'icon-btn', 'aria-label': '설정', onClick: () => openSettingsModal() }, icon('settings'))
    )
  );

  return sidebar;
}

/** 친구 관리 메인 화면 */
function renderFriendsMain() {
  const stage = el('div', { className: 'main-stage' });
  stage.append(
    el(
      'header',
      { className: 'chat-topbar' },
      el('button', { type: 'button', className: 'icon-btn mobile-only', onClick: () => { mobileNavOpen = true; render(); } }, icon('back')),
      icon('friends'),
      el('span', { className: 'chat-topbar-name', style: { flex: '1' }, text: `친구 (${state.friends.length})` }),
      el('button', {
        type: 'button',
        className: 'btn btn-primary',
        style: { minHeight: '30px', padding: '0 12px', background: 'var(--success)' },
        text: '친구 추가',
        onClick: () => openAddFriendModal(),
      })
    ),
    el(
      'div',
      { className: 'scroll-y', style: { flex: '1', padding: '16px 20px' } },
      state.friends.length === 0
        ? el(
            'div',
            { style: { textAlign: 'center', padding: '48px 16px', color: 'var(--text-secondary)' } },
            el('img', { src: 'assets/illustrations/empty-friends.svg', style: { width: '140px', margin: '0 auto 12px' } }),
            el('div', { style: { fontWeight: '700', color: 'var(--text-strong)', marginBottom: '4px' }, text: '아직 친구가 없어요' }),
            el('div', { style: { fontSize: '13.5px' }, text: '오른쪽 위 "친구 추가" 버튼으로 아이디를 입력해 대화를 시작해 보세요.' })
          )
        : el(
            'div',
            { className: 'list-card' },
            state.friends.map((f) =>
              el(
                'div',
                { className: 'list-row pressable' },
                avatarEl({ id: f.userId, name: f.displayName, size: 'md', presence: 'online' }),
                el(
                  'div',
                  { className: 'list-row-main' },
                  el('div', { className: 'list-row-title', text: f.displayName }),
                  el('div', { className: 'list-row-sub', text: `${f.statusMessage || ''} @${f.loginId}`.trim() })
                ),
                el('button', {
                  type: 'button',
                  className: 'btn btn-primary',
                  style: { minHeight: '32px', padding: '0 12px', fontSize: '13px' },
                  text: '1:1 채팅',
                  onClick: async () => {
                    const res = await callApi('openDm', { targetUserId: f.userId });
                    if (!res.ok) return showToast(res.error?.message || 'DM 생성 실패');
                    await loadInitialData();
                    await selectRoom(res.data.roomId, true);
                  },
                })
              )
            )
          )
    )
  );
  return stage;
}

/** 모바일 하단 4탭바 */
function renderMobileTabbar(dmUnread, groupUnread) {
  return el(
    'nav',
    { className: 'mobile-tabbar', 'aria-label': '모바일 메뉴' },
    el(
      'button',
      {
        type: 'button',
        className: `mobile-tab-btn ${activeMode === 'groups' ? 'active' : ''}`,
        onClick: () => {
          activeMode = 'groups';
          render();
        },
      },
      icon('chat'),
      groupUnread > 0 ? `채널 (${groupUnread})` : '채널'
    ),
    el(
      'button',
      {
        type: 'button',
        className: `mobile-tab-btn ${activeMode === 'home' && homeView === 'dm' ? 'active' : ''}`,
        onClick: () => {
          activeMode = 'home';
          homeView = 'dm';
          render();
        },
      },
      icon('chat-fill'),
      dmUnread > 0 ? `메시지 (${dmUnread})` : '메시지'
    ),
    el(
      'button',
      {
        type: 'button',
        className: `mobile-tab-btn ${activeMode === 'home' && homeView === 'friends' ? 'active' : ''}`,
        onClick: () => {
          activeMode = 'home';
          homeView = 'friends';
          mobileNavOpen = false;
          render();
        },
      },
      icon('friends'),
      '친구'
    ),
    el(
      'button',
      { type: 'button', className: 'mobile-tab-btn', onClick: () => openSettingsModal() },
      icon('settings'),
      '설정'
    )
  );
}

/** 확장 사용자 설정 모달 열기 */
function openSettingsModal(initialTab) {
  openExpandedSettingsModal({
    state,
    initialTab,
    getPrefs: () => prefs,
    onPrefsUpdated: (next, opts = {}) => {
      prefs = next;
      if (opts.updateSyncSpeed && syncEngine) {
        syncEngine.setSyncSpeed(next.syncSpeed);
      }
      if (opts.rebuildLayout) {
        render();
      } else if (opts.patchChatPrefs) {
        mountedChatApi?.patchPrefs(next);
        mountedAppleApi?.patchPrefs(next);
      }
    },
    onProfileUpdated: () => {
      patchDiscordSidebarOnly();
    },
    onStorageRefresh: async () => {
      const storageRes = await callApi('storageInfo');
      if (storageRes.ok && storageRes.data) state.storage = storageRes.data;
    },
    onLogout: async () => {
      await callApi('logout');
      await doLocalLogout();
    },
    onLogoutAll: async () => {
      await callApi('logoutAll');
      await doLocalLogout();
    },
  });
}

async function doLocalLogout() {
  syncEngine?.stop();
  stopRealtimeEngine();
  await setToken(null);
  await kvDel('app_snapshot');
  state.me = null;
  state.rooms = [];
  state.friends = [];
  state.messagesByRoom = {};
  hydratedRoomsFromCache.clear();
  activeRoomId = null;
  notifySwActiveRoom(null, false);
  showToast('로그아웃되었습니다');
  render();
}

/** 아이디로 친구 추가 모달 */
function openAddFriendModal() {
  let close;
  const input = el('input', { className: 'input-pill', placeholder: '친구 아이디 정확히 입력 (예: echo_bob)' });
  const form = el(
    'form',
    {
      className: 'field-group',
      onSubmit: async (e) => {
        e.preventDefault();
        const id = input.value.trim().toLowerCase();
        if (!id) return showToast('아이디를 입력해 주세요');
        const res = await callApi('addFriend', { loginId: id });
        if (!res.ok) return showToast(res.error?.message || '친구를 찾을 수 없습니다');
        showToast(`${res.data.friend.displayName}님을 친구로 추가했어요!`);
        close();
        await loadInitialData();
      },
    },
    input,
    el('button', { type: 'submit', className: 'btn btn-primary btn-block', text: '친구 추가' })
  );
  close = openSheet({ title: '아이디로 친구 추가', content: form });
}

/** 새 그룹방 만들기 모달 */
function openCreateGroupModal() {
  let close;
  const titleInput = el('input', { className: 'input-pill', placeholder: '그룹 채널 이름 (예: 우리 팀)' });
  const selected = new Set();
  const list = el(
    'div',
    { className: 'list-card', style: { maxHeight: '220px', overflowY: 'auto' } },
    state.friends.length === 0
      ? el('div', { style: { padding: '14px', fontSize: '13px', color: 'var(--text-secondary)' }, text: '먼저 친구를 추가해 주세요.' })
      : state.friends.map((f) => {
          const chk = el('input', { type: 'checkbox' });
          chk.onchange = () => {
            if (chk.checked) selected.add(f.userId);
            else selected.delete(f.userId);
          };
          return el(
            'label',
            { className: 'list-row pressable', style: { cursor: 'pointer' } },
            chk,
            avatarEl({ id: f.userId, name: f.displayName, size: 'sm' }),
            el('div', { className: 'list-row-main', text: `${f.displayName} (@${f.loginId})` })
          );
        })
  );
  const form = el(
    'form',
    {
      className: 'field-group',
      onSubmit: async (e) => {
        e.preventDefault();
        if (selected.size === 0) return showToast('최소 1명의 친구를 선택해 주세요');
        const res = await callApi('createGroup', {
          title: titleInput.value.trim() || '새 그룹 채널',
          memberIds: [...selected],
        });
        if (!res.ok) return showToast(res.error?.message || '그룹 생성 실패');
        close();
        await loadInitialData();
        await selectRoom(res.data.roomId, true);
      },
    },
    titleInput,
    list,
    el('button', { type: 'submit', className: 'btn btn-primary btn-block', text: '그룹 채널 만들기' })
  );
  close = openSheet({ title: '새 그룹 채널 만들기', content: form });
}

/** 공통 메시지 전송 (낙관적 UI + 인플레이스 패치 → 키보드 절대 안 꺼짐!) */
async function sendTextMessage(rid, text, replyToSeq) {
  const list = state.messagesByRoom[rid] || (state.messagesByRoom[rid] = []);
  const clientMsgId = crypto.randomUUID ? crypto.randomUUID() : `cid_${Date.now()}_${Math.random()}`;
  const tempMsg = {
    seq: 0,
    clientMsgId,
    senderId: state.me.userId,
    senderName: state.me.displayName,
    type: 'text',
    text,
    replyToSeq,
    createdAt: Date.now(),
    reactions: [],
    _pending: true,
  };
  list.push(tempMsg);

  const targetRoom = state.rooms.find((r) => r.roomId === rid);
  if (targetRoom) {
    targetRoom.lastMessagePreview = text.slice(0, 80);
    targetRoom.lastMessageAt = tempMsg.createdAt;
  }

  // 전체 DOM 재빌드 없이 메시지 영역만 즉시 패치 (키보드 유지!)
  if (!patchActiveRoomMessages(rid, true)) render();
  try {
    realtimeChannel?.postMessage({ type: 'NEW_MESSAGE', roomId: rid, message: tempMsg });
  } catch {}

  // Firebase Firestore 실시간 채널로 ~40ms 만에 상대방에게 먼저 전달 (Google Sheets 저장과 병렬!)
  if (isRealtimeConnected()) {
    publishRealtimeMessage(rid, tempMsg, getRoomRecipientIds(rid));
  }

  const res = await callApi('send', { roomId: rid, type: 'text', text, clientMsgId, replyToSeq });
  if (res.ok && res.data?.message) {
    const confirmedMsg = { ...res.data.message, senderName: state.me.displayName };
    mergeRoomMessages(rid, [confirmedMsg]);
    if (isRealtimeConnected()) {
      confirmRealtimeMessage(rid, clientMsgId, confirmedMsg);
    }
    if (syncEngine && res.data.roomVer) syncEngine.knownRoomVer = res.data.roomVer;
    if (syncEngine && res.data.message.seq) {
      syncEngine.lastSeq = Math.max(syncEngine.lastSeq, res.data.message.seq);
      syncEngine.touch();
    }
    kvSet(`msgs_${rid}`, (state.messagesByRoom[rid] || []).slice(-50));
    try {
      realtimeChannel?.postMessage({ type: 'NEW_MESSAGE', roomId: rid, message: confirmedMsg });
    } catch {}
  } else {
    tempMsg._pending = false;
    tempMsg._failed = true;
    showToast(res.error?.message || '전송에 실패했습니다');
  }

  if (!patchActiveRoomMessages(rid, false)) render();
}

function startRealtimeSync() {
  if (syncEngine) syncEngine.stop();
  syncEngine = new SyncEngine(handleSyncUpdate, prefs?.syncSpeed || 'fast');
  syncEngine.setRealtimeBacked(isRealtimeConnected());
  syncEngine.start();
}

// 가로 너비가 실제로 브레이크포인트를 넘을 때만 리사이즈 처리
// (모바일 키보드 열림/닫힘으로 세로 높이만 변할 때는 절대 render() 호출 안 함!)
window.addEventListener('resize', () => {
  const nextW = window.innerWidth;
  if (nextW === lastWindowWidth) return;
  lastWindowWidth = nextW;
  if (nextW < 768 && showMembers) {
    showMembers = false;
    render();
  }
});

// 가시성 변화 시 서비스워커에 현재 방 상태 전달 + 백그라운드 푸시 인박스 즉시 반영 + 구독 상태 점검
document.addEventListener('visibilitychange', () => {
  const isVisible = document.visibilityState === 'visible';
  notifySwActiveRoom(activeRoomId, isVisible);
  if (isVisible && state.me) {
    drainAndApplyPushInbox({ triggerSync: false });
    if (!prefs?.notificationsUserDisabled) {
      verifyPushSubscriptionHealth();
    }
  }
});

// URL 해시(#room/<id>) 직접 이동 시 즉시 해당 방 열기
window.addEventListener('hashchange', () => {
  if (!state.me) return;
  const m = window.location.hash.match(/^#room\/(.+)$/);
  if (m) {
    const rid = decodeURIComponent(m[1]);
    if (rid && rid !== activeRoomId) {
      openRoomFromNotification(rid, null);
    }
  }
});

/** 앱 부트스트랩 (알림 클릭 콜드 스타트 0초 복원 + 백그라운드 검증 / 첫 방문은 로그인 화면 우선) */
async function init() {
  setupVisualViewportSync();
  initPwaInstallPrompt();
  onPwaInstallStateChange(() => {
    if (state.me) patchDiscordSidebarOnly();
  });

  // 1) 동기식 설정 즉시 적용 (IndexedDB 대기 0ms)
  prefs = loadPrefsSync();
  setCustomGasUrl(prefs.customGasUrl || '');
  applyPrefsToDom(prefs);

  setPrefsProvider(() => prefs);
  setNotificationRoomHandler((rid, pushMsg) => openRoomFromNotification(rid, pushMsg));
  setPushReceivedHandler((payload) => {
    // FCM 푸시 페이로드에 메시지가 있으면 폴링 기다리지 않고 0초 만에 화면에 즉시 주입!
    if (payload?.message && payload.roomId) {
      injectInstantMessage(payload.roomId, payload.message, { fromPush: true });
    } else {
      syncEngine?.syncNow(true);
    }
  });

  // 2) 서비스워커 & Firebase 초고속 실시간 엔진은 UI 렌더링을 막지 않고 비동기 병렬 초기화
  registerServiceWorker().then(() => {
    syncPrefsToSw(prefs);
    notifySwActiveRoom(activeRoomId, document.visibilityState === 'visible');
  });
  initRealtimeEngine();

  // 3) 유지된 세션 + 로컬 스냅샷이 있으면 네트워크 기다리지 않고 0초 만에 채팅 화면 즉시 오픈!
  const syncToken = getTokenSync();
  const snap = syncToken ? kvGetSync('app_snapshot', null) : null;

  if (syncToken && snap?.me) {
    state.me = normalizeAccount(snap.me);
    state.rooms = normalizeRooms(snap.rooms || []);
    state.friends = (snap.friends || []).map((f) => normalizeAccount(f));
    for (const r of state.rooms) {
      const reads = {};
      for (const m of r.members || []) reads[m.userId] = m.lastReadSeq || 0;
      state.memberReadByRoom[r.roomId] = reads;
    }

    startRealtimeSync();
    attachRealtimeInbox();

    // 알림 탭 해시(#room/<id>) 또는 데스크톱 첫 방을 0ms 즉시 렌더링!
    const hashMatch = window.location.hash.match(/^#room\/(.+)$/);
    const hashRoomId = hashMatch ? decodeURIComponent(hashMatch[1]) : '';
    if (hashRoomId && state.rooms.some((r) => r.roomId === hashRoomId)) {
      selectRoom(hashRoomId, true);
    } else if (state.rooms.length > 0 && window.innerWidth >= 768) {
      selectRoom(state.rooms[0].roomId, false);
    } else {
      render();
    }

    // 서비스워커가 저장해 둔 최신 푸시 메시지를 ~5ms 안에 화면에 즉시 추가!
    drainAndApplyPushInbox({ triggerSync: false });

    // IndexedDB 최신 설정 동기화 (비차단)
    loadPrefs().then((latestPrefs) => {
      prefs = latestPrefs;
      setCustomGasUrl(prefs.customGasUrl || '');
      applyPrefsToDom(prefs);
      syncPrefsToSw(prefs);
    });

    // 백그라운드에서 세션 검증 + 방/친구 최신화 (UI 차단 없음!)
    callApi('me', {}, { retries: 1 }).then(async (meRes) => {
      if (meRes.ok && meRes.data?.user) {
        state.me = normalizeAccount(meRes.data.user);
        syncMigratedProfileIfNeeded(meRes.data.user);
        saveAppSnapshot();
        autoSyncPushIfPermitted();
        loadInitialData({ background: true });
      } else if (meRes.error?.code === 'AUTH_REQUIRED' || meRes.error?.code === 'INVALID_TOKEN') {
        await doLocalLogout();
      }
    });
    return;
  }

  // 스냅샷이 없는 경우(최초 접속 / 로그아웃 후 재방문)
  prefs = await loadPrefs();
  setCustomGasUrl(prefs.customGasUrl || '');
  applyPrefsToDom(prefs);

  const token = syncToken || (await getToken());
  if (token) {
    const meRes = await callApi('me', {}, { retries: 1 });
    if (meRes.ok && meRes.data?.user) {
      state.me = normalizeAccount(meRes.data.user);
      syncMigratedProfileIfNeeded(meRes.data.user);
      startRealtimeSync();
      attachRealtimeInbox();
      await loadInitialData();
      drainAndApplyPushInbox({ triggerSync: false });
      autoSyncPushIfPermitted();
      return;
    } else {
      await setToken(null);
    }
  }
  render();
}

init();
