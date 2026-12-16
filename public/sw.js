/**
 * Echo 통합 서비스워커 v9
 * - 앱을 완전히 닫거나 화면이 잠겨 있어도 OS가 서비스워커를 깨워 즉시 푸시 알림 표시
 * - showNotification을 최우선 병렬 실행해 캐시/배지 지연으로 인한 알림 누락 완전 방지
 * - pushsubscriptionchange 자동 재구독 + 클라이언트 토큰 재동기화 플래그 지원
 * - Stale-While-Revalidate + 푸시 인박스로 알림 클릭 시 0초에 가까운 즉시 화면 복원
 */

const CACHE_VERSION = 'echo-shell-v20';
const PUSH_INBOX_CACHE = 'echo-push-inbox-v1';
const PUSH_INBOX_KEY = './__echo_push_inbox__.json';
const RESUB_FLAG_KEY = './__echo_resub_needed__.json';

const STATIC_SHELL = [
  './',
  './index.html',
  './manifest.webmanifest',
  './config.js',
  './css/tokens.css',
  './css/base.css',
  './css/components.css',
  './css/screens.css',
  './css/apple.css',
  './js/app.js',
  './js/api.js',
  './js/auth.js',
  './js/firebase-client.js',
  './js/chat.js',
  './js/apple-ui.js',
  './js/file-tools.js',
  './js/location-finder.js',
  './js/share-sheet.js',
  './js/push.js',
  './js/realtime-fb.js',
  './js/settings-modal.js',
  './js/store.js',
  './js/sync.js',
  './js/upload.js',
  './js/ui/dom.js',
  './js/ui/visual-assets.js',
  './assets/icons/sprite.svg',
  './assets/app-icon/icon-192.png',
  './assets/app-icon/icon-192-maskable.png',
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

async function appendPushInbox(pushMessage) {
  if (!pushMessage || !pushMessage.roomId) return;
  try {
    const cache = await caches.open(PUSH_INBOX_CACHE);
    const keyUrl = resolveAssetUrl(PUSH_INBOX_KEY);
    let list = [];
    const existing = await cache.match(keyUrl);
    if (existing) {
      const parsed = await existing.json().catch(() => []);
      if (Array.isArray(parsed)) list = parsed;
    }
    const cutoff = Date.now() - 10 * 60 * 1000;
    list = list.filter((m) => m && Number(m.createdAt || 0) >= cutoff);
    list = list.filter(
      (m) =>
        !(
          (pushMessage.seq > 0 && m.seq === pushMessage.seq && m.roomId === pushMessage.roomId) ||
          (pushMessage.clientMsgId && m.clientMsgId === pushMessage.clientMsgId)
        )
    );
    list.push(pushMessage);
    if (list.length > 30) list = list.slice(-30);
    await cache.put(
      keyUrl,
      new Response(JSON.stringify(list), {
        headers: { 'Content-Type': 'application/json; charset=utf-8' },
      })
    );
  } catch {}
}

async function markResubscribeNeeded() {
  try {
    const cache = await caches.open(PUSH_INBOX_CACHE);
    await cache.put(
      resolveAssetUrl(RESUB_FLAG_KEY),
      new Response(JSON.stringify({ needed: true, at: Date.now() }), {
        headers: { 'Content-Type': 'application/json; charset=utf-8' },
      })
    );
  } catch {}
}

async function showNotificationSafe(title, options) {
  try {
    await self.registration.showNotification(title, options);
  } catch {
    await self.registration.showNotification(title, {
      body: options.body,
      icon: options.icon,
      tag: options.tag,
      data: options.data,
    });
  }
}

/**
 * 네이티브 push 이벤트 핸들러 (앱 완전 종료 / 백그라운드 / 잠금화면에서도 100% 실행)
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

      const parsedSeq = Number(data.seq || 0);
      const receivedAt = Date.now();
      const pushMessage = roomId
        ? {
            roomId,
            seq: parsedSeq,
            messageId: String(data.messageId || ''),
            clientMsgId: String(data.clientMsgId || ''),
            senderId: String(data.senderId || ''),
            senderName: String(data.senderName || title || '상대방'),
            type: String(data.msgType || 'text'),
            text: String(data.text || rawBody || ''),
            createdAt: Number(data.createdAt || receivedAt),
            reactions: [],
            _fromNotification: parsedSeq === 0,
          }
        : null;

      // 열린 창 목록 빠르게 조회 (앱이 완전히 닫혀 있으면 clientList.length === 0)
      const clientList = await self.clients.matchAll({
        type: 'window',
        includeUncontrolled: true,
      });

      let isViewingSameRoomInForeground = false;
      for (const client of clientList) {
        try {
          client.postMessage({
            type: 'PUSH_RECEIVED',
            roomId,
            title,
            body: rawBody,
            message: pushMessage,
            receivedAt,
          });
        } catch {}

        const isFocusedVisible =
          client.visibilityState === 'visible' && Boolean(client.focused);
        if (
          isFocusedVisible &&
          roomId &&
          activeRoomState.visible &&
          activeRoomState.roomId === roomId &&
          receivedAt - activeRoomState.updatedAt < 60000
        ) {
          isViewingSameRoomInForeground = true;
        }
      }

      const tasks = [];

      // 앱이 닫혀 있거나 다른 화면을 보고 있을 때는 캐시 I/O를 기다리지 않고 최우선으로 알림 표시!
      if (!isViewingSameRoomInForeground) {
        const baseOptions = {
          body,
          icon: resolveAssetUrl('./assets/app-icon/icon-192.png?v=3'),
          badge: resolveAssetUrl('./assets/app-icon/badge-96.png'),
          tag,
          renotify: true,
          requireInteraction: false,
          silent: false,
          timestamp: receivedAt,
          data: {
            roomId,
            message: pushMessage,
            url: fcmOptions.link || (roomId ? `./#room/${encodeURIComponent(roomId)}` : './'),
            receivedAt,
          },
        };

        if (vibrationPref) {
          baseOptions.vibrate = [200, 100, 200];
        }

        tasks.push(showNotificationSafe(title, baseOptions));

        if ('setAppBadge' in self.navigator) {
          tasks.push(
            Promise.resolve()
              .then(() => self.navigator.setAppBadge(unreadCount > 0 ? unreadCount : undefined))
              .catch(() => {})
          );
        }
      }

      // 알림 클릭 시 0ms 복원용 인박스 저장도 병렬 실행
      if (pushMessage) {
        tasks.push(appendPushInbox(pushMessage));
      }

      await Promise.allSettled(tasks);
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
  } else if (msg.type === 'INSTANT_NOTIFICATION') {
    const title = msg.title || 'Echo';
    const body = hidePreviewPref ? '새 메시지가 도착했습니다' : msg.body || '새 메시지가 도착했습니다';
    const roomId = String(msg.roomId || '');
    event.waitUntil(
      showNotificationSafe(title, {
        body,
        icon: resolveAssetUrl('./assets/app-icon/icon-192.png?v=3'),
        badge: resolveAssetUrl('./assets/app-icon/badge-96.png'),
        tag: String(msg.tag || (roomId ? `echo-room-${roomId}` : `echo-${Date.now()}`)),
        renotify: true,
        silent: false,
        vibrate: vibrationPref ? [120, 50, 120] : undefined,
        data: { roomId },
      })
    );
  } else if (msg.type === 'LOCAL_TEST_NOTIFICATION') {
    const delayMs = Math.max(0, Math.min(15000, Number(msg.delayMs || 0)));
    const title = msg.title || 'Echo 테스트 알림';
    const body = msg.body || '백그라운드 알림이 정상적으로 표시됩니다!';
    event.waitUntil(
      new Promise((resolve) => setTimeout(resolve, delayMs)).then(() =>
        showNotificationSafe(title, {
          body,
          icon: resolveAssetUrl('./assets/app-icon/icon-192.png?v=3'),
          badge: resolveAssetUrl('./assets/app-icon/badge-96.png'),
          tag: `echo-test-${Date.now()}`,
          renotify: true,
          silent: false,
          vibrate: vibrationPref ? [150, 60, 150] : undefined,
          data: { roomId: msg.roomId || '' },
        })
      )
    );
  } else if (msg.type === 'DELAYED_SERVER_TEST_PUSH') {
    const delayMs = Math.max(0, Math.min(15000, Number(msg.delayMs || 5000)));
    const gasUrl = String(msg.gasUrl || '');
    const token = String(msg.token || '');
    if (gasUrl && token) {
      event.waitUntil(
        new Promise((resolve) => setTimeout(resolve, delayMs)).then(() =>
          fetch(gasUrl, {
            method: 'POST',
            headers: { 'Content-Type': 'text/plain;charset=utf-8' },
            body: JSON.stringify({ action: 'testPush', token }),
            redirect: 'follow',
          }).catch(() => {})
        )
      );
    }
  }
});

/** 알림 클릭 시 열린 Echo 창으로 포커스 + 해당 방/메시지 즉시 전달, 닫혀 있으면 새 창 열기 */
self.addEventListener('notificationclick', (event) => {
  event.notification.close();
  const notifData = event.notification.data || {};
  const roomId = notifData.roomId || '';
  const pushMessage = notifData.message || null;
  const targetUrl = resolveAssetUrl(
    roomId ? `./#room/${encodeURIComponent(roomId)}` : './'
  );

  event.waitUntil(
    self.clients
      .matchAll({ type: 'window', includeUncontrolled: true })
      .then((clients) => {
        const sameScope = clients.find((c) => c.url && c.url.startsWith(self.registration.scope));
        const chosen = sameScope || clients[0];
        if (chosen && 'focus' in chosen) {
          if (roomId) {
            try {
              chosen.postMessage({ type: 'OPEN_ROOM', roomId, message: pushMessage });
            } catch {}
          }
          return chosen.focus().then((focused) => {
            const target = focused || chosen;
            if (roomId) {
              try {
                target.postMessage({ type: 'OPEN_ROOM', roomId, message: pushMessage });
              } catch {}
            }
            return target;
          });
        }
        if (self.clients.openWindow) {
          return self.clients.openWindow(targetUrl);
        }
      })
  );
});

/**
 * 푸시 구독이 브라우저에 의해 갱신/만료되었을 때 앱이 닫혀 있어도 자동 재구독 & 재등록 예약
 */
self.addEventListener('pushsubscriptionchange', (event) => {
  event.waitUntil(
    (async () => {
      try {
        if (event.oldSubscription?.options && self.registration?.pushManager) {
          await self.registration.pushManager.subscribe(event.oldSubscription.options);
        }
      } catch {}

      await markResubscribeNeeded();

      const clients = await self.clients.matchAll({
        type: 'window',
        includeUncontrolled: true,
      });
      for (const client of clients) {
        try {
          client.postMessage({ type: 'PUSH_SUBSCRIPTION_CHANGED' });
        } catch {}
      }
    })()
  );
});

self.addEventListener('install', (event) => {
  event.waitUntil(
    caches
      .open(CACHE_VERSION)
      .then((cache) =>
        Promise.allSettled(
          STATIC_SHELL.map((rel) => {
            const req = new Request(resolveAssetUrl(rel), { cache: 'no-cache' });
            return fetch(req).then((res) => {
              if (res && res.ok) return cache.put(resolveAssetUrl(rel), res);
            });
          })
        )
      )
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
          keys
            .filter((k) => k !== CACHE_VERSION && k !== PUSH_INBOX_CACHE)
            .map((k) => caches.delete(k))
        )
      )
      .then(() => self.clients.claim())
      .then(async () => {
        const clients = await self.clients.matchAll({ type: 'window', includeUncontrolled: true });
        for (const c of clients) {
          try {
            c.postMessage({ type: 'SW_UPDATED', version: CACHE_VERSION });
          } catch {}
        }
      })
  );
});

