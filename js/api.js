/**
 * Echo 듀얼 모드 고속 API & 실시간 스트림 클라이언트
 * - 풀스택 Express + Cloud SQL(PostgreSQL) 환경에서는 /api/echo + /api/stream(SSE ~10ms) 자동 사용
 * - 정적 호스팅(GitHub Pages 등)에서는 Google Apps Script + Firestore 실시간 엔진으로 자동 전환
 * - 순수 브라우저 ES 모듈 100% 호환 (빌드 단계 없이도 즉시 실행)
 */
import { CONFIG } from '../config.js';
import { kvGet, kvGetSync, kvSet, kvDel } from './store.js';
import { getFreshIdToken, getCurrentFirebaseUser } from './firebase-client.js';

const API_ENDPOINT = '/api/echo';
const STREAM_ENDPOINT = '/api/stream';

let backendMode = null; // 'cloudsql' | 'gas'
let detectPromise = null;

let cachedToken = null;
let customGasUrlOverride = '';
let connectionListeners = new Set();

export function onConnectionChange(fn) {
  connectionListeners.add(fn);
  return () => connectionListeners.delete(fn);
}

function notifyConnection(status) {
  for (const fn of connectionListeners) {
    try {
      fn(status);
    } catch {}
  }
}

export function isStaticHost() {
  if (typeof location === 'undefined') return false;
  const host = String(location.hostname || '').toLowerCase();
  return host.endsWith('.github.io') || location.protocol === 'file:';
}

/** 현재 실행 환경의 백엔드 모드 감지 (GitHub Pages는 0ms 즉시 'gas', 풀스택 서버는 'cloudsql') */
export async function detectBackendMode() {
  if (backendMode) return backendMode;
  if (isStaticHost()) {
    backendMode = 'gas';
    return backendMode;
  }
  if (!detectPromise) {
    detectPromise = (async () => {
      const ctrl = typeof AbortController !== 'undefined' ? new AbortController() : null;
      const timer = ctrl ? setTimeout(() => ctrl.abort(), 1400) : null;
      try {
        const res = await fetch('/api/health', {
          method: 'GET',
          cache: 'no-store',
          signal: ctrl?.signal,
        });
        if (timer) clearTimeout(timer);
        if (res.ok) {
          const json = await res.json().catch(() => null);
          if (json && json.ok) {
            backendMode = 'cloudsql';
            return backendMode;
          }
        }
      } catch {
        if (timer) clearTimeout(timer);
      }
      backendMode = 'gas';
      return backendMode;
    })();
  }
  return detectPromise;
}

export function getBackendModeSync() {
  if (backendMode) return backendMode;
  return isStaticHost() ? 'gas' : 'cloudsql';
}

export function setCustomGasUrl(url) {
  customGasUrlOverride = String(url || '').trim();
}

export function getActiveGasUrl() {
  if (backendMode === 'cloudsql') return API_ENDPOINT;
  return customGasUrlOverride || CONFIG.GAS_URL;
}

const SESSION_TOKEN_KEY = `echo_session_token_${(
  (typeof location !== 'undefined' ? location.pathname.replace(/\/[^/]*$/, '') : '') || 'root'
).replace(/[^a-zA-Z0-9]/g, '_')}`;

/** 동기식 세션 토큰 조회 (GAS 모드 0ms 복원용 / Cloud SQL 모드에서는 Firebase Auth 세션 확인) */
export function getTokenSync() {
  if (backendMode === 'cloudsql') {
    return getCurrentFirebaseUser() ? 'firebase-session' : null;
  }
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
  const mode = await detectBackendMode();
  if (mode === 'cloudsql') {
    return getFreshIdToken(false);
  }
  const syncTok = getTokenSync();
  if (syncTok) return syncTok;
  cachedToken = await kvGet('session_token', null);
  return cachedToken;
}

export async function setToken(token, { remember = true } = {}) {
  if (backendMode === 'cloudsql') return;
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

export function sendBackgroundPresenceClear() {
  if (backendMode !== 'gas' || !cachedToken) return;
  const url = customGasUrlOverride || CONFIG.GAS_URL;
  if (!url) return;
  try {
    const body = JSON.stringify({
      action: 'sync',
      token: cachedToken,
      knownUserVer: 0,
      openRoomId: '',
      knownRoomVer: 0,
      lastSeq: 0,
    });
    if (navigator.sendBeacon) {
      navigator.sendBeacon(url, new Blob([body], { type: 'text/plain;charset=utf-8' }));
    }
  } catch {}
}

/** 서버 연결 테스트 (응답 시간 ms 측정) */
export async function pingServer() {
  const mode = await detectBackendMode();
  const t0 = performance.now();
  try {
    const res =
      mode === 'cloudsql'
        ? await fetch(API_ENDPOINT, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ action: 'ping' }),
          })
        : await fetch(customGasUrlOverride || CONFIG.GAS_URL, {
            method: 'POST',
            headers: { 'Content-Type': 'text/plain;charset=utf-8' },
            body: JSON.stringify({ action: 'ping' }),
            redirect: 'follow',
          });
    const json = await res.json();
    const latencyMs = Math.round(performance.now() - t0);
    return { ok: Boolean(json.ok), latencyMs, data: json.data || null, error: json.error?.message };
  } catch (err) {
    return {
      ok: false,
      latencyMs: Math.round(performance.now() - t0),
      error: err?.message || '연결 실패',
    };
  }
}

