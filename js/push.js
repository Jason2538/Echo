/**
 * 통합 서비스워커 + Firebase Cloud Messaging + PWA 설치 프롬프트 관리 모듈
 * - 네이티브 SW push 핸들러와 결합해 스마트폰/태블릿 백그라운드/잠금화면 알림을 안정적으로 수신
 * - 로그인/재접속 시 권한이 이미 허용되어 있으면 자동으로 FCM 토큰 갱신 및 포그라운드 리스너 재연결
 * - iOS/iPadOS Safari PWA 홈 화면 설치 감지 + 인앱 설치 버튼 지원
 */
import { CONFIG } from '../config.js';
import { callApi, getActiveGasUrl, getToken } from './api.js';
import { kvGet, kvSet } from './store.js';
import { el, openSheet, showToast, showInAppBanner, playChime, vibrateDevice, isQuietHoursNow } from './ui/dom.js';
import { VISUAL_ASSETS } from './ui/visual-assets.js';

let swReg = null;
let swListenersAttached = false;
let fcmForegroundUnsub = null;
let onOpenRoomCallback = null;
let onPushReceivedCallback = null;
let getPrefsCallback = null;
let lastPushError = '';

// PWA 설치 프롬프트 상태
let deferredInstallPrompt = null;
let pwaInstallListeners = new Set();

export function setNotificationRoomHandler(fn) {
  onOpenRoomCallback = fn;
}

export function setPushReceivedHandler(fn) {
  onPushReceivedCallback = fn;
}

export function setPrefsProvider(fn) {
  getPrefsCallback = fn;
}

/** PWA 설치 이벤트 리스너 등록 (Chromium/Android/Desktop) */
export function initPwaInstallPrompt() {
  window.addEventListener('beforeinstallprompt', (e) => {
    e.preventDefault();
    deferredInstallPrompt = e;
    for (const fn of pwaInstallListeners) fn();
  });
  window.addEventListener('appinstalled', () => {
    deferredInstallPrompt = null;
    showToast('Echo 앱이 홈 화면에 설치되었습니다!');
    for (const fn of pwaInstallListeners) fn();
  });
}

export function onPwaInstallStateChange(fn) {
  pwaInstallListeners.add(fn);
  return () => pwaInstallListeners.delete(fn);
}

export function isStandalonePwa() {
  return (
    window.matchMedia?.('(display-mode: standalone)').matches ||
    window.navigator.standalone === true
  );
}

export function isIosOrIpad() {
  const ua = navigator.userAgent || '';
  const isClassicIos = /iPhone|iPad|iPod/i.test(ua);
  // iPadOS 13+ 데스크톱 모드 사파리 감지
  const isIpadDesktopUa = navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1;
  return isClassicIos || isIpadDesktopUa;
}

export function isIosSafariNotInstalled() {
  return isIosOrIpad() && !isStandalonePwa();
}

export function isAndroidDevice() {
  return /Android/i.test(navigator.userAgent || '');
}

export function shouldShowInstallMenu() {
  return !isStandalonePwa();
}

export function canInstallPwa() {
  return Boolean(deferredInstallPrompt) && !isStandalonePwa();
}

export async function promptPwaInstall() {
  if (!deferredInstallPrompt) return false;
  await deferredInstallPrompt.prompt();
  const { outcome } = await deferredInstallPrompt.userChoice;
  if (outcome === 'accepted') {
    deferredInstallPrompt = null;
    for (const fn of pwaInstallListeners) fn();
    return true;
  }
  return false;
}

