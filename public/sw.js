/**
 * Echo 통합 서비스워커 v5
 * - 네이티브 Web Push(push 이벤트) 직접 처리:
 *   앱이 백그라운드/종료/잠금화면 상태여서 OS가 서비스워커를 새로 깨울 때도
 *   메인 스레드 postMessage나 외부 SDK 로드에 의존하지 않고 즉시 스마트폰/태블릿 알림을 표시합니다.
 * - iOS/iPadOS Safari PWA, Android Chrome PWA, Desktop 모두 호환
 * - 알림 수신 시 열린 창이 있으면 즉시 실시간 동기화(PUSH_RECEIVED) 신호 전달
 */

const CACHE_VERSION = 'echo-shell-v7';
const STATIC_SHELL = [
  './',
  './index.html',
  './manifest.webmanifest',
  './assets/icons/sprite.svg',
  './assets/app-icon/icon-192.png',
  './assets/app-icon/icon-512.png',
  './assets/app-icon/icon-512-maskable.png',
  './assets/app-icon/badge-96.png',
];

let activeRoomState = {
  roomId: null,
  visible: false,
  updatedAt: 0,
};

let hidePreviewPref = false;
let vibrationPref = true;

function resolveAssetUrl(relPath) {
  try {
    return new URL(relPath, self.registration.scope).href;
  } catch {
    return relPath;
  }
}

/**
 * 네이티브 push 이벤트 핸들러 (백그라운드 / 잠금화면 / 앱 종료 시에도 100% 실행)
 */
self.addEventListener('push', (event) => {
  event.waitUntil(
    (async () => {
      let raw = {};
      if (event.data) {
        try {
          raw = event.data.json();
        } catch {
          try {
            const text = event.data.text();
            raw = { notification: { title: 'Echo', body: text } };
          } catch {
            raw = {};
          }
        }
      }

      const data = raw.data || {};
      const notif = raw.notification || {};
      const fcmOptions = raw.fcmOptions || raw.fcm_options || {};

      const title = String(data.title || notif.title || 'Echo');
      const rawBody = String(data.body || notif.body || '새 메시지가 도착했습니다');
      const body = hidePreviewPref ? '새 메시지가 도착했습니다' : rawBody;
      const roomId = String(data.roomId || '');
      const tag = String(data.tag || roomId || `echo-${Date.now()}`);
      const unreadCount = Number(data.unreadCount || 0);

      // FCM data에 실려온 메시지 페이로드 추출 → 포그라운드 클라이언트에 즉시 주입
      const parsedSeq = Number(data.seq || 0);
      const pushMessage =
        roomId && (parsedSeq > 0 || data.text || data.clientMsgId)
          ? {
              roomId,
              seq: parsedSeq,
              messageId: String(data.messageId || ''),
              clientMsgId: String(data.clientMsgId || ''),
              senderId: String(data.senderId || ''),
              senderName: String(data.senderName || title || '상대방'),
              type: String(data.msgType || 'text'),
              text: String(data.text || rawBody || ''),
              createdAt: Number(data.createdAt || Date.now()),
              reactions: [],
            }
          : null;

      // 열린 창 목록 확인
      const clientList = await self.clients.matchAll({
        type: 'window',
        includeUncontrolled: true,
      });

      // 열린 모든 창에 즉시 메시지/동기화 트리거 전달 (포그라운드에서도 메시지가 바로 뜨게 함)
      let isViewingSameRoomInForeground = false;
      for (const client of clientList) {
        try {
          client.postMessage({
            type: 'PUSH_RECEIVED',
            roomId,
            title,
            body: rawBody,
            message: pushMessage,
            receivedAt: Date.now(),
          });
        } catch {}

        const isFocusedVisible =
          client.visibilityState === 'visible' && Boolean(client.focused);
        if (
          isFocusedVisible &&
          roomId &&
          activeRoomState.visible &&
          activeRoomState.roomId === roomId &&
          Date.now() - activeRoomState.updatedAt < 60000
        ) {
          isViewingSameRoomInForeground = true;
        }
      }

      // 같은 방을 실제로 화면에 띄워 보고 있는 경우에만 OS 중복 알림 생략
      if (isViewingSameRoomInForeground) {
        return;
      }

      // 앱 아이콘 배지 갱신 (지원 기기)
      try {
        if ('setAppBadge' in self.navigator) {
          await self.navigator.setAppBadge(unreadCount > 0 ? unreadCount : undefined);
        }
      } catch {}

      const baseOptions = {
        body,
        icon: resolveAssetUrl('./assets/app-icon/icon-192.png'),
        badge: resolveAssetUrl('./assets/app-icon/badge-96.png'),
        tag,
        renotify: true,
        silent: false,
        data: {
          roomId,
          url: fcmOptions.link || (roomId ? `./#room/${encodeURIComponent(roomId)}` : './'),
          receivedAt: Date.now(),
        },
      };

      if (vibrationPref) {
        baseOptions.vibrate = [200, 100, 200];
      }

      // 일부 브라우저(iOS Safari 등)가 특정 옵션을 거부할 경우를 대비해 안전 폴백
      try {
        await self.registration.showNotification(title, baseOptions);
      } catch {
        await self.registration.showNotification(title, {
          body,
          icon: baseOptions.icon,
          tag,
          data: baseOptions.data,
        });
      }
    })()
  );
});

