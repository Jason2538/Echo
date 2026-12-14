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
let unsubInbox = null;
let subscribedRoomId = null;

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
  for (const fn of statusListeners) {
    try {
      fn({ status: rtStatus, error: rtLastError, latencyMs: rtLatencyMs });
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
        import(/* @vite-ignore */ `https://www.gstatic.com/firebasejs/${FB_VER}/firebase-app.js`),
        import(/* @vite-ignore */ `https://www.gstatic.com/firebasejs/${FB_VER}/firebase-firestore.js`),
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

      // 가벼운 읽기 프로브로 Firestore 활성화 + 보안 규칙 정상 여부 즉시 확인 (5초 타임아웃)
      const t0 = performance.now();
      const probeRef = firestoreMod.doc(db, COL_INBOX, '__echo_health_probe__');
      await Promise.race([
        firestoreMod.getDoc(probeRef),
        new Promise((_, reject) => setTimeout(() => reject(new Error('offline')), 5000)),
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
  for (const fn of [unsubRoomMsgs, unsubRoomTyping, unsubRoomReads, unsubRoomEvents]) {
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
}

/** 모든 실시간 구독 종료 (로그아웃 시) */
export function stopRealtimeEngine() {
  unsubscribeRealtimeRoom();
  if (typeof unsubInbox === 'function') {
    try {
      unsubInbox();
    } catch {}
  }
  unsubInbox = null;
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
  const ref = fsMod.doc(db, COL_INBOX, String(userId));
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
  const rid = String(roomId);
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
    const rid = String(roomId);
    const docId = String(msg.clientMsgId || `seq_${msg.seq || Date.now()}`);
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
          doc(db, COL_INBOX, String(uid)),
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
    await setDoc(
      doc(db, COL_ROOMS, String(roomId), 'messages', String(clientMsgId)),
      {
        roomId: String(roomId),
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
    await setDoc(doc(db, COL_ROOMS, String(roomId), 'typing', String(userId)), {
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
      doc(db, COL_ROOMS, String(roomId), 'reads', String(userId)),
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
    await setDoc(doc(db, COL_ROOMS, String(roomId), 'events', evtId), {
      type: String(type || 'refresh'),
      actorId: String(actorId || ''),
      at: Date.now(),
      ...extra,
    });
  } catch {}
}