/** 안드로이드 / iOS / 데스크톱 앱 설치 전용 안내·실행 시트 */
export function openAppInstallSheet() {
  let close = () => {};
  const isAndroid = isAndroidDevice();
  const isIos = isIosOrIpad();
  const installed = isStandalonePwa();
  const nativeReady = canInstallPwa();

  const iconImg = el('img', {
    src: VISUAL_ASSETS.brandEmblem,
    alt: 'Echo 앱 아이콘',
    style: {
      width: '68px',
      height: '68px',
      borderRadius: '18px',
      boxShadow: 'var(--shadow-sm)',
      display: 'block',
      margin: '0 auto 12px',
    },
  });
  iconImg.addEventListener('error', () => {
    iconImg.src = './assets/app-icon/icon-192.png';
  });

  const body = el(
    'div',
    { style: { display: 'flex', flexDirection: 'column', gap: '16px', padding: '4px 0 8px' } },
    el(
      'div',
      { style: { textAlign: 'center' } },
      iconImg,
      el('div', { style: { fontSize: '18px', fontWeight: '700', color: 'var(--text-strong)' }, text: 'Echo 메신저 앱 설치' }),
      el('div', {
        style: { fontSize: '13px', color: 'var(--text-secondary)', marginTop: '4px', lineHeight: '1.5' },
        text: installed
          ? '이미 홈 화면 앱으로 설치되어 실행 중입니다.'
          : '홈 화면에 아이콘을 추가하면 주소창 없이 네이티브 앱처럼 더 빠르고 깔끔하게 사용할 수 있어요.',
      })
    )
  );

  if (!installed && nativeReady) {
    body.appendChild(
      el('button', {
        type: 'button',
        className: 'btn btn-primary btn-block',
        text: isAndroid ? '안드로이드에 지금 설치하기' : 'Echo 앱 지금 설치하기',
        onClick: async () => {
          const ok = await promptPwaInstall();
          if (ok) close();
          else showToast('설치가 취소되었습니다. 브라우저 메뉴에서도 언제든 설치할 수 있어요.');
        },
      })
    );
  }

  if (!installed) {
    const steps = isIos
      ? [
          'Safari 하단(또는 상단)의 공유 버튼을 눌러 주세요.',
          '아래로 스크롤해 "홈 화면에 추가"를 선택한 뒤 오른쪽 위 "추가"를 누르세요.',
        ]
      : isAndroid
        ? [
            'Chrome 또는 삼성 인터넷 오른쪽 상단의 ⋮ (더보기) 메뉴를 눌러 주세요.',
            '"앱 설치" 또는 "홈 화면에 추가"를 선택하면 Echo 아이콘이 바탕화면에 바로 생성됩니다.',
          ]
        : [
            '브라우저 주소창 오른쪽의 설치(⊕) 아이콘 또는 ⋮ 메뉴를 클릭해 주세요.',
            '"Echo 설치"를 누르면 바탕화면에서 독립 앱 창으로 실행됩니다.',
          ];

    body.appendChild(
      el(
        'div',
        { className: 'list-card', style: { padding: '14px 16px', display: 'flex', flexDirection: 'column', gap: '10px' } },
        el('div', {
          style: { fontSize: '12.5px', fontWeight: '700', color: 'var(--text-secondary)' },
          text: isAndroid ? '안드로이드 설치 방법' : isIos ? 'iPhone · iPad 설치 방법' : '데스크톱 설치 방법',
        }),
        ...steps.map((stepText, idx) =>
          el(
            'div',
            { style: { display: 'flex', gap: '10px', alignItems: 'flex-start', fontSize: '13.5px', lineHeight: '1.5' } },
            el('span', {
              style: {
                width: '22px',
                height: '22px',
                borderRadius: '50%',
                background: 'var(--accent-soft)',
                color: 'var(--accent)',
                fontWeight: '700',
                fontSize: '12px',
                display: 'inline-flex',
                alignItems: 'center',
                justifyContent: 'center',
                flexShrink: '0',
                marginTop: '1px',
              },
              text: String(idx + 1),
            }),
            el('span', { text: stepText })
          )
        )
      )
    );
  }

  body.appendChild(
    el('button', {
      type: 'button',
      className: 'btn btn-secondary btn-block',
      text: '닫기',
      onClick: () => close(),
    })
  );

  close = openSheet({
    title: '앱 설치',
    content: body,
  });
}

/** 실시간 수신 시 0ms에 가깝게 OS 시스템 알림 즉시 표시 (안드로이드/데스크톱 공통) */
export async function showInstantOsNotification({ title = 'Echo', body = '새 메시지가 도착했습니다', roomId = '', tag = '' }) {
  if (typeof Notification === 'undefined' || Notification.permission !== 'granted') return false;
  try {
    const reg = swReg || (await navigator.serviceWorker?.getRegistration?.('./'));
    if (reg?.active) {
      reg.active.postMessage({
        type: 'INSTANT_NOTIFICATION',
        title,
        body,
        roomId,
        tag: tag || (roomId ? `echo-room-${roomId}` : `echo-msg-${Date.now()}`),
      });
      return true;
    }
    if (typeof Notification === 'function') {
      new Notification(title, {
        body,
        icon: './assets/app-icon/icon-192.png?v=3',
        tag: tag || roomId || undefined,
      });
      return true;
    }
  } catch {}
  return false;
}

