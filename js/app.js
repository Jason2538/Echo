/**
 * Echo 메신저 메인 애플리케이션 — 듀얼 모드(Cloud SQL + SSE / GitHub Pages + Firestore)
 * - 순수 브라우저 ES 모듈 100% 호환 (빌드 도구 없이 정적 호스팅에서도 오류 없이 즉시 실행)
 * - 인플레이스 DOM 패치로 모바일·태블릿 키보드 깜빡임/사라짐 완전 방지
 * - VisualViewport 높이 동기화(--app-vh)로 가상 키보드 열림/닫힘 시 레이아웃 안정화
 * - 부팅 안전장치(try/catch + 타임아웃)로 빈 화면 멈춤 원천 차단
 */
import {
  callApi,
  connectRealtimeStream,
  detectBackendMode,
  getBackendModeSync,
  getToken,
  getTokenSync,
  setToken,
  setCustomGasUrl,
  onConnectionChange,
} from './api.js';
import {
  getCurrentFirebaseUser,
  waitForFirebaseAuthReady,
  logOutFirebase,
} from './firebase-client.js';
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
import { VISUAL_ASSETS, createEditorialArtwork } from './ui/visual-assets.js';
import { renderAuthScreen } from './auth.js';
import { renderDiscordChat } from './chat.js';
import { renderAppleApp } from './apple-ui.js';
import { openExpandedSettingsModal } from './settings-modal.js';
import { handleIncomingLocationPing, parseLocationMessage } from './location-finder.js';
import {
  registerServiceWorker,
  drainPendingPushMessages,
  ensurePushSynced,
  verifyPushSubscriptionHealth,
  requestNotificationPermission,
  showInstantOsNotification,
  updateAppBadge,
  setNotificationRoomHandler,
  setPushReceivedHandler,
  setPrefsProvider,
  notifySwActiveRoom,
  syncPrefsToSw,
  initPwaInstallPrompt,
  canInstallPwa,
  promptPwaInstall,
  openAppInstallSheet,
  isAndroidDevice,
  isIosOrIpad,
  isStandalonePwa,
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

function formatRoomPreview(text, fileName = '', deleted = false) {
  if (deleted) return '삭제된 메시지입니다';
  if (text) {
    const loc = parseLocationMessage(text);
    if (loc) return `위치 공유 · ${loc.label}`;
    return String(text).slice(0, 80);
  }
  return fileName || '새 메시지';
}

function normalizeRooms(rooms) {
  return (rooms || []).map((r) => {
    const members = (r.members || []).map((m) => normalizeAccount(m));
    const title = r.title === '이서준' ? 'ㅇㅅㅈ' : r.title;
    const lastMessagePreview = r.lastMessagePreview ? formatRoomPreview(r.lastMessagePreview) : '';
    return { ...r, title, members, lastMessagePreview };
  });
}

let prefs = null;
let syncEngine = null;
let stopSseStream = null;
let sseConnected = false;
let currentBackendMode = getBackendModeSync();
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

const typingTimersByRoom = new Map();
const draftByRoom = {};

let activeMode = 'home';
let homeView = 'friends';
let activeRoomId = null;
let showMembers = window.innerWidth >= 1024;
let mobileNavOpen = window.innerWidth < 768;
let markReadTimer = null;

let mountedChatApi = null;
let mountedAppleApi = null;
let mountedSidebarNodes = null;
let lastWindowWidth = window.innerWidth;
let pushBannerDismissed = false;

const realtimeChannel = typeof BroadcastChannel !== 'undefined' ? new BroadcastChannel('echo_realtime_v2') : null;
if (realtimeChannel) {
  realtimeChannel.onmessage = (ev) => {
    const msg = ev.data || {};
    if (msg.type === 'NEW_MESSAGE' && msg.roomId && msg.message && state.me) {
      injectInstantMessage(msg.roomId, msg.message, { fromPush: false });
    }
  };
}

const hydratedRoomsFromCache = new Set();

function hydrateRoomCacheSync(roomId) {
  if (!roomId || hydratedRoomsFromCache.has(roomId)) return;
  hydratedRoomsFromCache.add(roomId);
  const syncCached = kvGetSync(`msgs_${roomId}`, null);
  if (Array.isArray(syncCached) && syncCached.length > 0) {
    mergeRoomMessages(roomId, syncCached);
  }
}

function getRoomRecipientIds(roomId) {
  const room = state.rooms.find((r) => String(r.roomId) === String(roomId));
  if (!room?.members) return [];
  return room.members.map((m) => m.userId).filter((uid) => uid && String(uid) !== String(state.me?.userId));
}

function isAnyRealtimeActive() {
  return currentBackendMode === 'cloudsql' ? sseConnected : isRealtimeConnected();
}

function injectInstantMessage(roomId, rawMsg, { fromPush = false } = {}) {
  if (!roomId || !rawMsg) return false;
  hydrateRoomCacheSync(roomId);
  const { addedOrUpdated, maxSeq } = mergeRoomMessages(roomId, [rawMsg]);

  const targetRoom = state.rooms.find((r) => String(r.roomId) === String(roomId));
  if (targetRoom) {
    targetRoom.lastMessagePreview = formatRoomPreview(rawMsg.text, rawMsg.fileName, rawMsg.deleted || rawMsg.deletedAt);
    targetRoom.lastMessageAt = rawMsg.createdAt || Date.now();
    if (String(roomId) !== String(activeRoomId) && String(rawMsg.senderId) !== String(state.me?.userId) && addedOrUpdated) {
      targetRoom.unreadCount = (targetRoom.unreadCount || 0) + 1;
    }
  }

  if (addedOrUpdated) {
    const list = state.messagesByRoom[roomId] || [];
    kvSet(`msgs_${roomId}`, list.slice(-50));
  }

  if (String(roomId) === String(activeRoomId)) {
    if (syncEngine && maxSeq > 0) syncEngine.lastSeq = Math.max(syncEngine.lastSeq, maxSeq);
    if (maxSeq > 0) scheduleMarkRead(roomId, maxSeq);
    if (addedOrUpdated && !patchActiveRoomMessages(roomId, false)) {
      render();
    }
  } else if (addedOrUpdated) {
    patchDiscordSidebarOnly();
  }

  if (fromPush && syncEngine && !isAnyRealtimeActive()) {
    syncEngine.syncNow(false);
  }
  return addedOrUpdated;
}

function updateTypingState(roomId, userId, displayName, isTyping) {
  let roomMap = typingTimersByRoom.get(roomId);
  if (!roomMap) {
    roomMap = new Map();
    typingTimersByRoom.set(roomId, roomMap);
  }
  const prev = roomMap.get(userId);
  if (prev?.timer) clearTimeout(prev.timer);

  if (isTyping) {
    const timer = setTimeout(() => {
      roomMap.delete(userId);
      state.typingByRoom[roomId] = [...roomMap.values()].map((v) => v.displayName);
      patchActiveRoomTyping(roomId);
    }, 4500);
    roomMap.set(userId, { displayName: displayName || '상대방', timer });
  } else {
    roomMap.delete(userId);
  }

  state.typingByRoom[roomId] = [...roomMap.values()].map((v) => v.displayName);
  patchActiveRoomTyping(roomId);
}

/** Cloud SQL 모드 전용 SSE 스트림 */
function startSseStream() {
  if (stopSseStream) {
    stopSseStream();
    stopSseStream = null;
  }
  if (!state.me || currentBackendMode !== 'cloudsql') return;

  stopSseStream = connectRealtimeStream({
    onStatus: (connected) => {
      sseConnected = connected;
      syncEngine?.setRealtimeBacked(connected);
    },
    onEvent: async (evt) => {
      if (!evt || !state.me) return;
      switch (evt.type) {
        case 'message': {
          const rid = String(evt.roomId || '');
          const msg = evt.message;
          if (!rid || !msg) return;
          if (!state.rooms.some((r) => String(r.roomId) === rid)) {
            await loadInitialData({ background: true });
          }
          const added = injectInstantMessage(rid, msg, { fromPush: false });
          const isOther = String(msg.senderId) !== String(state.me.userId);
          if (added && isOther) {
            const targetRoom = state.rooms.find((r) => String(r.roomId) === rid);
            const isHidden = document.visibilityState !== 'visible';
            const title = targetRoom?.title || msg.senderName || 'Echo';
            const previewBody = prefs?.hidePreview
              ? '새 메시지가 도착했습니다'
              : formatRoomPreview(msg.text, msg.fileName, msg.deletedAt);

            if (String(rid) === String(activeRoomId) && !isHidden) {
              if (!isQuietHoursNow(prefs) && prefs?.sound !== false) {
                playChime(prefs?.soundStyle || 'chime');
              }
            } else {
              if (!targetRoom?.muted && !isQuietHoursNow(prefs)) {
                if (prefs?.sound !== false) playChime(prefs?.soundStyle || 'chime');
                if (prefs?.vibration !== false) vibrateDevice([90, 40, 90]);
                if (isHidden) {
                  showInstantOsNotification({ title, body: previewBody, roomId: rid });
                } else {
                  showInAppBanner({
                    title,
                    body: previewBody,
                    onClick: () => selectRoom(rid, true),
                  });
                }
              }
              updateTotalBadge();
            }
          }
          break;
        }
        case 'message_updated': {
          const rid = String(evt.roomId || '');
          const msg = evt.message;
          if (!rid || !msg) return;
          hydrateRoomCacheSync(rid);
          const { addedOrUpdated } = mergeRoomMessages(rid, [msg]);
          if (addedOrUpdated) {
            kvSet(`msgs_${rid}`, (state.messagesByRoom[rid] || []).slice(-50));
            if (String(rid) === String(activeRoomId)) {
              if (!patchActiveRoomMessages(rid, false)) render();
            }
          }
          break;
        }
        case 'typing': {
          const rid = String(evt.roomId || '');
          if (!rid || String(evt.userId) === String(state.me.userId)) return;
          updateTypingState(rid, String(evt.userId), evt.displayName, Boolean(evt.isTyping));
          break;
        }
        case 'location_ping': {
          handleIncomingLocationPing(evt);
          break;
        }
        case 'read': {
          const rid = String(evt.roomId || '');
          const uid = String(evt.userId || '');
          const seq = Number(evt.seq || 0);
          if (!rid || !uid || !seq) return;
          const cur = state.memberReadByRoom[rid] || (state.memberReadByRoom[rid] = {});
          if (seq > (cur[uid] || 0)) {
            cur[uid] = seq;
            if (String(rid) === String(activeRoomId)) patchActiveRoomMessages(rid, false);
          }
          break;
        }
        case 'rooms_changed': {
          loadInitialData({ background: true });
          break;
        }
        case 'broadcast': {
          const title = evt.title || 'Echo 공지사항';
          const body = evt.body || '';
          if (!body) return;
          if (prefs?.sound !== false) playChime(prefs?.soundStyle || 'chime');
          if (prefs?.vibration !== false) vibrateDevice([120, 60, 120]);
          if (document.visibilityState !== 'visible') {
            showInstantOsNotification({ title, body, tag: `echo-bc-${Date.now()}` });
          } else {
            showInAppBanner({ title, body });
          }
          break;
        }
        case 'account_updated': {
          const u = evt.user;
          if (!u) return;
          if (u.deleted) {
            showToast('관리자에 의해 계정이 정지되었습니다.');
            await doLocalLogout(false);
            return;
          }
          state.me = { ...state.me, ...u };
          saveAppSnapshot();
          patchDiscordSidebarOnly();
          break;
        }
      }
    },
  });
}

/** GAS 정적 호스팅 모드 전용 Firestore 실시간 가속 연결 */
function syncAdminDirectoryNow() {
  if (currentBackendMode !== 'gas' || !state.me?.userId || !isRealtimeConnected()) return;
  const pushOn =
    typeof Notification !== 'undefined' &&
    Notification.permission === 'granted' &&
    prefs?.notifications !== false;
  syncUserDirectoryProfile(state.me, { pushRegistered: pushOn, roomsCount: (state.rooms || []).length });
  const known = [];
  for (const f of state.friends || []) if (f?.userId) known.push(f);
  for (const r of state.rooms || []) {
    for (const m of r.members || []) if (m?.userId && m.userId !== state.me.userId) known.push(m);
  }
  if (known.length > 0) syncKnownUsersToDirectory(known);
}

function attachFirestoreInbox() {
  if (currentBackendMode !== 'gas' || !state.me?.userId || !isRealtimeConnected()) return;
  syncAdminDirectoryNow();

  subscribeAdminBroadcast(state.me.userId, (bc) => {
    const title = bc?.title || 'Echo 공지사항';
    const body = bc?.body || '';
    if (!body) return;
    if (prefs?.sound !== false) playChime(prefs?.soundStyle || 'chime');
    if (prefs?.vibration !== false) vibrateDevice([120, 60, 120]);
    if (document.visibilityState !== 'visible') {
      showInstantOsNotification({ title, body, tag: `echo-bc-${Date.now()}` });
    } else {
      showInAppBanner({ title, body });
    }
  });

  subscribeMyAdminAccountState(state.me.userId, async (u) => {
    if (!state.me || String(u.userId) !== String(state.me.userId)) return;
    if (u.deleted) {
      showToast('관리자에 의해 계정이 정지되었습니다.');
      await doLocalLogout(false);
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
        patchDiscordSidebarOnly();
      }
    }
  });

  subscribeRealtimeInbox(state.me.userId, (evt) => {
    if (!evt?.roomId || evt.senderId === state.me?.userId) return;
    if (!state.rooms.some((r) => String(r.roomId) === String(evt.roomId))) {
      loadInitialData({ background: true });
      return;
    }
    const added = evt.message ? injectInstantMessage(evt.roomId, evt.message, { fromPush: false }) : false;
    const isHidden = document.visibilityState !== 'visible';
    if ((String(evt.roomId) !== String(activeRoomId) || isHidden) && added) {
      const targetRoom = state.rooms.find((r) => String(r.roomId) === String(evt.roomId));
      if (targetRoom && !targetRoom.muted && !isQuietHoursNow(prefs)) {
        const title = targetRoom.title || evt.senderName || 'Echo';
        const previewBody = prefs?.hidePreview ? '새 메시지가 도착했습니다' : evt.preview || '새 메시지';
        if (prefs?.sound !== false) playChime(prefs?.soundStyle || 'chime');
        if (prefs?.vibration !== false) vibrateDevice([90, 40, 90]);
        if (isHidden) {
          showInstantOsNotification({ title, body: previewBody, roomId: evt.roomId });
        } else {
          showInAppBanner({
            title,
            body: previewBody,
            onClick: () => selectRoom(evt.roomId, true),
          });
        }
      }
      updateTotalBadge();
    }
  });
}