self.addEventListener('fetch', (event) => {
  const req = event.request;
  if (req.method !== 'GET') return;

  const url = new URL(req.url);
  if (
    url.pathname.startsWith('/api/') ||
    url.hostname.includes('script.google.com') ||
    url.hostname.includes('googleusercontent.com') ||
    url.hostname.includes('googleapis.com') ||
    url.hostname.includes('gstatic.com') ||
    url.origin !== self.location.origin
  ) {
    return;
  }

  if (url.pathname.includes('/gas/')) {
    event.respondWith(fetch(new Request(req, { cache: 'no-cache' })).catch(() => caches.match(req)));
    return;
  }

  if (url.pathname.includes('/assets/')) {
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
    return;
  }

  // 앱 셸(HTML/JS/CSS): 900ms 고속 Network-First (항상 최신 코드 즉시 반영 + 오프라인/지연 시 캐시 폴백)
  const cacheKey = req.mode === 'navigate' ? resolveAssetUrl('./index.html') : req.url;
  event.respondWith(
    caches.open(CACHE_VERSION).then(async (cache) => {
      const cached =
        (await cache.match(cacheKey)) ||
        (req.mode === 'navigate' ? await cache.match(resolveAssetUrl('./')) : null);

      const networkPromise = fetch(new Request(req, { cache: 'no-cache' }))
        .then((res) => {
          if (res && res.ok) {
            cache.put(cacheKey, res.clone());
          }
          return res;
        })
        .catch(() => null);

      if (!cached) {
        const net = await networkPromise;
        return net || new Response('Offline', { status: 503 });
      }

      // 네트워크가 900ms 이내에 응답하면 항상 최신 파일 사용, 느리거나 오프라인이면 캐시 즉시 반환
      const fastNet = await Promise.race([
        networkPromise,
        new Promise((resolve) => setTimeout(() => resolve(null), 900)),
      ]);
      if (fastNet && fastNet.ok) return fastNet;
      event.waitUntil(networkPromise);
      return cached;
    })
  );
});