function detectPlatform() {
  const ua = navigator.userAgent || '';
  if (/iPad/i.test(ua) || (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1)) return 'ipados';
  if (/iPhone|iPod/i.test(ua)) return 'ios';
  if (/Android/i.test(ua)) return 'android';
  return 'desktop';
}

function postToSw(message) {
  try {
    const target = swReg?.active || navigator.serviceWorker?.controller;
    target?.postMessage(message);
  } catch {}
}

/** 현재 보고 있는 방 및 화면 가시성 상태를 서비스워커에 전달 */
export function notifySwActiveRoom(roomId, visible = document.visibilityState === 'visible') {
  postToSw({
    type: 'ACTIVE_ROOM_STATE',
    roomId: roomId || null,
    visible: Boolean(visible),
  });
}

/** 사용자 알림 설정(미리보기 숨김, 진동)을 서비스워커에 동기화 */
export function syncPrefsToSw(prefs) {
  if (!prefs) return;
  postToSw({
    type: 'SYNC_PREFS',
    hidePreview: Boolean(prefs.hidePreview),
    vibration: prefs.vibration !== false,
  });
}

/** 서비스워커 등록, 구버전 경쟁 FCM 워커 정리 및 업데이트 감지 */
export async function registerServiceWorker() {
  if (!('serviceWorker' in navigator)) return null;
  try {
    // 구버전 firebase-messaging-sw.js 등 충돌하는 레거시 서비스워커 자동 정리
    // (앱이 완전히 닫혀 있을 때 구버전 워커가 푸시를 가로채 누락되는 현상 방지)
    try {
      const regs = await navigator.serviceWorker.getRegistrations();
      const expectedScope = new URL('./', location.href).href;
      for (const r of regs) {
        const scriptUrl = r.active?.scriptURL || r.waiting?.scriptURL || r.installing?.scriptURL || '';
        const isLegacyFcm =
          scriptUrl.includes('firebase-messaging-sw.js') ||
          r.scope.includes('firebase-cloud-messaging-push-scope');
        const isOtherSameScope = r.scope === expectedScope && scriptUrl && !scriptUrl.endsWith('/sw.js');
        if (isLegacyFcm || isOtherSameScope) {
          await r.unregister().catch(() => {});
        }
      }
    } catch {}

    swReg = await navigator.serviceWorker.register('./sw.js', {
      scope: './',
      updateViaCache: 'none',
    });

    swReg.addEventListener('updatefound', () => {
      const nw = swReg.installing;
      nw?.addEventListener('statechange', () => {
        if (nw.state === 'activated' && navigator.serviceWorker.controller) {
          showToast('최신 버전이 적용되었습니다.');
        }
      });
    });

    // 활성화 대기
    const readyReg = await navigator.serviceWorker.ready;
    swReg = readyReg || swReg;

    if (!swListenersAttached) {
      swListenersAttached = true;
      navigator.serviceWorker.addEventListener('message', (event) => {
        const data = event.data || {};
        if (data.type === 'OPEN_ROOM' && data.roomId && onOpenRoomCallback) {
          onOpenRoomCallback(data.roomId, data.message || null);
        } else if (data.type === 'PUSH_RECEIVED') {
          if (onPushReceivedCallback) onPushReceivedCallback(data);
        } else if (data.type === 'PUSH_SUBSCRIPTION_CHANGED') {
          ensurePushSynced({ silent: true });
        } else if (data.type === 'SW_UPDATED' && data.version) {
          try {
            const key = `echo_sw_reloaded_${data.version}`;
            if (!sessionStorage.getItem(key)) {
              sessionStorage.setItem(key, '1');
              location.reload();
            }
          } catch {}
        }
      });
    }

    return swReg;
  } catch {
    return null;
  }
}

/** 서비스워커가 백그라운드에서 받아 저장해 둔 최신 푸시 메시지를 즉시 회수 */
export async function drainPendingPushMessages() {
  if (typeof caches === 'undefined') return [];
  try {
    const cache = await caches.open('echo-push-inbox-v1');
    const keyUrl = new URL('./__echo_push_inbox__.json', location.href).href;
    const hit = (await cache.match(keyUrl)) || (await cache.match('./__echo_push_inbox__.json'));
    if (!hit) return [];
    const list = await hit.json().catch(() => []);
    await cache.delete(keyUrl).catch(() => {});
    await cache.delete('./__echo_push_inbox__.json').catch(() => {});
    return Array.isArray(list) ? list : [];
  } catch {
    return [];
  }
}

