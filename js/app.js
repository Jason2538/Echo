/**
 * Echo 메신저 메인 애플리케이션 — Cloud SQL(PostgreSQL) + Firebase Auth + SSE 초고속 실시간 동기화
 * - 인플레이스 DOM 패치로 모바일·태블릿 키보드 깜빡임/사라짐 완전 방지
 * - VisualViewport 높이 동기화(--app-vh)로 가상 키보드 열림/닫힘 시 레이아웃 안정화
 * - 인증된 SSE 실시간 스트림(~10ms) + 낙관적 전송 중복 제거 + 0ms 로컬 스냅샷 복원
 */
import { auth, logOutFirebase } from '../src/lib/firebase.ts';
import { callApi, connectRealtimeStream, onConnectionChange } from './api.js';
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

let prefs = null;
let syncEngine = null;
let stopSseStream = null;
let sseConnected = false;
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

// 방별 타이핑 상태 및 자동 만료 타이머
const typingTimersByRoom = new Map();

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

/** 방별 로컬 메시지 캐시를 0ms 동기 복원 */
function hydrateRoomCacheSync(roomId) {
  if (!roomId || hydratedRoomsFromCache.has(roomId)) return;
  hydratedRoomsFromCache.add(roomId);
  const syncCached = kvGetSync(`msgs_${roomId}`, null);
  if (Array.isArray(syncCached) && syncCached.length > 0) {
    mergeRoomMessages(roomId, syncCached);
  }
}