function attachFirestoreRoom(roomId) {
  if (currentBackendMode !== 'gas' || !roomId || !state.me?.userId || !isRealtimeConnected()) {
    unsubscribeRealtimeRoom();
    return;
  }
  let initialDone = false;
  subscribeRealtimeRoom(roomId, state.me.userId, {
    onMessages: (rid, msgs) => {
      if (String(rid) !== String(activeRoomId)) return;
      hydrateRoomCacheSync(rid);
      const prevLen = (state.messagesByRoom[rid] || []).length;
      const { addedOrUpdated, maxSeq } = mergeRoomMessages(rid, msgs);
      if (addedOrUpdated) {
        const list = state.messagesByRoom[rid] || [];
        kvSet(`msgs_${rid}`, list.slice(-50));
        const latest = list[list.length - 1];
        if (syncEngine && maxSeq > 0) syncEngine.lastSeq = Math.max(syncEngine.lastSeq, maxSeq);
        if (maxSeq > 0) scheduleMarkRead(rid, maxSeq);
        if (!patchActiveRoomMessages(rid, false)) render();
        if (initialDone && list.length > prevLen && latest && String(latest.senderId) !== String(state.me?.userId)) {
          if (!isQuietHoursNow(prefs) && prefs?.sound !== false) playChime(prefs?.soundStyle || 'chime');
        }
      }
      initialDone = true;
    },
    onTyping: (rid, names) => {
      if (String(rid) !== String(activeRoomId)) return;
      if ((state.typingByRoom[rid] || []).join(',') !== names.join(',')) {
        state.typingByRoom[rid] = names;
        patchActiveRoomTyping(rid);
      }
    },
    onReads: (rid, readMap) => {
      if (String(rid) !== String(activeRoomId)) return;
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
      if (String(rid) === String(activeRoomId)) selectRoom(rid, false);
    },
  });
}