/**
 * 실제 FCM 토큰 발급 + 서버 등록 + 포그라운드 리스너 연결 (내부 공용)
 */
async function attachFcmAndRegisterToken({ silent = false } = {}) {
  if (!CONFIG.FIREBASE?.apiKey || !CONFIG.VAPID_PUBLIC_KEY) {
    if (!silent) showToast('Firebase 키가 설정되지 않아 로컬 알림만 활성화되었습니다.');
    return { ok: false, reason: 'no_firebase_config' };
  }

  try {
    const [{ initializeApp, getApps }, { getMessaging, getToken, onMessage, isSupported }] =
      await Promise.all([
        import(/* @vite-ignore */ 'https://www.gstatic.com/firebasejs/10.14.1/firebase-app.js'),
        import(/* @vite-ignore */ 'https://www.gstatic.com/firebasejs/10.14.1/firebase-messaging.js'),
      ]);

    const supported = await isSupported().catch(() => false);
    if (!supported) {
      if (!silent) {
        if (isIosSafariNotInstalled()) {
          showToast('아이폰/아이패드는 사파리 공유 → "홈 화면에 추가"로 설치한 앱에서 알림을 켤 수 있어요.');
        } else {
          showToast('이 브라우저 환경에서는 백그라운드 웹 푸시가 지원되지 않습니다.');
        }
      }
      return { ok: false, reason: 'unsupported' };
    }

    const reg = (await registerServiceWorker()) || (await navigator.serviceWorker.ready);
    if (!reg) {
      if (!silent) showToast('서비스워커를 활성화하지 못했습니다.');
      return { ok: false, reason: 'no_sw' };
    }

    const app = getApps().length ? getApps()[0] : initializeApp(CONFIG.FIREBASE);
    const messaging = getMessaging(app);

    let fcmToken = '';
    try {
      fcmToken = await getToken(messaging, {
        vapidKey: CONFIG.VAPID_PUBLIC_KEY,
        serviceWorkerRegistration: reg,
      });
    } catch (firstErr) {
      // 브라우저에 오래된 PushSubscription이 남아 getToken이 실패할 때 기존 구독을 정리하고 1회 재시도
      try {
        const existingSub = await reg.pushManager?.getSubscription?.();
        if (existingSub) {
          await existingSub.unsubscribe();
        }
        fcmToken = await getToken(messaging, {
          vapidKey: CONFIG.VAPID_PUBLIC_KEY,
          serviceWorkerRegistration: reg,
        });
      } catch (retryErr) {
        lastPushError = retryErr?.message || firstErr?.message || 'FCM 토큰 발급 실패';
        throw retryErr || firstErr;
      }
    }

    if (!fcmToken) {
      lastPushError = '푸시 토큰이 비어 있습니다. 브라우저 알림 설정을 확인해 주세요.';
      if (!silent) showToast(lastPushError);
      return { ok: false, reason: 'empty_token' };
    }

    const regRes = await callApi('registerPushToken', {
      fcmToken,
      platform: detectPlatform(),
      userAgent: navigator.userAgent.slice(0, 180),
    });

    if (regRes.ok) {
      lastPushError = '';
      await kvSet('push_meta', {
        tokenTail: fcmToken.slice(-10),
        fcmToken,
        platform: detectPlatform(),
        registeredAt: Date.now(),
      });
    } else {
      lastPushError = regRes.error?.message || '서버에 푸시 토큰 등록 실패';
      if (!silent) showToast(lastPushError);
    }

    // 포그라운드 수신 리스너 (중복 방지)
    if (fcmForegroundUnsub) {
      try {
        fcmForegroundUnsub();
      } catch {}
      fcmForegroundUnsub = null;
    }

    fcmForegroundUnsub = onMessage(messaging, (payload) => {
      const data = payload.data || {};
      const notif = payload.notification || {};
      const prefs = getPrefsCallback ? getPrefsCallback() : null;
      const roomId = String(data.roomId || '');
      const title = String(data.title || notif.title || 'Echo');
      const rawBody = String(data.body || notif.body || '새 메시지가 도착했습니다');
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

      // 즉시 메시지 주입 + 동기화 트리거 → 메시지가 대기 시간 없이 바로 표시됨
      if (onPushReceivedCallback) {
        onPushReceivedCallback({
          roomId,
          title,
          body: rawBody,
          message: pushMessage,
        });
      }

      if (prefs && isQuietHoursNow(prefs)) return;
      if (!prefs || prefs.sound !== false) {
        playChime(prefs?.soundStyle || 'chime');
      }
      if (!prefs || prefs.vibration !== false) {
        vibrateDevice([100, 40, 100]);
      }

      showInAppBanner({
        title,
        body: prefs?.hidePreview ? '새 메시지가 도착했습니다' : rawBody,
        onClick: () => {
          if (roomId && onOpenRoomCallback) onOpenRoomCallback(roomId);
        },
      });
    });

    if (!silent && regRes.ok) {
      showToast('스마트폰·태블릿 백그라운드 푸시 알림이 활성화되었습니다!');
    }
    return { ok: Boolean(regRes.ok), token: fcmToken };
  } catch (err) {
    lastPushError = err?.message || '알 수 없는 오류';
    if (!silent) {
      showToast('푸시 등록 중 오류: ' + lastPushError);
    }
    return { ok: false, reason: lastPushError };
  }
}