/** 실시간 SSE / 푸시 / 탭 브로드캐스트로 도착한 메시지를 즉시 반영 */
function injectInstantMessage(roomId, rawMsg, { fromPush = false } = {}) {
  if (!roomId || !rawMsg) return false;
  hydrateRoomCacheSync(roomId);
  const { addedOrUpdated, maxSeq } = mergeRoomMessages(roomId, [rawMsg]);

  const targetRoom = state.rooms.find((r) => String(r.roomId) === String(roomId));
  if (targetRoom) {
    targetRoom.lastMessagePreview = rawMsg.deleted
      ? '삭제된 메시지입니다'
      : rawMsg.text
        ? String(rawMsg.text).slice(0, 80)
        : rawMsg.fileName || '새 메시지';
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

  if (fromPush && syncEngine && !sseConnected) {
    syncEngine.syncNow(false);
  }
  return addedOrUpdated;
}

/** 방별 타이핑 사용자 추가/제거 + 4.5초 자동 만료 */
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

/** 인증된 SSE 실시간 스트림 시작 (~10ms 지연) */
function startSseStream() {
  if (stopSseStream) {
    stopSseStream();
    stopSseStream = null;
  }
  if (!state.me) return;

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
          const hasRoom = state.rooms.some((r) => String(r.roomId) === rid);
          if (!hasRoom) {
            await loadInitialData({ background: true });
          }
          const added = injectInstantMessage(rid, msg, { fromPush: false });
          const isOther = String(msg.senderId) !== String(state.me.userId);
          if (added && isOther) {
            if (String(rid) === String(activeRoomId)) {
              if (!isQuietHoursNow(prefs) && prefs?.sound !== false) {
                playChime(prefs?.soundStyle || 'chime');
              }
            } else {
              const targetRoom = state.rooms.find((r) => String(r.roomId) === rid);
              if (targetRoom && !targetRoom.muted && !isQuietHoursNow(prefs)) {
                if (prefs?.sound !== false) playChime(prefs?.soundStyle || 'chime');
                if (prefs?.vibration !== false) vibrateDevice([90, 40, 90]);
                showInAppBanner({
                  title: targetRoom.title || msg.senderName || 'Echo',
                  body: prefs?.hidePreview ? '새 메시지가 도착했습니다' : msg.text || msg.fileName || '새 메시지',
                  onClick: () => selectRoom(rid, true),
                });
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
            const list = state.messagesByRoom[rid] || [];
            kvSet(`msgs_${rid}`, list.slice(-50));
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
        case 'read': {
          const rid = String(evt.roomId || '');
          const uid = String(evt.userId || '');
          const seq = Number(evt.seq || 0);
          if (!rid || !uid || !seq) return;
          const cur = state.memberReadByRoom[rid] || (state.memberReadByRoom[rid] = {});
          if (seq > (cur[uid] || 0)) {
            cur[uid] = seq;
            if (String(rid) === String(activeRoomId)) {
              patchActiveRoomMessages(rid, false);
            }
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
          showInAppBanner({ title, body });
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

/** 로그인/방/친구 스냅샷 로컬 저장 (0ms 복원용) */
function saveAppSnapshot() {
  if (!state.me) return;
  kvSet('app_snapshot', {
    firebaseUid: auth.currentUser?.uid || '',
    me: state.me,
    rooms: state.rooms.slice(0, 60),
    friends: state.friends.slice(0, 120),
    savedAt: Date.now(),
  });
}

/** 서비스워커 인박스에 쌓인 백그라운드 푸시 메시지를 즉시 반영 */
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

/** 알림 권한이 이미 허용되어 있으면 자동으로 백그라운드 푸시 토큰 동기화 */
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

/** 현재 활성 채팅방 타이핑 표시만 인플레이스 갱신 */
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

/** 디스코드 사이드바/레일/모바일탭바의 배지·미리보기만 인플레이스 교체 (채팅창/키보드 보호) */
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

/** 메시지 목록 병합 + 낙관적 전송 중복 제거 */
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
      Object.assign(list[bySeqIdx], m, {
        _pending: false,
        _failed: false,
        _fromNotification: false,
        _fromRealtime: false,
      });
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
    state.rooms = roomsRes.data.rooms;
    for (const r of state.rooms) {
      const reads = {};
      for (const m of r.members || []) reads[m.userId] = m.lastReadSeq || 0;
      state.memberReadByRoom[r.roomId] = reads;
    }
    if (syncEngine && roomsRes.data.userVer) syncEngine.knownUserVer = roomsRes.data.userVer;
  }

  if (friendsRes.ok && friendsRes.data?.friends) {
    state.friends = friendsRes.data.friends;
  }

  if (storageRes.ok && storageRes.data) {
    state.storage = storageRes.data;
  }

  saveAppSnapshot();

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

/** 방 선택 + 즉시 로컬 캐시 렌더링 + 고속 PostgreSQL 히스토리 동기화 */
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
      if (m._pending) {
        return !confirmedHist.some((x) => x.clientMsgId && x.clientMsgId === m.clientMsgId);
      }
      return Number(m.seq || 0) > histMaxSeq;
    });

    state.messagesByRoom[room.roomId] = [...confirmedHist, ...preserved];
    const finalMaxSeq = Math.max(
      histMaxSeq,
      ...preserved.map((m) => Number(m.seq || 0))
    );

    kvSet(`msgs_${room.roomId}`, confirmedHist.slice(-50));
    if (syncEngine) {
      syncEngine.setOpenRoom(room.roomId, finalMaxSeq, hist.data.roomVer || 0);
    }
    scheduleMarkRead(room.roomId, finalMaxSeq);

    if (!patchActiveRoomMessages(room.roomId, false)) {
      render();
    }
  }
}

/** 읽음 처리 (0.25초 디바운스) */
function scheduleMarkRead(roomId, seq) {
  if (!roomId || !seq || document.visibilityState !== 'visible') return;
  if (prefs && prefs.sendReadReceipts === false) return;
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

/** SyncEngine 백업 동기화 핸들러 (SSE 재연결 시 정합성 유지) */
function handleSyncUpdate(data, syncedRoomId) {
  let sidebarChanged = false;
  let messagesChanged = false;

  if (data.rooms) {
    state.rooms = data.rooms;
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
    if (JSON.stringify(data.memberReads) !== prevJson) {
      messagesChanged = true;
    }
  }

  if (activeRoomId && String(syncedRoomId) === String(activeRoomId) && Array.isArray(data.newMessages) && data.newMessages.length > 0) {
    const { addedOrUpdated, maxSeq } = mergeRoomMessages(activeRoomId, data.newMessages);
    if (syncEngine && maxSeq > 0) syncEngine.lastSeq = Math.max(syncEngine.lastSeq, maxSeq);
    const list = state.messagesByRoom[activeRoomId] || [];
    kvSet(`msgs_${activeRoomId}`, list.slice(-50));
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
    if (activeRoomId && (mountedChatApi || mountedAppleApi)) {
      patchDiscordSidebarOnly();
    } else {
      render();
    }
  }
}

/** 메인 렌더링 */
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
          state.me = user;

          const prevSnap = kvGetSync('app_snapshot', null);
          if (
            prevSnap?.me?.userId === state.me.userId &&
            Array.isArray(prevSnap.rooms) &&
            prevSnap.rooms.length > 0
          ) {
            state.rooms = prevSnap.rooms;
            state.friends = prevSnap.friends || [];
            for (const r of state.rooms) {
              const reads = {};
              for (const m of r.members || []) reads[m.userId] = m.lastReadSeq || 0;
              state.memberReadByRoom[r.roomId] = reads;
            }
          }

          startRealtimeSync();
          startSseStream();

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
        callApi('typing', { roomId: rid, isTyping }, { retries: 0 }).catch(() => {});
      },
      onSendMessage: (rid, text, replyToSeq) => sendTextMessage(rid, text, replyToSeq),
      onFileUploaded: (rid, msg) => {
        const fullMsg = { ...msg, senderName: state.me.displayName };
        mergeRoomMessages(rid, [fullMsg]);
        if (!patchActiveRoomMessages(rid, true)) render();
      },
      onReact: async (rid, seq, emoji) => {
        const res = await callApi('react', { roomId: rid, seq, emoji });
        if (res.ok && res.data?.message) {
          mergeRoomMessages(rid, [res.data.message]);
          if (!patchActiveRoomMessages(rid, false)) render();
        }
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
        callApi('typing', { roomId: rid, isTyping }, { retries: 0 }).catch(() => {});
      },
      onSendMessage: (rid, text, replyToSeq) => sendTextMessage(rid, text, replyToSeq),
      onFileUploaded: (rid, msg) => {
        const fullMsg = { ...msg, senderName: state.me.displayName };
        mergeRoomMessages(rid, [fullMsg]);
        if (!patchActiveRoomMessages(rid, true)) render();
      },
      onReact: async (rid, seq, emoji) => {
        const res = await callApi('react', { roomId: rid, seq, emoji });
        if (res.ok && res.data?.message) {
          mergeRoomMessages(rid, [res.data.message]);
          if (!patchActiveRoomMessages(rid, false)) render();
        }
      },
      onEditMessage: async (rid, seq, newText) => {
        const res = await callApi('editMessage', { roomId: rid, seq, text: newText });
        if (!res.ok) return showToast(res.error?.message || '수정 실패');
        if (res.data?.message) {
          mergeRoomMessages(rid, [res.data.message]);
          if (!patchActiveRoomMessages(rid, false)) render();
        }
        showToast('메시지를 수정했어요');
      },
      onDeleteMessage: async (rid, seq) => {
        const res = await callApi('deleteMessage', { roomId: rid, seq });
        if (!res.ok) return showToast(res.error?.message || '삭제 실패');
        if (res.data?.message) {
          mergeRoomMessages(rid, [res.data.message]);
          if (!patchActiveRoomMessages(rid, false)) render();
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

/** 1열: 서버 레일 */
function renderServerRail(dmUnread, groupRooms, groupUnread) {
  const rail = el('nav', { className: 'server-rail', 'aria-label': '서버 목록' });

  const emblemImg = el('img', {
    src: VISUAL_ASSETS.brandEmblem,
    alt: 'Echo 홈',
    decoding: 'async',
  });
  emblemImg.referrerPolicy = 'no-referrer';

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

  const isAdmin = state.me?.role === 'admin';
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
              width: '230px',
            }),
            el('h3', { className: 'empty-editorial-title', text: '아직 친구가 없어요' }),
            el('p', {
              className: 'empty-editorial-desc',
              text: '오른쪽 위 "친구 추가" 버튼으로 상대방의 아이디를 입력하면 바로 1:1 대화를 시작할 수 있습니다.',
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
      saveAppSnapshot();
      patchDiscordSidebarOnly();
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
  sseConnected = false;
  await logOutFirebase().catch(() => {});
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

/** 아이디로 친구 추가 모달 */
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

  const targetRoom = state.rooms.find((r) => String(r.roomId) === String(rid));
  if (targetRoom) {
    targetRoom.lastMessagePreview = text.slice(0, 80);
    targetRoom.lastMessageAt = tempMsg.createdAt;
  }

  if (!patchActiveRoomMessages(rid, true)) render();
  try {
    realtimeChannel?.postMessage({ type: 'NEW_MESSAGE', roomId: rid, message: tempMsg });
  } catch {}

  const res = await callApi('send', { roomId: rid, type: 'text', text, clientMsgId, replyToSeq });
  if (res.ok && res.data?.message) {
    const confirmedMsg = { ...res.data.message, senderName: state.me.displayName };
    mergeRoomMessages(rid, [confirmedMsg]);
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
  syncEngine.setRealtimeBacked(sseConnected);
  syncEngine.start();
}

// 가로 너비가 실제로 브레이크포인트를 넘을 때만 리사이즈 처리 (모바일 키보드 보호)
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
    if (!prefs?.notificationsUserDisabled) {
      verifyPushSubscriptionHealth();
    }
  }
});

window.addEventListener('hashchange', () => {
  if (!state.me) return;
  const m = window.location.hash.match(/^#room\/(.+)$/);
  if (m) {
    const rid = decodeURIComponent(m[1]);
    if (rid && String(rid) !== String(activeRoomId)) {
      openRoomFromNotification(rid, null);
    }
  }
});

/** 앱 부트스트랩 (Firebase Auth 세션 복원 + 0ms 스냅샷 + 고속 PostgreSQL 하이드레이션) */
async function init() {
  setupVisualViewportSync();
  initPwaInstallPrompt();
  onPwaInstallStateChange(() => {
    if (state.me) patchDiscordSidebarOnly();
  });

  prefs = loadPrefsSync();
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

  await auth.authStateReady();
  const fbUser = auth.currentUser;

  if (fbUser) {
    const snap = kvGetSync('app_snapshot', null);
    if (snap?.me && (!snap.firebaseUid || snap.firebaseUid === fbUser.uid)) {
      state.me = snap.me;
      state.rooms = snap.rooms || [];
      state.friends = snap.friends || [];
      for (const r of state.rooms) {
        const reads = {};
        for (const m of r.members || []) reads[m.userId] = m.lastReadSeq || 0;
        state.memberReadByRoom[r.roomId] = reads;
      }

      startRealtimeSync();
      startSseStream();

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

      loadPrefs().then((latestPrefs) => {
        prefs = latestPrefs;
        applyPrefsToDom(prefs);
        syncPrefsToSw(prefs);
      });

      callApi('me', {}, { retries: 1 }).then(async (meRes) => {
        if (meRes.ok && meRes.data?.user) {
          state.me = meRes.data.user;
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

    const [meRes, roomsRes, friendsRes, storageRes] = await Promise.all([
      callApi('me', {}, { retries: 1 }),
      callApi('listRooms', {}, { retries: 0 }),
      callApi('listFriends', {}, { retries: 0 }),
      callApi('storageInfo', {}, { retries: 0 }),
    ]);

    if (meRes.ok && meRes.data?.user) {
      state.me = meRes.data.user;
      if (roomsRes.ok && roomsRes.data?.rooms) {
        state.rooms = roomsRes.data.rooms;
        for (const r of state.rooms) {
          const reads = {};
          for (const m of r.members || []) reads[m.userId] = m.lastReadSeq || 0;
          state.memberReadByRoom[r.roomId] = reads;
        }
      }
      if (friendsRes.ok && friendsRes.data?.friends) {
        state.friends = friendsRes.data.friends;
      }
      if (storageRes.ok && storageRes.data) {
        state.storage = storageRes.data;
      }
      saveAppSnapshot();
      startRealtimeSync();
      startSseStream();
      if (state.rooms.length > 0 && window.innerWidth >= 768) {
        await selectRoom(state.rooms[0].roomId, false);
      } else {
        render();
      }
      drainAndApplyPushInbox({ triggerSync: false });
      autoSyncPushIfPermitted();
      return;
    }
    await doLocalLogout(false);
    return;
  }

  prefs = await loadPrefs();
  applyPrefsToDom(prefs);
  render();
}

init();