/** 클라이언트(앱)에서 오는 상태/설정/로컬 테스트 알림 메시지 처리 */
self.addEventListener('message', (event) => {
  const msg = event.data || {};
  if (msg.type === 'SKIP_WAITING') {
    self.skipWaiting();
  } else if (msg.type === 'ACTIVE_ROOM_STATE') {
    activeRoomState = {
      roomId: msg.roomId || null,
      visible: Boolean(msg.visible),
      updatedAt: Date.now(),
    };
  } else if (msg.type === 'SYNC_PREFS') {
    if (typeof msg.hidePreview === 'boolean') hidePreviewPref = msg.hidePreview;
    if (typeof msg.vibration === 'boolean') vibrationPref = msg.vibration;
  } else if (msg.type === 'LOCAL_TEST_NOTIFICATION') {
    const delayMs = Math.max(0, Math.min(15000, Number(msg.delayMs || 0)));
    const title = msg.title || 'Echo 테스트 알림';
    const body = msg.body || '백그라운드 알림이 정상적으로 표시됩니다!';
    event.waitUntil(
      new Promise((resolve) => setTimeout(resolve, delayMs)).then(() =>
        self.registration.showNotification(title, {
          body,
          icon: resolveAssetUrl('./assets/app-icon/icon-192.png'),
          badge: resolveAssetUrl('./assets/app-icon/badge-96.png'),
          tag: `echo-test-${Date.now()}`,
          renotify: true,
          silent: false,
          vibrate: vibrationPref ? [200, 100, 200] : undefined,
          data: { roomId: msg.roomId || '' },
        })
      )
    );
  }
});

/** 알림 클릭 시 열린 Echo 창으로 포커스 + 해당 방 이동, 없으면 새 창 열기 */
self.addEventListener('notificationclick', (event) => {
  event.notification.close();
  const roomId = event.notification.data?.roomId || '';
  const targetUrl = resolveAssetUrl(
    roomId ? `./#room/${encodeURIComponent(roomId)}` : './'
  );

  event.waitUntil(
    self.clients
      .matchAll({ type: 'window', includeUncontrolled: true })
      .then((clients) => {
        for (const client of clients) {
          if ('focus' in client) {
            return client.focus().then((focused) => {
              const target = focused || client;
              if (roomId) target.postMessage({ type: 'OPEN_ROOM', roomId });
              return target;
            });
          }
        }
        if (self.clients.openWindow) {
          return self.clients.openWindow(targetUrl);
        }
      })
  );
});

/** 푸시 구독이 브라우저에 의해 갱신되었을 때 클라이언트에 알림 */
self.addEventListener('pushsubscriptionchange', (event) => {
  event.waitUntil(
    self.clients
      .matchAll({ type: 'window', includeUncontrolled: true })
      .then((clients) => {
        for (const client of clients) {
          client.postMessage({ type: 'PUSH_SUBSCRIPTION_CHANGED' });
        }
      })
  );
});

self.addEventListener('install', (event) => {
  event.waitUntil(
    caches
      .open(CACHE_VERSION)
      .then((cache) => cache.addAll(STATIC_SHELL))
      .catch(() => {})
  );
  self.skipWaiting();
});

self.addEventListener('activate', (event) => {
  event.waitUntil(
    caches
      .keys()
      .then((keys) =>
        Promise.all(
          keys.filter((k) => k !== CACHE_VERSION).map((k) => caches.delete(k))
        )
      )
      .then(() => self.clients.claim())
  );
});

self.addEventListener('fetch', (event) => {
  const req = event.request;
  if (req.method !== 'GET') return;

  const url = new URL(req.url);
  // GAS API, Google Drive, Firebase 요청은 캐시하지 않음
  if (
    url.hostname.includes('script.google.com') ||
    url.hostname.includes('googleusercontent.com') ||
    url.hostname.includes('googleapis.com') ||
    url.hostname.includes('gstatic.com') ||
    url.origin !== self.location.origin
  ) {
    return;
  }

  // HTML / JS / CSS는 Network-First (항상 최신 수정본 즉시 반영, 오프라인 시 캐시 폴백)
  const isAsset = url.pathname.includes('/assets/');
  if (!isAsset) {
    event.respondWith(
      fetch(req)
        .then((res) => {
          if (res && res.ok) {
            const copy = res.clone();
            caches.open(CACHE_VERSION).then((cache) => cache.put(req, copy));
          }
          return res;
        })
        .catch(() =>
          caches.match(req).then((hit) => {
            if (hit) return hit;
            if (req.mode === 'navigate') {
              return caches.match('./index.html').then((idx) => idx || caches.match('./'));
            }
            return hit;
          })
        )
    );
    return;
  }

  // 정적 이미지/아이콘은 Cache-First
  event.respondWith(
    caches.match(req).then((cached) => {
      if (cached) return cached;
      return fetch(req).then((res) => {
        if (res && res.ok) {
          const copy = res.clone();
          caches.open(CACHE_VERSION).then((cache) => cache.put(req, copy));
        }
        return res;
      });
    })
  );
});