/**
 * 로그인 직후 / 앱 재시작 시 이미 알림 권한이 허용되어 있다면 조용히 FCM 토큰 재등록 + 리스너 복구
 */
export async function ensurePushSynced({ silent = true } = {}) {
  if (!('Notification' in window) || Notification.permission !== 'granted') {
    return { ok: false, reason: 'not_granted' };
  }
  return attachFcmAndRegisterToken({ silent });
}

let lastHealthCheckAt = 0;

async function consumeResubscribeFlag() {
  if (typeof caches === 'undefined') return false;
  try {
    const cache = await caches.open('echo-push-inbox-v1');
    const keyUrl = new URL('./__echo_resub_needed__.json', location.href).href;
    const hit = (await cache.match(keyUrl)) || (await cache.match('./__echo_resub_needed__.json'));
    if (!hit) return false;
    await cache.delete(keyUrl).catch(() => {});
    await cache.delete('./__echo_resub_needed__.json').catch(() => {});
    return true;
  } catch {
    return false;
  }
}

/**
 * 앱 복귀 시 네이티브 Web Push 구독 상태 점검 (브라우저가 백그라운드에서 구독을 초기화했으면 즉시 자동 복구)
 */
export async function verifyPushSubscriptionHealth({ force = false } = {}) {
  if (typeof Notification === 'undefined' || Notification.permission !== 'granted') {
    return { ok: false, reason: 'not_granted' };
  }
  const now = Date.now();
  if (!force && now - lastHealthCheckAt < 180000) {
    return { ok: true, skipped: true };
  }
  lastHealthCheckAt = now;
  try {
    const reg = swReg || (await navigator.serviceWorker?.getRegistration?.('./'));
    const sub = await reg?.pushManager?.getSubscription?.();
    const resubFlag = await consumeResubscribeFlag();
    const meta = await kvGet('push_meta', null);
    const stale = !meta?.fcmToken || now - Number(meta.registeredAt || 0) > 6 * 3600 * 1000;
    if (!sub || resubFlag || stale) {
      return attachFcmAndRegisterToken({ silent: true });
    }
    return { ok: true, healthy: true };
  } catch {
    return { ok: false };
  }
}

/**
 * 알림 권한 요청 + FCM 토큰 발급 및 서버 등록
 * (반드시 사용자 버튼 클릭 핸들러에서 호출 — iOS/iPadOS 필수 규칙)
 */
export async function requestNotificationPermission() {
  if (!('Notification' in window)) {
    showToast('이 브라우저는 웹 푸시 알림을 지원하지 않습니다.');
    return 'unsupported';
  }
  if (isIosSafariNotInstalled()) {
    showToast('아이폰·아이패드는 사파리 공유 → "홈 화면에 추가"로 설치한 뒤 알림을 켤 수 있어요.');
    return 'ios_not_installed';
  }

  let perm = Notification.permission;
  if (perm !== 'granted') {
    perm = await Notification.requestPermission();
  }
  if (perm !== 'granted') {
    showToast(
      perm === 'denied'
        ? '알림이 차단되어 있습니다. 기기/브라우저 설정에서 Echo 알림을 허용해 주세요.'
        : '알림 권한이 허용되지 않았습니다.'
    );
    return perm;
  }

  const res = await attachFcmAndRegisterToken({ silent: false });
  return res.ok ? 'granted' : 'error';
}