onRealtimeStatusChange(({ connected }) => {
  if (currentBackendMode !== 'gas') return;
  syncEngine?.setRealtimeBacked(connected);
  if (connected && state.me) {
    attachFirestoreInbox();
    if (activeRoomId) attachFirestoreRoom(activeRoomId);
  }
});

function saveAppSnapshot() {
  if (!state.me) return;
  kvSet('app_snapshot', {
    backendMode: currentBackendMode,
    firebaseUid: currentBackendMode === 'cloudsql' ? getCurrentFirebaseUser()?.uid || '' : '',
    me: state.me,
    rooms: state.rooms.slice(0, 60),
    friends: state.friends.slice(0, 120),
    savedAt: Date.now(),
  });
}

async function drainAndApplyPushInbox({ triggerSync = false } = {}) {
  const pending = await drainPendingPushMessages();
  if (!pending.length) return 0;
  let count = 0;
  for (const pm of pending) {
    if (pm?.roomId && injectInstantMessage(pm.roomId, pm, { fromPush: false })) count += 1;
  }
  if (triggerSync && syncEngine) syncEngine.syncNow(false);
  return count;
}

async function openRoomFromNotification(roomId, pushMessage = null) {
  if (!roomId || !state.me) return;
  if (pushMessage && String(pushMessage.roomId) === String(roomId)) {
    injectInstantMessage(roomId, pushMessage, { fromPush: false });
  }
  if (state.rooms.some((r) => String(r.roomId) === String(roomId))) {
    selectRoom(roomId, true, false, pushMessage);
  } else {
    await loadInitialData({ background: false });
    if (state.rooms.some((r) => String(r.roomId) === String(roomId))) {
      selectRoom(roomId, true, false, pushMessage);
    }
  }
  drainAndApplyPushInbox({ triggerSync: false });
}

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

