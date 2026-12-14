/**
 * Google Apps Script 웹앱 API 클라이언트
 * - CORS 프리플라이트를 피하기 위해 항상 POST + text/plain;charset=utf-8 + JSON 문자열을 사용합니다.
 * - 실패 또는 할당량 초과 시 지수 백오프로 재시도합니다.
 * - 백그라운드 전환 시 sendBeacon으로 서버 viewing 상태를 즉시 해제해 모바일 푸시 누락을 방지합니다.
 */
import { CONFIG } from '../config.js';
import { kvGet, kvGetSync, kvSet, kvDel } from './store.js';

let cachedToken = null;
let customGasUrlOverride = '';
let connectionListeners = new Set();

export function onConnectionChange(fn) {
  connectionListeners.add(fn);
  return () => connectionListeners.delete(fn);
}

function notifyConnection(status) {
  for (const fn of connectionListeners) fn(status);
}

export function setCustomGasUrl(url) {
  customGasUrlOverride = String(url || '').trim();
}

export function getActiveGasUrl() {
  return customGasUrlOverride || CONFIG.GAS_URL;
}

const SESSION_TOKEN_KEY = `echo_session_token_${(
  (typeof location !== 'undefined' ? location.pathname.replace(/\/[^/]*$/, '') : '') || 'root'
).replace(/[^a-zA-Z0-9]/g, '_')}`;

/** 동기식 세션 토큰 즉시 조회 (알림 클릭 콜드 스타트 0ms 복원용) */
export function getTokenSync() {
  if (cachedToken) return cachedToken;
  try {
    const s = sessionStorage.getItem(SESSION_TOKEN_KEY);
    if (s) {
      cachedToken = s;
      return cachedToken;
    }
  } catch {}
  const fromLs = kvGetSync('session_token', null);
  if (fromLs) {
    cachedToken = fromLs;
    return cachedToken;
  }
  return null;
}

export async function getToken() {
  const syncTok = getTokenSync();
  if (syncTok) return syncTok;
  cachedToken = await kvGet('session_token', null);
  return cachedToken;
}

export async function setToken(token, { remember = true } = {}) {
  cachedToken = token || null;
  try {
    if (token) sessionStorage.setItem(SESSION_TOKEN_KEY, token);
    else sessionStorage.removeItem(SESSION_TOKEN_KEY);
  } catch {}
  if (token && remember) {
    await kvSet('session_token', token);
  } else {
    await kvDel('session_token');
  }
}

/**
 * 백그라운드/페이지 종료 시 서버의 viewing:<userId> 상태를 즉시 해제
 * (15초 TTL 동안 모바일 푸시가 억제되는 버그 방지)
 */
export function sendBackgroundPresenceClear() {
  const url = getActiveGasUrl();
  if (CONFIG.MOCK_MODE || !url || !cachedToken) return;
  try {
    const body = JSON.stringify({
      action: 'sync',
      token: cachedToken,
      knownUserVer: 0,
      openRoomId: '',
      knownRoomVer: 0,
      lastSeq: 0,
    });
    let sent = false;
    if (navigator.sendBeacon) {
      const blob = new Blob([body], { type: 'text/plain;charset=utf-8' });
      sent = navigator.sendBeacon(url, blob);
    }
    if (!sent) {
      fetch(url, {
        method: 'POST',
        headers: { 'Content-Type': 'text/plain;charset=utf-8' },
        body,
        keepalive: true,
        redirect: 'follow',
      }).catch(() => {});
    }
  } catch {
    // 무시
  }
}

/** 서버 연결 테스트 (응답 시간 ms 측정) */
export async function pingServer(overrideUrl = '') {
  const url = String(overrideUrl || getActiveGasUrl()).trim();
  if (!url) return { ok: false, latencyMs: 0, error: 'GAS URL이 설정되지 않았습니다.' };
  const t0 = performance.now();
  try {
    const res = await fetch(url, {
      method: 'POST',
      headers: { 'Content-Type': 'text/plain;charset=utf-8' },
      body: JSON.stringify({ action: 'ping' }),
      redirect: 'follow',
    });
    const json = await res.json();
    const latencyMs = Math.round(performance.now() - t0);
    return { ok: Boolean(json.ok), latencyMs, data: json.data || null, error: json.error?.message };
  } catch (err) {
    return { ok: false, latencyMs: Math.round(performance.now() - t0), error: err?.message || '연결 실패' };
  }
}

/**
 * Apps Script 단일 엔드포인트(doPost) 호출
 * @param {string} action - API 액션명
 * @param {object} params - 요청 파라미터
 * @param {object} opts - { retries, silent, timeoutMs, signal }
 */
export async function callApi(action, params = {}, opts = {}) {
  const url = getActiveGasUrl();
  if (CONFIG.MOCK_MODE || !url) {
    return { ok: true, data: { mock: true, action } };
  }

  const token = await getToken();
  const payload = JSON.stringify({ action, token, ...params });
  const maxRetries = opts.retries ?? 2;
  const timeoutMs = opts.timeoutMs ?? 20000;
  const extSignal = opts.signal || null;
  let attempt = 0;
  let delay = 400;

  while (true) {
    if (extSignal?.aborted) {
      return { ok: false, aborted: true, error: { code: 'ABORTED', message: '요청이 취소되었습니다.' } };
    }
    const ctrl = typeof AbortController !== 'undefined' ? new AbortController() : null;
    const onExtAbort = () => ctrl?.abort();
    if (extSignal && ctrl) {
      extSignal.addEventListener('abort', onExtAbort, { once: true });
    }
    const timer = ctrl ? setTimeout(() => ctrl.abort(), timeoutMs) : null;
    try {
      const res = await fetch(url, {
        method: 'POST',
        headers: { 'Content-Type': 'text/plain;charset=utf-8' },
        body: payload,
        redirect: 'follow',
        keepalive: Boolean(opts.keepalive),
        signal: opts.keepalive ? undefined : ctrl?.signal,
      });
      if (timer) clearTimeout(timer);
      if (extSignal && ctrl) extSignal.removeEventListener('abort', onExtAbort);
      if (res.status === 429 || res.status >= 500) {
        throw new Error(`HTTP_${res.status}`);
      }
      const json = await res.json();
      if (!json.ok && json.error?.message?.includes('Service invoked too many times')) {
        throw new Error('QUOTA_EXCEEDED');
      }
      notifyConnection('online');
      return json;
    } catch (err) {
      if (timer) clearTimeout(timer);
      if (extSignal && ctrl) extSignal.removeEventListener('abort', onExtAbort);
      if (extSignal?.aborted) {
        return { ok: false, aborted: true, error: { code: 'ABORTED', message: '요청이 취소되었습니다.' } };
      }
      attempt += 1;
      notifyConnection('reconnecting');
      if (attempt > maxRetries) {
        return {
          ok: false,
          error: {
            code: 'NETWORK_ERROR',
            message: err?.name === 'AbortError' ? '응답 시간이 초과되었습니다.' : err?.message || '서버에 연결할 수 없습니다.',
          },
        };
      }
      await new Promise((r) => setTimeout(r, delay));
      delay = Math.min(delay * 2, 5000);
    }
  }
}