/** 현재 기기 푸시 등록 해제 */
export async function disablePushNotifications() {
  try {
    const meta = await kvGet('push_meta', null);
    await callApi('unregisterPushToken', { fcmToken: meta?.fcmToken || '' }, { retries: 1 });
    await kvSet('push_meta', null);
    if (fcmForegroundUnsub) {
      fcmForegroundUnsub();
      fcmForegroundUnsub = null;
    }
  } catch {}
}

/** 서비스워커 기반 지연 로컬 테스트 알림 (5초 뒤 화면 잠금 상태에서 백그라운드 알림 확인용) */
export async function sendDelayedLocalTest(delayMs = 5000) {
  if (!('Notification' in window) || Notification.permission !== 'granted') {
    showToast('먼저 백그라운드 푸시 알림 권한을 허용해 주세요.');
    return false;
  }
  const reg = swReg || (await registerServiceWorker());
  if (!reg?.active) {
    showToast('서비스워커가 준비되지 않았습니다. 새로고침 후 다시 시도해 주세요.');
    return false;
  }
  reg.active.postMessage({
    type: 'LOCAL_TEST_NOTIFICATION',
    delayMs,
    title: 'Echo 백그라운드 알림 테스트',
    body: delayMs > 0 ? '화면이 꺼져 있어도 알림이 정상적으로 도착했습니다!' : '즉시 알림 테스트 성공!',
  });
  return true;
}

/**
 * 서비스워커가 delayMs 뒤 기존 GAS 서버에 실제 FCM 푸시 발송을 요청
 * (앱을 1초 만에 완전히 닫아도, Apps Script를 수정하지 않아도 실제 서버 FCM 알림 도착 검증 가능)
 */
export async function sendDelayedServerTestPush(delayMs = 5000) {
  if (!('Notification' in window) || Notification.permission !== 'granted') {
    showToast('먼저 백그라운드 푸시 알림 권한을 허용해 주세요.');
    return false;
  }
  const gasUrl = getActiveGasUrl();
  const token = await getToken();
  if (!gasUrl || !token) {
    showToast('로그인 세션을 확인해 주세요.');
    return false;
  }
  const reg = swReg || (await registerServiceWorker());
  if (reg?.active) {
    reg.active.postMessage({
      type: 'DELAYED_SERVER_TEST_PUSH',
      delayMs,
      gasUrl,
      token,
    });
    return true;
  }
  setTimeout(() => {
    callApi('testPush', {}, { retries: 0, keepalive: true }).catch(() => {});
  }, delayMs);
  return true;
}

/** 설정 화면용 푸시 진단 정보 수집 */
export async function getPushDiagnostics() {
  const supported =
    typeof window !== 'undefined' &&
    'Notification' in window &&
    'serviceWorker' in navigator &&
    'PushManager' in window;
  const permission = typeof Notification !== 'undefined' ? Notification.permission : 'unsupported';
  const meta = await kvGet('push_meta', null);
  let swActive = false;
  let hasPushSubscription = false;
  try {
    const reg = swReg || (await navigator.serviceWorker?.getRegistration?.('./'));
    swActive = Boolean(reg?.active);
    const sub = await reg?.pushManager?.getSubscription?.();
    hasPushSubscription = Boolean(sub);
  } catch {}
  return {
    supported,
    permission,
    swActive,
    hasPushSubscription,
    platform: detectPlatform(),
    isStandalone: isStandalonePwa(),
    iosNeedsInstall: isIosSafariNotInstalled(),
    tokenRegistered: Boolean(meta?.fcmToken),
    registeredAt: meta?.registeredAt || null,
    vapidConfigured: Boolean(CONFIG.VAPID_PUBLIC_KEY),
    firebaseConfigured: Boolean(CONFIG.FIREBASE?.apiKey),
    lastPushError,
  };
}

/** 앱 아이콘 배지 업데이트 */
export function updateAppBadge(count) {
  try {
    if ('setAppBadge' in navigator) {
      if (count > 0) navigator.setAppBadge(count);
      else navigator.clearAppBadge();
    }
  } catch {}
}