function setupVisualViewportSync() {
  const applyHeight = () => {
    const vv = window.visualViewport;
    const h = vv ? vv.height : window.innerHeight;
    document.documentElement.style.setProperty('--app-vh', `${Math.round(h)}px`);
    if (vv && vv.offsetTop > 0) window.scrollTo(0, 0);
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

function patchActiveRoomMessages(roomId, forceBottom = false) {
  if (!roomId || String(roomId) !== String(activeRoomId)) return false;
  const room = state.rooms.find((r) => String(r.roomId) === String(roomId));
  const msgs = state.messagesByRoom[roomId] || [];

  if (prefs?.uiStyle === 'apple' && mountedAppleApi && String(mountedAppleApi.roomId) === String(roomId)) {
    mountedAppleApi.patchMessages(msgs, room?.members || [], forceBottom);
    mountedAppleApi.patchSidebar();
    return true;
  }
  if (prefs?.uiStyle !== 'apple' && mountedChatApi && String(mountedChatApi.roomId) === String(roomId)) {
    mountedChatApi.patchMessages(msgs, room?.members || [], forceBottom);
    patchDiscordSidebarOnly();
    return true;
  }
  return false;
}

function patchActiveRoomTyping(roomId) {
  if (!roomId || String(roomId) !== String(activeRoomId)) return false;
  const typing = state.typingByRoom[roomId] || [];
  if (prefs?.uiStyle === 'apple' && mountedAppleApi && String(mountedAppleApi.roomId) === String(roomId)) {
    mountedAppleApi.patchTyping(typing);
    return true;
  }
  if (prefs?.uiStyle !== 'apple' && mountedChatApi && String(mountedChatApi.roomId) === String(roomId)) {
    mountedChatApi.patchTyping(typing);
    return true;
  }
  return false;
}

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
  mountedSidebarNodes.statusEl = newSidebar.querySelector('.user-panel-status');
}

function mergeRoomMessages(roomId, incoming) {
  const list = state.messagesByRoom[roomId] || (state.messagesByRoom[roomId] = []);
  let addedOrUpdated = false;
  let maxSeq = list.reduce((mx, m) => Math.max(mx, Number(m.seq || 0)), 0);

  for (const m of incoming) {
    if (!m) continue;
    const isConfirmed = Number(m.seq || 0) > 0 && !m._fromNotification;
    const bySeqIdx = m.seq ? list.findIndex((x) => Number(x.seq) === Number(m.seq)) : -1;
    const byClientIdx = m.clientMsgId
      ? list.findIndex((x) => x.clientMsgId && x.clientMsgId === m.clientMsgId)
      : -1;

    if (bySeqIdx !== -1) {
      const prevStr = JSON.stringify(list[bySeqIdx]);
      Object.assign(list[bySeqIdx], m, { _pending: false, _failed: false, _fromNotification: false, _fromRealtime: false });
      if (JSON.stringify(list[bySeqIdx]) !== prevStr) addedOrUpdated = true;
    } else if (byClientIdx !== -1) {
      const prev = list[byClientIdx];
      const nextSeq = Math.max(Number(prev.seq || 0), Number(m.seq || 0));
      const merged = {
        ...prev,
        ...m,
        seq: nextSeq,
        _pending: nextSeq > 0 ? false : Boolean(prev._pending && m._pending),
        _failed: false,
        _fromNotification: false,
        _fromRealtime: false,
      };
      if (JSON.stringify(prev) !== JSON.stringify(merged)) {
        Object.assign(prev, merged);
        addedOrUpdated = true;
      }
    } else if (m._fromNotification) {
      const mText = String(m.text || '').trim();
      const dup = list.some(
        (x) =>
          String(x.text || '').trim() === mText &&
          Math.abs(Number(x.createdAt || 0) - Number(m.createdAt || 0)) < 180000
      );
      if (!dup) {
        list.push(m);
        addedOrUpdated = true;
      }
    } else {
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
        Object.assign(list[notifIdx], m, { _pending: false, _failed: false, _fromNotification: false, _fromRealtime: false });
      } else {
        list.push(m);
      }
      addedOrUpdated = true;
    }
    if (Number(m.seq || 0) > maxSeq) maxSeq = Number(m.seq);
  }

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

  const hashMatch = window.location.hash.match(/^#room\/(.+)$/);
  if (hashMatch) {
    const targetId = decodeURIComponent(hashMatch[1]);
    if (state.rooms.some((r) => String(r.roomId) === targetId)) {
      if (!background || String(activeRoomId) !== targetId) {
        await selectRoom(targetId, true);
      } else {
        patchDiscordSidebarOnly();
      }
      return;
    }
  }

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

async function selectRoom(roomId, closeMobileNav = true, forceFullRender = false, initialPushMsg = null) {
  const room = state.rooms.find((r) => String(r.roomId) === String(roomId));
  if (!room) return;

  const isSameRoom = String(activeRoomId) === String(roomId);
  activeRoomId = room.roomId;
  activeMode = room.type === 'group' ? 'groups' : 'home';
  if (room.type === 'dm') homeView = 'dm';
  if (closeMobileNav) mobileNavOpen = false;

  notifySwActiveRoom(room.roomId, document.visibilityState === 'visible');
  hydrateRoomCacheSync(room.roomId);

  if (initialPushMsg && String(initialPushMsg.roomId) === String(room.roomId)) {
    mergeRoomMessages(room.roomId, [initialPushMsg]);
  }

  if (!isSameRoom || forceFullRender || !patchActiveRoomMessages(room.roomId, true)) {
    render();
  }

  if (currentBackendMode === 'gas') {
    attachFirestoreRoom(room.roomId);
  }

  const preList = state.messagesByRoom[room.roomId] || [];
  const preMaxSeq = preList.reduce((mx, m) => Math.max(mx, Number(m.seq || 0)), 0);
  if (syncEngine && preMaxSeq > 0) {
    syncEngine.setOpenRoom(room.roomId, preMaxSeq, 0);
  }

  if (preList.length === 0) {
    const idbCached = await kvGet(`msgs_${room.roomId}`, null);
    if (String(activeRoomId) !== String(room.roomId)) return;
    if (Array.isArray(idbCached) && idbCached.length > 0) {
      mergeRoomMessages(room.roomId, idbCached);
      if (!patchActiveRoomMessages(room.roomId, true)) render();
    }
  }

  const hist = await callApi('history', { roomId: room.roomId, limit: 50 });
  if (hist.ok && hist.data?.messages) {
    if (String(activeRoomId) !== String(room.roomId)) return;

    const confirmedHist = hist.data.messages;
    const histMaxSeq = confirmedHist[confirmedHist.length - 1]?.seq || 0;
    const prevList = state.messagesByRoom[room.roomId] || [];
    const preserved = prevList.filter((m) => {
      if (m._pending) return !confirmedHist.some((x) => x.clientMsgId && x.clientMsgId === m.clientMsgId);
      return Number(m.seq || 0) > histMaxSeq;
    });

    state.messagesByRoom[room.roomId] = [...confirmedHist, ...preserved];
    const finalMaxSeq = Math.max(histMaxSeq, ...preserved.map((m) => Number(m.seq || 0)));

    kvSet(`msgs_${room.roomId}`, confirmedHist.slice(-50));
    if (syncEngine) syncEngine.setOpenRoom(room.roomId, finalMaxSeq, hist.data.roomVer || 0);
    scheduleMarkRead(room.roomId, finalMaxSeq);

    if (!patchActiveRoomMessages(room.roomId, false)) render();
  }
}

function scheduleMarkRead(roomId, seq) {
  if (!roomId || !seq || document.visibilityState !== 'visible') return;
  if (prefs && prefs.sendReadReceipts === false) return;
  if (currentBackendMode === 'gas' && state.me?.userId && isRealtimeConnected()) {
    publishRealtimeRead(roomId, state.me.userId, seq);
  }
  clearTimeout(markReadTimer);
  markReadTimer = setTimeout(async () => {
    const res = await callApi('markRead', { roomId, seq }, { retries: 1 });
    if (res.ok) {
      const room = state.rooms.find((r) => String(r.roomId) === String(roomId));
      if (room) room.unreadCount = 0;
      if (!state.memberReadByRoom[roomId]) state.memberReadByRoom[roomId] = {};
      state.memberReadByRoom[roomId][state.me.userId] = seq;
      updateTotalBadge();
      patchDiscordSidebarOnly();
    }
  }, 250);
}

function handleSyncUpdate(data, syncedRoomId) {
  let sidebarChanged = false;
  let messagesChanged = false;

  if (data.rooms) {
    state.rooms = normalizeRooms(data.rooms);
    for (const r of state.rooms) {
      const reads = {};
      for (const m of r.members || []) reads[m.userId] = m.lastReadSeq || 0;
      state.memberReadByRoom[r.roomId] = reads;
    }
    saveAppSnapshot();
    sidebarChanged = true;
  }

  if (activeRoomId && String(syncedRoomId) === String(activeRoomId) && data.memberReads) {
    const prevJson = JSON.stringify(state.memberReadByRoom[activeRoomId] || {});
    state.memberReadByRoom[activeRoomId] = data.memberReads;
    if (JSON.stringify(data.memberReads) !== prevJson) messagesChanged = true;
  }

  if (activeRoomId && String(syncedRoomId) === String(activeRoomId) && Array.isArray(data.newMessages) && data.newMessages.length > 0) {
    const { addedOrUpdated, maxSeq } = mergeRoomMessages(activeRoomId, data.newMessages);
    if (syncEngine && maxSeq > 0) syncEngine.lastSeq = Math.max(syncEngine.lastSeq, maxSeq);
    kvSet(`msgs_${activeRoomId}`, (state.messagesByRoom[activeRoomId] || []).slice(-50));
    scheduleMarkRead(activeRoomId, maxSeq);
    if (addedOrUpdated) messagesChanged = true;
  }

  if (messagesChanged) {
    if (!patchActiveRoomMessages(activeRoomId, false)) {
      render();
      return;
    }
  }
  if (sidebarChanged && !messagesChanged) {
    if (activeRoomId && (mountedChatApi || mountedAppleApi)) patchDiscordSidebarOnly();
    else render();
  }
}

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
        backendMode: currentBackendMode,
        onLoginSuccess: async (user) => {
          state.me = normalizeAccount(user);

          const prevSnap = kvGetSync('app_snapshot', null);
          if (
            prevSnap?.me?.userId === state.me.userId &&
            Array.isArray(prevSnap.rooms) &&
            prevSnap.rooms.length > 0
          ) {
            state.rooms = normalizeRooms(prevSnap.rooms);
            state.friends = (prevSnap.friends || []).map((f) => normalizeAccount(f));
            for (const r of state.rooms) {
              const reads = {};
              for (const m of r.members || []) reads[m.userId] = m.lastReadSeq || 0;
              state.memberReadByRoom[r.roomId] = reads;
            }
          }

          startRealtimeSync();
          if (currentBackendMode === 'cloudsql') {
            startSseStream();
          } else {
            initRealtimeEngine().then((ok) => {
              if (ok) {
                attachFirestoreInbox();
                if (activeRoomId) attachFirestoreRoom(activeRoomId);
              }
            });
          }

          if (state.rooms.length > 0 && window.innerWidth >= 768) {
            selectRoom(state.rooms[0].roomId, false);
          } else {
            render();
          }
          saveAppSnapshot();
          loadInitialData({ background: true });
          autoSyncPushIfPermitted();
        },
      })
    );
    return;
  }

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
        if (currentBackendMode === 'gas') unsubscribeRealtimeRoom();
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
        if (currentBackendMode === 'gas' && isRealtimeConnected()) {
          publishRealtimeTyping(rid, state.me.userId, state.me.displayName, isTyping);
        } else {
          callApi('typing', { roomId: rid, isTyping }, { retries: 0 }).catch(() => {});
        }
      },
      onSendMessage: (rid, text, replyToSeq) => sendTextMessage(rid, text, replyToSeq),
      onOptimisticMessage: (rid, tempMsg) => {
        injectInstantMessage(rid, tempMsg, { fromPush: false });
        if (!patchActiveRoomMessages(rid, true)) render();
      },
      onUploadFailed: (rid, clientMsgId) => {
        const list = state.messagesByRoom[rid] || [];
        const target = list.find((m) => m.clientMsgId === clientMsgId);
        if (target) {
          target._pending = false;
          target._failed = true;
          if (!patchActiveRoomMessages(rid, false)) render();
        }
      },
      onFileUploaded: (rid, msg) => {
        const fullMsg = {
          ...msg,
          senderName: state.me.displayName,
          senderAvatar: state.me.avatarUrl || state.me.avatarFileId || '',
        };
        mergeRoomMessages(rid, [fullMsg]);
        if (currentBackendMode === 'gas' && isRealtimeConnected()) {
          publishRealtimeMessage(rid, fullMsg, getRoomRecipientIds(rid));
        }
        if (!patchActiveRoomMessages(rid, true)) render();
      },
      onReact: async (rid, seq, emoji) => {
        const res = await callApi('react', { roomId: rid, seq, emoji });
        if (currentBackendMode === 'gas' && isRealtimeConnected()) {
          publishRealtimeRoomEvent(rid, state.me.userId, 'react', { seq });
        }
        if (res.ok && res.data?.message) {
          mergeRoomMessages(rid, [res.data.message]);
          if (!patchActiveRoomMessages(rid, false)) render();
        } else {
          await selectRoom(rid, false);
        }
      },
      onEditMessage: async (rid, seq, newText) => {
        const res = await callApi('editMessage', { roomId: rid, seq, text: newText });
        if (!res.ok) return showToast(res.error?.message || '수정 실패');
        if (currentBackendMode === 'gas' && isRealtimeConnected()) {
          publishRealtimeRoomEvent(rid, state.me.userId, 'edit', { seq });
        }
        if (res.data?.message) {
          mergeRoomMessages(rid, [res.data.message]);
          if (!patchActiveRoomMessages(rid, false)) render();
        } else {
          await selectRoom(rid, false);
        }
        showToast('메시지를 수정했어요');
      },
      onDeleteMessage: async (rid, seq) => {
        const res = await callApi('deleteMessage', { roomId: rid, seq });
        if (!res.ok) return showToast(res.error?.message || '삭제 실패');
        if (currentBackendMode === 'gas' && isRealtimeConnected()) {
          publishRealtimeRoomEvent(rid, state.me.userId, 'delete', { seq });
        }
        if (res.data?.message) {
          mergeRoomMessages(rid, [res.data.message]);
          if (!patchActiveRoomMessages(rid, false)) render();
        } else {
          await selectRoom(rid, false);
        }
        showToast('모두에게 삭제했어요');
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

  const activeRoom = state.rooms.find((r) => String(r.roomId) === String(activeRoomId));
  if (!activeRoom || (activeMode === 'home' && homeView === 'friends')) {
    shell.appendChild(renderFriendsMain());
  } else {
    const msgs = state.messagesByRoom[activeRoom.roomId] || [];
    const other = activeRoom.type === 'dm' ? activeRoom.members.find((m) => String(m.userId) !== String(state.me.userId)) : null;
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
        avatarUrl: other?.avatarUrl || other?.avatarFileId || '',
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
        if (currentBackendMode === 'gas' && isRealtimeConnected()) {
          publishRealtimeTyping(rid, state.me.userId, state.me.displayName, isTyping);
        } else {
          callApi('typing', { roomId: rid, isTyping }, { retries: 0 }).catch(() => {});
        }
      },
      onSendMessage: (rid, text, replyToSeq) => sendTextMessage(rid, text, replyToSeq),
      onOptimisticMessage: (rid, tempMsg) => {
        injectInstantMessage(rid, tempMsg, { fromPush: false });
        if (!patchActiveRoomMessages(rid, true)) render();
      },
      onUploadFailed: (rid, clientMsgId) => {
        const list = state.messagesByRoom[rid] || [];
        const target = list.find((m) => m.clientMsgId === clientMsgId);
        if (target) {
          target._pending = false;
          target._failed = true;
          if (!patchActiveRoomMessages(rid, false)) render();
        }
      },
      onFileUploaded: (rid, msg) => {
        const fullMsg = {
          ...msg,
          senderName: state.me.displayName,
          senderAvatar: state.me.avatarUrl || state.me.avatarFileId || '',
        };
        mergeRoomMessages(rid, [fullMsg]);
        if (currentBackendMode === 'gas' && isRealtimeConnected()) {
          publishRealtimeMessage(rid, fullMsg, getRoomRecipientIds(rid));
        }
        if (!patchActiveRoomMessages(rid, true)) render();
      },
      onReact: async (rid, seq, emoji) => {
        const res = await callApi('react', { roomId: rid, seq, emoji });
        if (currentBackendMode === 'gas' && isRealtimeConnected()) {
          publishRealtimeRoomEvent(rid, state.me.userId, 'react', { seq });
        }
        if (res.ok && res.data?.message) {
          mergeRoomMessages(rid, [res.data.message]);
          if (!patchActiveRoomMessages(rid, false)) render();
        } else {
          await selectRoom(rid, false);
        }
      },
      onEditMessage: async (rid, seq, newText) => {
        const res = await callApi('editMessage', { roomId: rid, seq, text: newText });
        if (!res.ok) return showToast(res.error?.message || '수정 실패');
        if (currentBackendMode === 'gas' && isRealtimeConnected()) {
          publishRealtimeRoomEvent(rid, state.me.userId, 'edit', { seq });
        }
        if (res.data?.message) {
          mergeRoomMessages(rid, [res.data.message]);
          if (!patchActiveRoomMessages(rid, false)) render();
        } else {
          await selectRoom(rid, false);
        }
        showToast('메시지를 수정했어요');
      },
      onDeleteMessage: async (rid, seq) => {
        const res = await callApi('deleteMessage', { roomId: rid, seq });
        if (!res.ok) return showToast(res.error?.message || '삭제 실패');
        if (currentBackendMode === 'gas' && isRealtimeConnected()) {
          publishRealtimeRoomEvent(rid, state.me.userId, 'delete', { seq });
        }
        if (res.data?.message) {
          mergeRoomMessages(rid, [res.data.message]);
          if (!patchActiveRoomMessages(rid, false)) render();
        } else {
          await selectRoom(rid, false);
        }
        showToast('모두에게 삭제했어요');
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

function renderServerRail(dmUnread, groupRooms, groupUnread) {
  const rail = el('nav', { className: 'server-rail', 'aria-label': '서버 목록' });

  const emblemImg = el('img', {
    src: VISUAL_ASSETS.brandEmblem,
    alt: 'Echo 홈',
    decoding: 'async',
  });
  emblemImg.referrerPolicy = 'no-referrer';
  emblemImg.addEventListener('error', () => {
    emblemImg.src = './assets/app-icon/icon-192.png';
  });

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
        emblemImg,
        dmUnread > 0 ? el('span', { className: 'rail-badge badge', text: dmUnread > 99 ? '99+' : String(dmUnread) }) : null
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
            if (groupRooms.length > 0 && !groupRooms.some((r) => String(r.roomId) === String(activeRoomId))) {
              selectRoom(groupRooms[0].roomId, false);
            } else {
              render();
            }
          },
        },
        'G',
        groupUnread > 0 ? el('span', { className: 'rail-badge badge', text: String(groupUnread) }) : null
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
          { type: 'button', className: 'icon-btn', style: { minWidth: '24px', minHeight: '24px' }, onClick: () => openAddFriendModal() },
          icon('plus', 'icon icon-sm')
        )
      )
    );

    for (const r of dmRooms) {
      const other = r.members.find((m) => String(m.userId) !== String(state.me.userId));
      list.appendChild(
        el(
          'button',
          {
            type: 'button',
            className: `channel-row ${homeView === 'dm' && String(activeRoomId) === String(r.roomId) ? 'active' : ''} ${r.unreadCount > 0 ? 'unread' : ''}`,
            onClick: () => selectRoom(r.roomId, true),
          },
          avatarEl({
            id: other?.userId || r.roomId,
            name: r.title,
            avatarUrl: other?.avatarUrl || other?.avatarFileId || '',
            size: 'sm',
            presence: 'online',
          }),
          el(
            'div',
            { style: { flex: '1', minWidth: '0' } },
            el('div', { className: 'channel-row-name', text: r.title }),
            el('div', { className: 'channel-row-sub', text: r.lastMessagePreview ? formatRoomPreview(r.lastMessagePreview) : '대화를 시작해 보세요' })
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
            className: `channel-row ${String(activeRoomId) === String(r.roomId) ? 'active' : ''} ${r.unreadCount > 0 ? 'unread' : ''}`,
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

  if (!isStandalonePwa() && (canInstallPwa() || isAndroidDevice() || isIosOrIpad())) {
    sidebar.appendChild(
      el(
        'button',
        {
          type: 'button',
          className: 'sidebar-install-btn pressable',
          onClick: async () => {
            if (canInstallPwa()) {
              const ok = await promptPwaInstall();
              if (!ok) openAppInstallSheet();
            } else {
              openAppInstallSheet();
            }
          },
        },
        icon('download', 'icon icon-sm'),
        isAndroidDevice() ? '안드로이드 앱 설치' : 'Echo 앱 설치'
      )
    );
  }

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

  const isAdmin = state.me?.role === 'admin' || String(state.me?.loginId || '').toLowerCase() === 'lsj0503';
  sidebar.appendChild(
    el(
      'div',
      { className: 'user-panel' },
      avatarEl({
        id: state.me.userId,
        name: state.me.displayName,
        avatarUrl: state.me.avatarUrl || state.me.avatarFileId || '',
        size: 'sm',
        presence: 'online',
      }),
      el(
        'div',
        { className: 'user-panel-info', onClick: () => openSettingsModal('profile') },
        el(
          'div',
          { className: 'user-panel-name' },
          state.me.displayName,
          isAdmin ? el('span', { className: 'user-role-tag', text: '· 관리자' }) : null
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
        style: { minHeight: '34px', padding: '0 14px', fontSize: '13px' },
        text: '친구 추가',
        onClick: () => openAddFriendModal(),
      })
    ),
    el(
      'div',
      { className: 'scroll-y', style: { flex: '1', padding: '20px' } },
      state.friends.length === 0
        ? el(
            'div',
            { className: 'empty-editorial-state' },
            createEditorialArtwork({
              src: VISUAL_ASSETS.emptyFriends,
              alt: '아직 등록된 친구가 없습니다',
              width: '210px',
            }),
            el('h3', { className: 'empty-editorial-title', text: '아직 친구가 없어요' }),
            el('p', {
              className: 'empty-editorial-desc',
              text: '오른쪽 위 "친구 추가" 버튼으로 상대방 아이디를 입력하면 바로 1:1 대화를 시작할 수 있습니다.',
            }),
            el('button', {
              type: 'button',
              className: 'btn btn-primary',
              style: { marginTop: '14px' },
              text: '아이디로 친구 찾기',
              onClick: () => openAddFriendModal(),
            })
          )
        : el(
            'div',
            { className: 'list-card stagger-list' },
            state.friends.map((f, idx) =>
              el(
                'div',
                {
                  className: 'list-row pressable stagger-item',
                  style: { animationDelay: `${Math.min(idx * 35, 210)}ms` },
                },
                avatarEl({
                  id: f.userId,
                  name: f.displayName,
                  avatarUrl: f.avatarUrl || f.avatarFileId || '',
                  size: 'md',
                  presence: 'online',
                }),
                el(
                  'div',
                  { className: 'list-row-main' },
                  el('div', { className: 'list-row-title', text: f.displayName }),
                  el('div', { className: 'list-row-sub', text: `${f.statusMessage || ''} @${f.loginId}`.trim() })
                ),
                el('button', {
                  type: 'button',
                  className: 'btn btn-primary',
                  style: { minHeight: '34px', padding: '0 14px', fontSize: '13px' },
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

function openSettingsModal(initialTab) {
  openExpandedSettingsModal({
    state,
    initialTab,
    getPrefs: () => prefs,
    onPrefsUpdated: (next, opts = {}) => {
      prefs = next;
      if (opts.updateSyncSpeed && syncEngine) syncEngine.setSyncSpeed(next.syncSpeed);
      if (opts.rebuildLayout) {
        render();
      } else if (opts.patchChatPrefs) {
        mountedChatApi?.patchPrefs(next);
        mountedAppleApi?.patchPrefs(next);
      }
    },
    onProfileUpdated: () => {
      for (const r of state.rooms) {
        for (const m of r.members || []) {
          if (String(m.userId) === String(state.me.userId)) {
            m.displayName = state.me.displayName;
            m.avatarUrl = state.me.avatarUrl || state.me.avatarFileId || '';
            m.avatarFileId = m.avatarUrl;
          }
        }
      }
      saveAppSnapshot();
      patchDiscordSidebarOnly();
      if (activeRoomId) patchActiveRoomMessages(activeRoomId, false);
    },
    onLogout: async () => {
      await callApi('logout').catch(() => {});
      await doLocalLogout(true);
    },
  });
}

async function doLocalLogout(showMessage = true) {
  syncEngine?.stop();
  if (stopSseStream) {
    stopSseStream();
    stopSseStream = null;
  }
  stopRealtimeEngine();
  sseConnected = false;
  await logOutFirebase().catch(() => {});
  await setToken(null);
  await kvDel('app_snapshot');
  state.me = null;
  state.rooms = [];
  state.friends = [];
  state.messagesByRoom = {};
  hydratedRoomsFromCache.clear();
  activeRoomId = null;
  notifySwActiveRoom(null, false);
  if (showMessage) showToast('로그아웃되었습니다');
  render();
}

function openAddFriendModal() {
  let close;
  const input = el('input', { className: 'input-pill', placeholder: '친구 아이디 정확히 입력 (예: lsj0503)' });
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
            avatarEl({
              id: f.userId,
              name: f.displayName,
              avatarUrl: f.avatarUrl || f.avatarFileId || '',
              size: 'sm',
            }),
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

async function sendTextMessage(rid, text, replyToSeq) {
  const list = state.messagesByRoom[rid] || (state.messagesByRoom[rid] = []);
  const clientMsgId = crypto.randomUUID ? crypto.randomUUID() : `cid_${Date.now()}_${Math.random()}`;
  const tempMsg = {
    seq: 0,
    clientMsgId,
    senderId: state.me.userId,
    senderName: state.me.displayName,
    senderAvatar: state.me.avatarUrl || state.me.avatarFileId || '',
    type: 'text',
    text,
    replyToSeq,
    createdAt: Date.now(),
    reactions: [],
    _pending: true,
  };
  list.push(tempMsg);

  const targetRoom = state.rooms.find((r) => String(r.roomId) === String(rid));
  if (targetRoom) {
    targetRoom.lastMessagePreview = formatRoomPreview(text);
    targetRoom.lastMessageAt = tempMsg.createdAt;
  }

  if (!patchActiveRoomMessages(rid, true)) render();
  try {
    realtimeChannel?.postMessage({ type: 'NEW_MESSAGE', roomId: rid, message: tempMsg });
  } catch {}

  if (currentBackendMode === 'gas' && isRealtimeConnected()) {
    publishRealtimeMessage(rid, tempMsg, getRoomRecipientIds(rid));
  }

  const res = await callApi('send', { roomId: rid, type: 'text', text, clientMsgId, replyToSeq });
  if (res.ok && res.data?.message) {
    const confirmedMsg = { ...res.data.message, senderName: state.me.displayName };
    mergeRoomMessages(rid, [confirmedMsg]);
    if (currentBackendMode === 'gas' && isRealtimeConnected()) {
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
  syncEngine.setRealtimeBacked(isAnyRealtimeActive());
  syncEngine.start();
}

window.addEventListener('resize', () => {
  const nextW = window.innerWidth;
  if (nextW === lastWindowWidth) return;
  lastWindowWidth = nextW;
  if (nextW < 768 && showMembers) {
    showMembers = false;
    render();
  }
});

document.addEventListener('visibilitychange', () => {
  const isVisible = document.visibilityState === 'visible';
  notifySwActiveRoom(activeRoomId, isVisible);
  if (isVisible && state.me) {
    drainAndApplyPushInbox({ triggerSync: false });
    if (!prefs?.notificationsUserDisabled) verifyPushSubscriptionHealth();
  }
});

window.addEventListener('hashchange', () => {
  if (!state.me) return;
  const m = window.location.hash.match(/^#room\/(.+)$/);
  if (m) {
    const rid = decodeURIComponent(m[1]);
    if (rid && String(rid) !== String(activeRoomId)) openRoomFromNotification(rid, null);
  }
});

/** 앱 부트스트랩 (빈 화면 멈춤 원천 차단 + 듀얼 백엔드 자동 전환) */
async function init() {
  try {
    setupVisualViewportSync();
    initPwaInstallPrompt();
    onPwaInstallStateChange(() => {
      if (state.me) patchDiscordSidebarOnly();
    });

    prefs = loadPrefsSync();
    setCustomGasUrl(prefs.customGasUrl || '');
    applyPrefsToDom(prefs);

    setPrefsProvider(() => prefs);
    setNotificationRoomHandler((rid, pushMsg) => openRoomFromNotification(rid, pushMsg));
    setPushReceivedHandler((payload) => {
      if (payload?.message && payload.roomId) {
        injectInstantMessage(payload.roomId, payload.message, { fromPush: true });
      } else {
        syncEngine?.syncNow(true);
      }
    });

    registerServiceWorker().then(() => {
      syncPrefsToSw(prefs);
      notifySwActiveRoom(activeRoomId, document.visibilityState === 'visible');
    });

    currentBackendMode = await detectBackendMode();

    if (currentBackendMode === 'cloudsql') {
      const fbUser = await waitForFirebaseAuthReady(2200);
      if (fbUser) {
        const snap = kvGetSync('app_snapshot', null);
        if (snap?.me && snap.backendMode === 'cloudsql' && (!snap.firebaseUid || snap.firebaseUid === fbUser.uid)) {
          state.me = normalizeAccount(snap.me);
          state.rooms = normalizeRooms(snap.rooms || []);
          state.friends = (snap.friends || []).map((f) => normalizeAccount(f));
          for (const r of state.rooms) {
            const reads = {};
            for (const m of r.members || []) reads[m.userId] = m.lastReadSeq || 0;
            state.memberReadByRoom[r.roomId] = reads;
          }
          startRealtimeSync();
          startSseStream();
          if (state.rooms.length > 0 && window.innerWidth >= 768) selectRoom(state.rooms[0].roomId, false);
          else render();

          callApi('me', {}, { retries: 1 }).then(async (meRes) => {
            if (meRes.ok && meRes.data?.user) {
              state.me = normalizeAccount(meRes.data.user);
              saveAppSnapshot();
              autoSyncPushIfPermitted();
              loadInitialData({ background: true });
            } else if (meRes.error?.code === 'AUTH_REQUIRED' || meRes.error?.code === 'ACCOUNT_DELETED') {
              await doLocalLogout(false);
            }
          });
          return;
        }

        prefs = await loadPrefs();
        applyPrefsToDom(prefs);
        const [meRes, roomsRes, friendsRes] = await Promise.all([
          callApi('me', {}, { retries: 1 }),
          callApi('listRooms', {}, { retries: 0 }),
          callApi('listFriends', {}, { retries: 0 }),
        ]);
        if (meRes.ok && meRes.data?.user) {
          state.me = normalizeAccount(meRes.data.user);
          if (roomsRes.ok && roomsRes.data?.rooms) state.rooms = normalizeRooms(roomsRes.data.rooms);
          if (friendsRes.ok && friendsRes.data?.friends) state.friends = friendsRes.data.friends.map((f) => normalizeAccount(f));
          saveAppSnapshot();
          startRealtimeSync();
          startSseStream();
          if (state.rooms.length > 0 && window.innerWidth >= 768) await selectRoom(state.rooms[0].roomId, false);
          else render();
          autoSyncPushIfPermitted();
          return;
        }
        await doLocalLogout(false);
        return;
      }

      render();
      loadPrefs().then((latestPrefs) => {
        prefs = latestPrefs;
        applyPrefsToDom(prefs);
      });
      return;
    }

    // 정적 호스팅(GitHub Pages) 모드 — 0ms 스냅샷 복원 또는 즉시 로그인 화면 표시
    initRealtimeEngine();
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
      attachFirestoreInbox();

      const hashMatch = window.location.hash.match(/^#room\/(.+)$/);
      const hashRoomId = hashMatch ? decodeURIComponent(hashMatch[1]) : '';
      if (hashRoomId && state.rooms.some((r) => String(r.roomId) === hashRoomId)) {
        selectRoom(hashRoomId, true);
      } else if (state.rooms.length > 0 && window.innerWidth >= 768) {
        selectRoom(state.rooms[0].roomId, false);
      } else {
        render();
      }

      drainAndApplyPushInbox({ triggerSync: false });
      callApi('me', {}, { retries: 1 }).then(async (meRes) => {
        if (meRes.ok && meRes.data?.user) {
          state.me = normalizeAccount(meRes.data.user);
          saveAppSnapshot();
          autoSyncPushIfPermitted();
          loadInitialData({ background: true });
        } else if (meRes.error?.code === 'AUTH_REQUIRED' || meRes.error?.code === 'INVALID_TOKEN') {
          await doLocalLogout(false);
        }
      });
      return;
    }

    prefs = await loadPrefs();
    setCustomGasUrl(prefs.customGasUrl || '');
    applyPrefsToDom(prefs);

    const token = syncToken || (await getToken());
    if (token) {
      const [meRes, roomsRes, friendsRes] = await Promise.all([
        callApi('me', {}, { retries: 1 }),
        callApi('listRooms', {}, { retries: 0 }),
        callApi('listFriends', {}, { retries: 0 }),
      ]);
      if (meRes.ok && meRes.data?.user) {
        state.me = normalizeAccount(meRes.data.user);
        if (roomsRes.ok && roomsRes.data?.rooms) state.rooms = normalizeRooms(roomsRes.data.rooms);
        if (friendsRes.ok && friendsRes.data?.friends) state.friends = friendsRes.data.friends.map((f) => normalizeAccount(f));
        saveAppSnapshot();
        startRealtimeSync();
        attachFirestoreInbox();
        if (state.rooms.length > 0 && window.innerWidth >= 768) await selectRoom(state.rooms[0].roomId, false);
        else render();
        autoSyncPushIfPermitted();
        return;
      }
      await setToken(null);
    }

    render();
  } catch (err) {
    console.error('Echo init fallback:', err);
    state.me = null;
    render();
  }
}

init();
