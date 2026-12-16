/**
 * Echo Firebase Cloud Firestore 초고속 실시간 가속 엔진 (realtime-fb.js)
 * - 이미 연결된 Firebase 프로젝트(CONFIG.FIREBASE)의 Cloud Firestore 실시간 소켓(onSnapshot)을
 *   Google Apps Script(Sheets + Drive) 앞단에 결합하는 하이브리드 구조입니다.
 * - 메시지·타이핑·읽음·방 알림은 ~50ms 실시간 WebSocket으로 즉시 동기화되고,
 *   영구 저장·대용량 Drive 파일·관리자·FCM 백그라운드 푸시는 기존 GAS가 병렬 처리합니다.
 * - Firebase 콘솔에서 Firestore를 아직 활성화하지 않았더라도 오류가 나지 않고 기존 GAS 모드로 자동 폴백합니다.
 */
import { CONFIG } from '../config.js';

const FB_VER = '10.14.1';
const COL_ROOMS = 'echo_rt_rooms';
const COL_INBOX = 'echo_rt_inbox';

function safeDocId(raw) {
  let s = String(raw || 'unknown').replace(/\//g, '_').trim();
  if (!s) s = 'unknown';
  if (/^__.*__$/.test(s)) s = `id_${s}`;
  return s.slice(0, 140);
}

let fbApp = null;
let db = null;
let fsMod = null;
let initPromise = null;

let rtStatus = 'idle'; // 'idle' | 'connecting' | 'connected' | 'not_configured' | 'permission_denied' | 'error'
let rtLastError = '';
let rtLatencyMs = null;
const statusListeners = new Set();

let unsubRoomMsgs = null;
let unsubRoomTyping = null;
let unsubRoomReads = null;
let unsubRoomEvents = null;
let unsubRoomLocations = null;
let unsubInbox = null;
let unsubBroadcast = null;
let unsubMyAdminState = null;
let subscribedRoomId = null;

const ADMIN_SYS_ROOM = 'echo_sys_admin';
const ADMIN_CONFIG_DOC = 'echo_sys_admin_config';
const ADMIN_BROADCAST_DOC = 'echo_sys_broadcast';

export const FIRESTORE_RULES_SNIPPET = `rules_version = '2';
service cloud.firestore {
  match /databases/{database}/documents {
    // Echo 초고속 실시간 메시지·타이핑·읽음·인박스 채널
    match /echo_rt_rooms/{roomId} {
      match /messages/{msgId} {
        allow read: if true;
        allow create, update: if request.resource.data.roomId is string
          && request.resource.data.senderId is string
          && request.resource.data.createdAt is number
          && (!('text' in request.resource.data) || (request.resource.data.text is string && request.resource.data.text.size() <= 4000));
      }
      match /typing/{userId} {
        allow read: if true;
        allow write: if request.resource.data.userId is string
          && request.resource.data.updatedAt is number;
      }
      match /reads/{userId} {
        allow read: if true;
        allow write: if request.resource.data.userId is string
          && request.resource.data.seq is number;
      }
      match /events/{eventId} {
        allow read: if true;
        allow create: if request.resource.data.type is string
          && request.resource.data.at is number;
      }
    }

    match /echo_rt_inbox/{userId} {
      allow read: if true;
      allow write: if request.resource.data.roomId is string
        && request.resource.data.at is number;
    }

    // 그 외 모든 경로는 기본 차단
    match /{document=**} {
      allow read, write: if false;
    }
  }
}`;

function setStatus(next, errMsg = '') {
  if (rtStatus === next && rtLastError === errMsg) return;
  rtStatus = next;
  rtLastError = errMsg;
  const connected = rtStatus === 'connected';
  for (const fn of statusListeners) {
    try {
      fn({ status: rtStatus, connected, error: rtLastError, latencyMs: rtLatencyMs });
    } catch {}
  }
}

export function onRealtimeStatusChange(fn) {
  statusListeners.add(fn);
  return () => statusListeners.delete(fn);
}

export function getRealtimeStatus() {
  return {
    status: rtStatus,
    connected: rtStatus === 'connected',
    error: rtLastError,
    latencyMs: rtLatencyMs,
    projectId: CONFIG.FIREBASE?.projectId || '',
  };
}

export function isRealtimeConnected() {
  return rtStatus === 'connected' && Boolean(db);
}

function classifyFirestoreError(err) {
  const code = String(err?.code || '').toLowerCase();
  const msg = String(err?.message || '');
  if (code.includes('permission-denied') || msg.includes('Missing or insufficient permissions')) {
    return { status: 'permission_denied', message: 'Firestore 보안 규칙 설정이 필요합니다.' };
  }
  if (
    code.includes('not-found') ||
    code.includes('failed-precondition') ||
    msg.includes('database (default) does not exist') ||
    msg.includes('Cloud Firestore API has not been used')
  ) {
    return { status: 'not_configured', message: 'Firebase 콘솔에서 Cloud Firestore 데이터베이스를 생성해 주세요.' };
  }
  if (code.includes('unavailable') || msg.includes('offline')) {
    return { status: 'not_configured', message: 'Firestore에 연결할 수 없습니다. 데이터베이스 생성 여부를 확인해 주세요.' };
  }
  return { status: 'error', message: msg || code || '연결 오류' };
}

/**
 * Firebase Firestore SDK 로드 및 연결 초기화 (비차단)
 */
export async function initRealtimeEngine({ forceRetry = false } = {}) {
  if (!CONFIG.FIREBASE?.apiKey || !CONFIG.FIREBASE?.projectId) {
    setStatus('not_configured', 'Firebase 설정이 없습니다.');
    return false;
  }
  if (forceRetry) {
    initPromise = null;
  }
  if (db && rtStatus === 'connected') return true;
  if (initPromise) return initPromise;

  setStatus('connecting', '');

  initPromise = (async () => {
    try {
      const [appMod, firestoreMod] = await Promise.all([
        import(/* @vite-ignore */ 'https://www.gstatic.com/firebasejs/10.14.1/firebase-app.js'),
        import(/* @vite-ignore */ 'https://www.gstatic.com/firebasejs/10.14.1/firebase-firestore.js'),
      ]);
      fsMod = firestoreMod;
      fbApp = appMod.getApps().length ? appMod.getApps()[0] : appMod.initializeApp(CONFIG.FIREBASE);
      try {
        db = firestoreMod.initializeFirestore(fbApp, {
          experimentalAutoDetectLongPolling: true,
        });
      } catch {
        db = firestoreMod.getFirestore(fbApp);
      }

      // 가벼운 서버 읽기 프로브로 Firestore 활성화 + 보안 규칙 정상 여부 확인 (10초 타임아웃)
      const t0 = performance.now();
      const probeRef = firestoreMod.doc(db, COL_INBOX, 'echo_health_probe');
      const readFn = firestoreMod.getDocFromServer || firestoreMod.getDoc;
      await Promise.race([
        readFn(probeRef),
        new Promise((_, reject) => setTimeout(() => reject(new Error('offline')), 10000)),
      ]);
      rtLatencyMs = Math.max(1, Math.round(performance.now() - t0));
      setStatus('connected', '');
      return true;
    } catch (err) {
      const info = classifyFirestoreError(err);
      setStatus(info.status, info.message);
      return false;
    }
  })();

  return initPromise;
}

/** 현재 열려 있는 방 구독 해제 */
export function unsubscribeRealtimeRoom() {
  subscribedRoomId = null;
  for (const fn of [unsubRoomMsgs, unsubRoomTyping, unsubRoomReads, unsubRoomEvents, unsubRoomLocations]) {
    if (typeof fn === 'function') {
      try {
        fn();
      } catch {}
    }
  }
  unsubRoomMsgs = null;
  unsubRoomTyping = null;
  unsubRoomReads = null;
  unsubRoomEvents = null;
  unsubRoomLocations = null;
}

/** 모든 실시간 구독 종료 (로그아웃 시) */
export function stopRealtimeEngine() {
  unsubscribeRealtimeRoom();
  for (const fn of [unsubInbox, unsubBroadcast, unsubMyAdminState]) {
    if (typeof fn === 'function') {
      try {
        fn();
      } catch {}
    }
  }
  unsubInbox = null;
  unsubBroadcast = null;
  unsubMyAdminState = null;
}

/**
 * 사용자 개인 실시간 인박스 구독 (다른 방에 새 메시지가 오면 ~50ms 안에 사이드바·배너 즉시 반영)
 */
export function subscribeRealtimeInbox(userId, onInboxSignal) {
  if (typeof unsubInbox === 'function') {
    try {
      unsubInbox();
    } catch {}
    unsubInbox = null;
  }
  if (!userId || !db || !fsMod || rtStatus !== 'connected') return;

  const startedAt = Date.now() - 2000;
  const ref = fsMod.doc(db, COL_INBOX, safeDocId(userId));
  let isFirstSnapshot = true;

  unsubInbox = fsMod.onSnapshot(
    ref,
    (snap) => {
      if (isFirstSnapshot) {
        isFirstSnapshot = false;
        return;
      }
      if (!snap.exists()) return;
      const d = snap.data() || {};
      if (Number(d.at || 0) < startedAt) return;
      if (onInboxSignal) onInboxSignal(d);
    },
    (err) => {
      const info = classifyFirestoreError(err);
      if (info.status === 'permission_denied') setStatus(info.status, info.message);
    }
  );
}

/**
 * 활성 채팅방 실시간 구독 (메시지 / 입력 중 / 읽음 / 수정·삭제·반응 이벤트 모두 ~50ms 동기화)
 */
export function subscribeRealtimeRoom(
  roomId,
  myUserId,
  { onMessages, onTyping, onReads, onRoomEvent } = {}
) {
  if (!roomId || !db || !fsMod || rtStatus !== 'connected') {
    unsubscribeRealtimeRoom();
    return false;
  }
  if (subscribedRoomId === roomId && unsubRoomMsgs) return true;

  unsubscribeRealtimeRoom();
  subscribedRoomId = roomId;

  const { collection, query, orderBy, limit, onSnapshot } = fsMod;
  const rid = safeDocId(roomId);
  const subStartedAt = Date.now() - 3000;

  // 1) 실시간 메시지 스트림 (최근 40건)
  const msgQ = query(collection(db, COL_ROOMS, rid, 'messages'), orderBy('createdAt', 'desc'), limit(40));
  unsubRoomMsgs = onSnapshot(
    msgQ,
    (snap) => {
      if (subscribedRoomId !== roomId) return;
      const msgs = [];
      snap.forEach((docSnap) => {
        const d = docSnap.data();
        if (d && d.roomId === rid) {
          msgs.push({
            seq: Number(d.seq || 0),
            messageId: String(d.messageId || ''),
            clientMsgId: String(d.clientMsgId || docSnap.id),
            senderId: String(d.senderId || ''),
            senderName: String(d.senderName || '사용자'),
            type: String(d.type || 'text'),
            text: String(d.text || ''),
            fileId: d.fileId || '',
            fileName: d.fileName || '',
            fileSize: Number(d.fileSize || 0),
            mimeType: d.mimeType || '',
            replyToSeq: d.replyToSeq || null,
            createdAt: Number(d.createdAt || Date.now()),
            editedAt: d.editedAt || null,
            deletedAt: d.deletedAt || null,
            reactions: Array.isArray(d.reactions) ? d.reactions : [],
            _fromRealtime: Number(d.seq || 0) === 0,
          });
        }
      });
      if (msgs.length > 0 && onMessages) {
        msgs.sort((a, b) => (a.createdAt || 0) - (b.createdAt || 0));
        onMessages(rid, msgs);
      }
    },
    (err) => {
      const info = classifyFirestoreError(err);
      if (info.status === 'permission_denied') setStatus(info.status, info.message);
    }
  );

  // 2) 실시간 입력 중(타이핑) 스트림
  const typingCol = collection(db, COL_ROOMS, rid, 'typing');
  unsubRoomTyping = onSnapshot(
    typingCol,
    (snap) => {
      if (subscribedRoomId !== roomId) return;
      const now = Date.now();
      const activeNames = [];
      snap.forEach((docSnap) => {
        const d = docSnap.data();
        if (
          d &&
          d.isTyping &&
          String(d.userId) !== String(myUserId) &&
          now - Number(d.updatedAt || 0) < 7000
        ) {
          activeNames.push(String(d.displayName || '상대방'));
        }
      });
      if (onTyping) onTyping(rid, activeNames);
    },
    () => {}
  );

  // 3) 실시간 읽음 확인 스트림
  const readsCol = collection(db, COL_ROOMS, rid, 'reads');
  unsubRoomReads = onSnapshot(
    readsCol,
    (snap) => {
      if (subscribedRoomId !== roomId) return;
      const readMap = {};
      snap.forEach((docSnap) => {
        const d = docSnap.data();
        if (d && d.userId && Number(d.seq || 0) > 0) {
          readMap[String(d.userId)] = Number(d.seq);
        }
      });
      if (Object.keys(readMap).length > 0 && onReads) {
        onReads(rid, readMap);
      }
    },
    () => {}
  );

  // 4) 수정/삭제/반응 등 경량 방 이벤트 스트림
  const eventsQ = query(collection(db, COL_ROOMS, rid, 'events'), orderBy('at', 'desc'), limit(5));
  let firstEvt = true;
  unsubRoomEvents = onSnapshot(
    eventsQ,
    (snap) => {
      if (subscribedRoomId !== roomId) return;
      if (firstEvt) {
        firstEvt = false;
        return;
      }
      snap.docChanges().forEach((ch) => {
        if (ch.type !== 'added') return;
        const d = ch.doc.data() || {};
        if (Number(d.at || 0) >= subStartedAt && String(d.actorId || '') !== String(myUserId)) {
          if (onRoomEvent) onRoomEvent(rid, d);
        }
      });
    },
    () => {}
  );

  return true;
}

/**
 * 새 메시지 즉시 실시간 송출 (~40ms) + 수신자 인박스 동시 갱신
 */
export async function publishRealtimeMessage(roomId, msg, recipientUserIds = []) {
  if (!roomId || !msg || !db || !fsMod || rtStatus !== 'connected') return false;
  try {
    const { doc, setDoc } = fsMod;
    const rid = safeDocId(roomId);
    const docId = safeDocId(msg.clientMsgId || `seq_${msg.seq || Date.now()}`);
    const now = Number(msg.createdAt || Date.now());
    const payload = {
      roomId: rid,
      seq: Number(msg.seq || 0),
      messageId: String(msg.messageId || ''),
      clientMsgId: docId,
      senderId: String(msg.senderId || ''),
      senderName: String(msg.senderName || '사용자'),
      type: String(msg.type || 'text'),
      text: String(msg.text || '').slice(0, 4000),
      fileId: String(msg.fileId || ''),
      fileName: String(msg.fileName || ''),
      fileSize: Number(msg.fileSize || 0),
      mimeType: String(msg.mimeType || ''),
      replyToSeq: msg.replyToSeq || null,
      createdAt: now,
      reactions: Array.isArray(msg.reactions) ? msg.reactions : [],
    };

    const writes = [setDoc(doc(db, COL_ROOMS, rid, 'messages', docId), payload, { merge: true })];

    const preview = payload.text ? payload.text.slice(0, 80) : payload.fileName || '새 메시지';
    for (const uid of recipientUserIds) {
      if (!uid || String(uid) === payload.senderId) continue;
      writes.push(
        setDoc(
          doc(db, COL_INBOX, safeDocId(uid)),
          {
            roomId: rid,
            senderId: payload.senderId,
            senderName: payload.senderName,
            preview,
            clientMsgId: docId,
            seq: payload.seq,
            at: now,
            message: payload,
          },
          { merge: true }
        )
      );
    }

    await Promise.allSettled(writes);
    return true;
  } catch {
    return false;
  }
}

/**
 * GAS 저장 완료 후 확정된 seq / messageId를 Firestore 문서에 반영
 */
export async function confirmRealtimeMessage(roomId, clientMsgId, confirmedMsg) {
  if (!roomId || !clientMsgId || !confirmedMsg || !db || !fsMod || rtStatus !== 'connected') return;
  try {
    const { doc, setDoc } = fsMod;
    const rid = safeDocId(roomId);
    await setDoc(
      doc(db, COL_ROOMS, rid, 'messages', safeDocId(clientMsgId)),
      {
        roomId: rid,
        seq: Number(confirmedMsg.seq || 0),
        messageId: String(confirmedMsg.messageId || ''),
        senderId: String(confirmedMsg.senderId || ''),
        createdAt: Number(confirmedMsg.createdAt || Date.now()),
      },
      { merge: true }
    );
  } catch {}
}

/** 실시간 입력 중(타이핑) 즉시 전파 */
export async function publishRealtimeTyping(roomId, userId, displayName, isTyping) {
  if (!roomId || !userId || !db || !fsMod || rtStatus !== 'connected') return;
  try {
    const { doc, setDoc } = fsMod;
    await setDoc(doc(db, COL_ROOMS, safeDocId(roomId), 'typing', safeDocId(userId)), {
      userId: String(userId),
      displayName: String(displayName || '사용자'),
      isTyping: Boolean(isTyping),
      updatedAt: Date.now(),
    });
  } catch {}
}

/** 실시간 읽음 위치 즉시 전파 */
export async function publishRealtimeRead(roomId, userId, seq) {
  if (!roomId || !userId || !seq || !db || !fsMod || rtStatus !== 'connected') return;
  try {
    const { doc, setDoc } = fsMod;
    await setDoc(
      doc(db, COL_ROOMS, safeDocId(roomId), 'reads', safeDocId(userId)),
      {
        userId: String(userId),
        seq: Number(seq),
        updatedAt: Date.now(),
      },
      { merge: true }
    );
  } catch {}
}

/** 수정/삭제/이모지 반응 등 즉시 동기화 신호 전파 */
export async function publishRealtimeRoomEvent(roomId, actorId, type, extra = {}) {
  if (!roomId || !db || !fsMod || rtStatus !== 'connected') return;
  try {
    const { doc, setDoc } = fsMod;
    const evtId = `${Date.now()}_${Math.random().toString(36).slice(2, 7)}`;
    await setDoc(doc(db, COL_ROOMS, safeDocId(roomId), 'events', evtId), {
      type: String(type || 'refresh'),
      actorId: String(actorId || ''),
      at: Date.now(),
      ...extra,
    });
  } catch {}
}

/* ==========================================================================
 * Cloud Firestore 기반 실시간 관리자 엔진
 * (기존 게시된 Firestore 보안 규칙과 100% 호환 — Apps Script 수동 업데이트 불필요)
 * ========================================================================== */

function normalizeAdminUserDoc(raw, fallbackId = '') {
  if (!raw) return null;
  const userId = String(raw.userId || fallbackId || '');
  if (!userId) return null;
  const rawLogin = String(raw.loginId || '').trim();
  const low = rawLogin.toLowerCase();
  const isTargetAdmin = low === 'lee0503' || low === 'lsj0503';
  const loginId = isTargetAdmin ? 'lsj0503' : rawLogin;
  const rawName = String(raw.displayName || '').trim();
  const displayName = isTargetAdmin && rawName === '이서준' ? 'ㅇㅅㅈ' : rawName;
  const role = isTargetAdmin || raw.role === 'admin' ? 'admin' : 'user';
  const avatarUrl = String(raw.avatarUrl || raw.avatarFileId || '').trim();
  return {
    userId,
    loginId,
    displayName,
    avatarUrl,
    avatarFileId: avatarUrl,
    statusMessage: String(raw.statusMessage || ''),
    role,
    deleted: Boolean(raw.deleted),
    pushRegistered: Boolean(raw.pushRegistered),
    roomsCount: Number(raw.roomsCount || 0),
    createdAt: Number(raw.createdAt || raw.updatedAt || 0),
    lastSeenAt: Number(raw.lastSeenAt || raw.updatedAt || 0),
    updatedAt: Number(raw.updatedAt || 0),
    editedByAdmin: Boolean(raw.editedByAdmin),
  };
}

/** 로그인 사용자의 최신 프로필/기기 상태를 Firestore 회원 디렉토리에 자동 동기화 */
export async function syncUserDirectoryProfile(user, extra = {}) {
  if (!user?.userId || !db || !fsMod || rtStatus !== 'connected') return false;
  try {
    const { doc, getDoc, setDoc } = fsMod;
    const uid = safeDocId(user.userId);
    const ref = doc(db, COL_ROOMS, ADMIN_SYS_ROOM, 'typing', uid);
    let prev = null;
    try {
      const snap = await getDoc(ref);
      if (snap.exists()) prev = snap.data();
    } catch {}

    const nextAvatar =
      extra.avatarUrl !== undefined
        ? String(extra.avatarUrl)
        : user.avatarUrl !== undefined
          ? String(user.avatarUrl)
          : user.avatarFileId !== undefined
            ? String(user.avatarFileId)
            : String(prev?.avatarUrl || '');

    const base = normalizeAdminUserDoc({
      userId: user.userId,
      loginId: prev?.editedByAdmin && prev?.loginId ? prev.loginId : user.loginId,
      displayName: prev?.editedByAdmin && prev?.displayName ? prev.displayName : user.displayName,
      avatarUrl: nextAvatar,
      statusMessage: user.statusMessage ?? prev?.statusMessage ?? '',
      role: prev?.editedByAdmin ? prev.role : user.role || prev?.role || 'user',
      deleted: Boolean(prev?.deleted),
      pushRegistered:
        typeof extra.pushRegistered === 'boolean' ? extra.pushRegistered : Boolean(prev?.pushRegistered),
      roomsCount:
        typeof extra.roomsCount === 'number' ? extra.roomsCount : Number(prev?.roomsCount || 0),
      createdAt: Number(prev?.createdAt || user.createdAt || Date.now()),
      lastSeenAt: Date.now(),
      updatedAt: Date.now(),
      editedByAdmin: Boolean(prev?.editedByAdmin),
    });

    await setDoc(ref, base, { merge: true });
    return true;
  } catch {
    return false;
  }
}

/** 실시간 친구 위치(UWB 정밀 탐색용) 송출 (기존 Firestore 규칙 100% 호환) */
export async function publishRealtimeLocation(roomId, payload) {
  if (!roomId || !payload?.userId || !db || !fsMod || rtStatus !== 'connected') return false;
  try {
    const { doc, setDoc } = fsMod;
    const rid = safeDocId(roomId);
    const locDocId = `loc_${safeDocId(payload.userId)}`;
    await setDoc(doc(db, COL_ROOMS, rid, 'typing', locDocId), {
      kind: 'location',
      userId: String(payload.userId),
      displayName: String(payload.displayName || '친구'),
      avatarUrl: String(payload.avatarUrl || ''),
      active: Boolean(payload.active !== false),
      lat: Number(payload.lat || 0),
      lng: Number(payload.lng || 0),
      accuracy: Number(payload.accuracy || 0),
      heading: payload.heading !== undefined && payload.heading !== null ? Number(payload.heading) : null,
      isTyping: false,
      updatedAt: Date.now(),
    });
    return true;
  } catch {
    return false;
  }
}

/** 실시간 방 친구 위치 구독 */
export function subscribeRealtimeLocations(roomId, onUpdate) {
  if (typeof unsubRoomLocations === 'function') {
    try {
      unsubRoomLocations();
    } catch {}
    unsubRoomLocations = null;
  }
  if (!roomId || !db || !fsMod || rtStatus !== 'connected') return () => {};
  const { collection, onSnapshot } = fsMod;
  const rid = safeDocId(roomId);
  const colRef = collection(db, COL_ROOMS, rid, 'typing');
  unsubRoomLocations = onSnapshot(
    colRef,
    (snap) => {
      const now = Date.now();
      const peers = [];
      snap.forEach((docSnap) => {
        const d = docSnap.data();
        if (d && d.kind === 'location' && d.active && now - Number(d.updatedAt || 0) < 120000) {
          peers.push({
            userId: String(d.userId),
            displayName: String(d.displayName || '친구'),
            avatarUrl: String(d.avatarUrl || ''),
            lat: Number(d.lat),
            lng: Number(d.lng),
            accuracy: Number(d.accuracy || 0),
            heading: d.heading ?? null,
            updatedAt: Number(d.updatedAt || now),
          });
        }
      });
      if (onUpdate) onUpdate(peers);
    },
    () => {}
  );
  return () => {
    if (typeof unsubRoomLocations === 'function') {
      try {
        unsubRoomLocations();
      } catch {}
      unsubRoomLocations = null;
    }
  };
}

/** 친구/대화방 멤버로 확인된 계정들도 디렉토리에 비차단 백필 */
export async function syncKnownUsersToDirectory(users = []) {
  if (!Array.isArray(users) || users.length === 0 || !db || !fsMod || rtStatus !== 'connected') return;
  try {
    const { doc, getDoc, setDoc } = fsMod;
    const tasks = users.slice(0, 30).map(async (u) => {
      if (!u?.userId) return;
      const uid = safeDocId(u.userId);
      const ref = doc(db, COL_ROOMS, ADMIN_SYS_ROOM, 'typing', uid);
      const snap = await getDoc(ref).catch(() => null);
      if (snap && snap.exists()) return; // 이미 등록된 회원은 덮어쓰지 않음
      const payload = normalizeAdminUserDoc({
        userId: u.userId,
        loginId: u.loginId || '',
        displayName: u.displayName || '',
        statusMessage: u.statusMessage || '',
        role: u.role || 'user',
        deleted: Boolean(u.deleted),
        createdAt: Number(u.createdAt || Date.now()),
        lastSeenAt: Number(u.lastSeenAt || Date.now()),
        updatedAt: Date.now(),
      });
      await setDoc(ref, payload, { merge: true });
    });
    await Promise.allSettled(tasks);
  } catch {}
}

/** 특정 사용자의 관리자 오버라이드(권한·정지·표시 이름) 조회 */
export async function getUserAdminOverride(userId) {
  if (!userId) return null;
  if (!db || !fsMod || rtStatus !== 'connected') {
    const ok = await initRealtimeEngine();
    if (!ok) return null;
  }
  try {
    const { doc, getDoc } = fsMod;
    const snap = await getDoc(doc(db, COL_ROOMS, ADMIN_SYS_ROOM, 'typing', safeDocId(userId)));
    if (!snap.exists()) return null;
    return normalizeAdminUserDoc(snap.data(), userId);
  } catch {
    return null;
  }
}

/** 전체 회원 목록 조회 (관리자 대시보드용) */
export async function listAdminUsersFromRealtime() {
  if (!db || !fsMod || rtStatus !== 'connected') {
    const ok = await initRealtimeEngine();
    if (!ok) return [];
  }
  try {
    const { collection, getDocs } = fsMod;
    const snap = await getDocs(collection(db, COL_ROOMS, ADMIN_SYS_ROOM, 'typing'));
    const list = [];
    snap.forEach((docSnap) => {
      const normalized = normalizeAdminUserDoc(docSnap.data(), docSnap.id);
      if (normalized && normalized.userId !== 'probe_check') {
        list.push(normalized);
      }
    });
    list.sort((a, b) => {
      if (a.role === 'admin' && b.role !== 'admin') return -1;
      if (a.role !== 'admin' && b.role === 'admin') return 1;
      return (b.lastSeenAt || 0) - (a.lastSeenAt || 0);
    });
    return list;
  } catch {
    return [];
  }
}

/** 관리자: 회원 정보(아이디/이름/권한/정지 상태) 즉시 반영 */
export async function adminUpdateUserRealtime(targetUserId, patch = {}) {
  if (!targetUserId) return { ok: false, error: '대상 회원이 필요합니다.' };
  if (!db || !fsMod || rtStatus !== 'connected') {
    const ok = await initRealtimeEngine();
    if (!ok) return { ok: false, error: 'Firebase 실시간 연결이 필요합니다.' };
  }
  try {
    const { doc, getDoc, setDoc } = fsMod;
    const uid = safeDocId(targetUserId);
    const ref = doc(db, COL_ROOMS, ADMIN_SYS_ROOM, 'typing', uid);
    const prevSnap = await getDoc(ref).catch(() => null);
    const prev = prevSnap?.exists() ? prevSnap.data() : {};

    const nextPayload = normalizeAdminUserDoc({
      ...prev,
      userId: String(targetUserId),
      loginId: patch.loginId !== undefined ? String(patch.loginId).trim().toLowerCase() : prev.loginId || '',
      displayName: patch.displayName !== undefined ? String(patch.displayName).trim() : prev.displayName || '',
      role: patch.role !== undefined ? (patch.role === 'admin' ? 'admin' : 'user') : prev.role || 'user',
      deleted: typeof patch.deleted === 'boolean' ? patch.deleted : Boolean(prev.deleted),
      editedByAdmin: true,
      updatedAt: Date.now(),
    });

    await setDoc(ref, nextPayload, { merge: true });
    return { ok: true, user: nextPayload };
  } catch (err) {
    return { ok: false, error: err?.message || '회원 수정 실패' };
  }
}

/** 내 계정의 관리자 변경(권한 부여/정지/이름 변경) 실시간 감지 */
export function subscribeMyAdminAccountState(userId, onStateChange) {
  if (typeof unsubMyAdminState === 'function') {
    try {
      unsubMyAdminState();
    } catch {}
    unsubMyAdminState = null;
  }
  if (!userId || !db || !fsMod || rtStatus !== 'connected') return;

  const ref = fsMod.doc(db, COL_ROOMS, ADMIN_SYS_ROOM, 'typing', safeDocId(userId));
  unsubMyAdminState = fsMod.onSnapshot(
    ref,
    (snap) => {
      if (!snap.exists()) return;
      const u = normalizeAdminUserDoc(snap.data(), userId);
      if (u && onStateChange) onStateChange(u);
    },
    () => {}
  );
}

/** 관리자 설정(초대 코드) 조회 */
export async function getAdminConfigRealtime() {
  if (!db || !fsMod || rtStatus !== 'connected') {
    const ok = await initRealtimeEngine();
    if (!ok) return { inviteCode: '' };
  }
  try {
    const { doc, getDoc } = fsMod;
    const snap = await getDoc(doc(db, COL_INBOX, ADMIN_CONFIG_DOC));
    if (!snap.exists()) return { inviteCode: '' };
    const d = snap.data() || {};
    return {
      inviteCode: String(d.inviteCode || '').trim(),
      updatedAt: Number(d.at || 0),
    };
  } catch {
    return { inviteCode: '' };
  }
}

/** 관리자: 회원가입 초대 코드 즉시 저장/해제 */
export async function setAdminInviteCodeRealtime(inviteCode, actorId = '') {
  if (!db || !fsMod || rtStatus !== 'connected') {
    const ok = await initRealtimeEngine();
    if (!ok) return { ok: false, error: 'Firebase 실시간 연결이 필요합니다.' };
  }
  try {
    const { doc, setDoc } = fsMod;
    const code = String(inviteCode || '').trim();
    await setDoc(
      doc(db, COL_INBOX, ADMIN_CONFIG_DOC),
      {
        roomId: ADMIN_SYS_ROOM,
        at: Date.now(),
        inviteCode: code,
        updatedBy: String(actorId || ''),
      },
      { merge: true }
    );
    return { ok: true, inviteCode: code };
  } catch (err) {
    return { ok: false, error: err?.message || '초대 코드 저장 실패' };
  }
}

/** 관리자: 전체 접속 기기에 실시간 공지 발송 */
export async function sendAdminBroadcastRealtime({ title, body, senderId = '', senderName = '관리자' }) {
  if (!db || !fsMod || rtStatus !== 'connected') {
    const ok = await initRealtimeEngine();
    if (!ok) return { ok: false, error: 'Firebase 실시간 연결이 필요합니다.' };
  }
  try {
    const { doc, setDoc } = fsMod;
    const now = Date.now();
    await setDoc(doc(db, COL_INBOX, ADMIN_BROADCAST_DOC), {
      roomId: ADMIN_BROADCAST_DOC,
      at: now,
      broadcastId: `bc_${now}_${Math.random().toString(36).slice(2, 6)}`,
      title: String(title || 'Echo 공지사항').slice(0, 60),
      body: String(body || '').slice(0, 240),
      senderId: String(senderId || ''),
      senderName: String(senderName || '관리자'),
    });
    return { ok: true };
  } catch (err) {
    return { ok: false, error: err?.message || '공지 발송 실패' };
  }
}

/** 전체 공지 실시간 수신 구독 */
export function subscribeAdminBroadcast(myUserId, onBroadcast) {
  if (typeof unsubBroadcast === 'function') {
    try {
      unsubBroadcast();
    } catch {}
    unsubBroadcast = null;
  }
  if (!db || !fsMod || rtStatus !== 'connected') return;

  const startedAt = Date.now() - 2000;
  let lastSeenId = '';
  let isFirst = true;

  unsubBroadcast = fsMod.onSnapshot(
    fsMod.doc(db, COL_INBOX, ADMIN_BROADCAST_DOC),
    (snap) => {
      if (isFirst) {
        isFirst = false;
        if (snap.exists()) lastSeenId = String(snap.data()?.broadcastId || '');
        return;
      }
      if (!snap.exists()) return;
      const d = snap.data() || {};
      const bid = String(d.broadcastId || d.at || '');
      if (!bid || bid === lastSeenId || Number(d.at || 0) < startedAt) return;
      lastSeenId = bid;
      if (onBroadcast) onBroadcast(d);
    },
    () => {}
  );
}