/**
 * 통합 API 호출 (Cloud SQL /api/echo 또는 GAS 자동 분기)
 */
export async function callApi(action, params = {}, opts = {}) {
  const mode = await detectBackendMode();
  const maxRetries = opts.retries ?? 1;
  const timeoutMs = opts.timeoutMs ?? (mode === 'cloudsql' ? 15000 : 20000);
  const extSignal = opts.signal || null;
  let attempt = 0;
  let delay = 350;
  let forceTokenRefresh = false;

  while (true) {
    if (extSignal?.aborted) {
      return { ok: false, aborted: true, error: { code: 'ABORTED', message: '요청이 취소되었습니다.' } };
    }

    let url = API_ENDPOINT;
    let headers = { 'Content-Type': 'application/json' };
    let bodyStr = '';

    if (mode === 'cloudsql') {
      if (action !== 'ping') {
        const idToken = await getFreshIdToken(forceTokenRefresh);
        if (!idToken) {
          return { ok: false, error: { code: 'AUTH_REQUIRED', message: '로그인이 필요합니다.' } };
        }
        headers.Authorization = `Bearer ${idToken}`;
      }
      bodyStr = JSON.stringify({ action, ...params });
    } else {
      url = customGasUrlOverride || CONFIG.GAS_URL;
      if (CONFIG.MOCK_MODE || !url) {
        return { ok: true, data: { mock: true, action } };
      }
      const token = await getToken();
      headers = { 'Content-Type': 'text/plain;charset=utf-8' };
      bodyStr = JSON.stringify({ action, token, ...params });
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
        headers,
        body: bodyStr,
        redirect: 'follow',
        keepalive: Boolean(opts.keepalive),
        signal: opts.keepalive ? undefined : ctrl?.signal,
      });

      if (timer) clearTimeout(timer);
      if (extSignal && ctrl) extSignal.removeEventListener('abort', onExtAbort);

      if (mode === 'cloudsql' && res.status === 401 && !forceTokenRefresh && action !== 'ping') {
        forceTokenRefresh = true;
        attempt += 1;
        if (attempt <= maxRetries + 1) continue;
      }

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
      delay = Math.min(delay * 2, 4000);
    }
  }
}

/**
 * Cloud SQL 모드 전용 인증 SSE 실시간 스트림 연결 (~10ms)
 */
export function connectRealtimeStream({ onEvent, onStatus } = {}) {
  const controller = new AbortController();
  const { signal } = controller;
  let retryDelay = 2000;
  let stopped = false;

  const sleep = (ms) =>
    new Promise((resolve) => {
      const t = setTimeout(resolve, ms);
      signal.addEventListener(
        'abort',
        () => {
          clearTimeout(t);
          resolve();
        },
        { once: true }
      );
    });

  const run = async () => {
    const mode = await detectBackendMode();
    if (mode !== 'cloudsql') {
      onStatus?.(false);
      return;
    }

    while (!stopped && !signal.aborted) {
      try {
        const token = await getFreshIdToken(false);
        if (!token) {
          onStatus?.(false);
          return;
        }

        const res = await fetch(STREAM_ENDPOINT, {
          method: 'GET',
          headers: {
            Authorization: `Bearer ${token}`,
            Accept: 'text/event-stream',
          },
          cache: 'no-store',
          signal,
        });

        if (res.status === 401 || res.status === 403) {
          const refreshed = await getFreshIdToken(true);
          if (!refreshed) {
            onStatus?.(false);
            return;
          }
          await sleep(retryDelay);
          retryDelay = Math.min(retryDelay * 1.6, 15000);
          continue;
        }

        if (!res.ok || !res.body) {
          throw new Error(`SSE_HTTP_${res.status}`);
        }

        retryDelay = 2000;
        notifyConnection('online');
        onStatus?.(true);

        const reader = res.body.getReader();
        const decoder = new TextDecoder('utf-8');
        let buffer = '';

        while (!stopped && !signal.aborted) {
          const { done, value } = await reader.read();
          if (done) break;
          buffer += decoder.decode(value, { stream: true });

          let boundary = buffer.indexOf('\n\n');
          while (boundary !== -1) {
            const rawBlock = buffer.slice(0, boundary);
            buffer = buffer.slice(boundary + 2);

            const dataLines = rawBlock
              .split('\n')
              .filter((line) => line.startsWith('data:'))
              .map((line) => line.slice(5).trim());

            if (dataLines.length > 0) {
              try {
                onEvent?.(JSON.parse(dataLines.join('\n')));
              } catch {}
            }
            boundary = buffer.indexOf('\n\n');
          }
        }
      } catch {
        if (stopped || signal.aborted) break;
        onStatus?.(false);
        notifyConnection('reconnecting');
      }

      if (stopped || signal.aborted) break;
      await sleep(retryDelay);
      retryDelay = Math.min(Math.round(retryDelay * 1.6), 15000);
    }
  };

  run();

  return () => {
    stopped = true;
    controller.abort();
    onStatus?.(false);
  };
}
