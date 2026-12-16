/**
 * Echo 초고속 백엔드 API & SSE 실시간 스트림 클라이언트
 * - PostgreSQL(Cloud SQL) + Express /api/echo 및 /api/stream 직접 연동
 * - Firebase Auth ID 토큰을 요청 시 온디맨드로 획득 (localStorage에 원시 토큰 저장 안 함)
 * - SSE 스트림도 Authorization Bearer 헤더 기반 fetch 스트리밍으로 안전하게 수신 (~10ms)
 */
import { getFreshIdToken, auth } from '../src/lib/firebase.ts';

const API_ENDPOINT = '/api/echo';
const STREAM_ENDPOINT = '/api/stream';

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

/* 기존 import 호환용 안전한 노옵/헬퍼 */
export function setCustomGasUrl() {}
export function getActiveGasUrl() {
  return API_ENDPOINT;
}
export function getTokenSync() {
  return auth.currentUser ? 'firebase-session' : null;
}
export async function getToken() {
  return getFreshIdToken(false);
}
export async function setToken() {}
export function sendBackgroundPresenceClear() {}

/** 서버 응답 속도 측정 (공개 ping) */
export async function pingServer() {
  const t0 = performance.now();
  try {
    const res = await fetch(API_ENDPOINT, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ action: 'ping' }),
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
 * Echo 통합 API 호출 (POST /api/echo)
 * @param {string} action - API 액션명
 * @param {object} params - 요청 파라미터
 * @param {object} opts - { retries, timeoutMs, signal, keepalive }
 */
export async function callApi(action, params = {}, opts = {}) {
  const maxRetries = opts.retries ?? 1;
  const timeoutMs = opts.timeoutMs ?? 15000;
  const extSignal = opts.signal || null;
  let attempt = 0;
  let delay = 300;
  let forceTokenRefresh = false;

  while (true) {
    if (extSignal?.aborted) {
      return { ok: false, aborted: true, error: { code: 'ABORTED', message: '요청이 취소되었습니다.' } };
    }

    const headers = { 'Content-Type': 'application/json' };
    if (action !== 'ping') {
      const idToken = await getFreshIdToken(forceTokenRefresh);
      if (!idToken) {
        return {
          ok: false,
          error: { code: 'AUTH_REQUIRED', message: '로그인이 필요합니다.' },
        };
      }
      headers.Authorization = `Bearer ${idToken}`;
    }

    const ctrl = typeof AbortController !== 'undefined' ? new AbortController() : null;
    const onExtAbort = () => ctrl?.abort();
    if (extSignal && ctrl) {
      extSignal.addEventListener('abort', onExtAbort, { once: true });
    }
    const timer = ctrl ? setTimeout(() => ctrl.abort(), timeoutMs) : null;

    try {
      const res = await fetch(API_ENDPOINT, {
        method: 'POST',
        headers,
        body: JSON.stringify({ action, ...params }),
        keepalive: Boolean(opts.keepalive),
        signal: opts.keepalive ? undefined : ctrl?.signal,
      });

      if (timer) clearTimeout(timer);
      if (extSignal && ctrl) extSignal.removeEventListener('abort', onExtAbort);

      if (res.status === 401 && !forceTokenRefresh && action !== 'ping') {
        forceTokenRefresh = true;
        attempt += 1;
        if (attempt <= maxRetries + 1) continue;
      }

      if (res.status === 429 || res.status >= 500) {
        throw new Error(`HTTP_${res.status}`);
      }

      const json = await res.json();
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
 * 인증된 SSE 실시간 스트림 연결 (Authorization Bearer 헤더 사용, URL 쿼리 노출 없음)
 * @returns {() => void} 스트림 종료 함수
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
              const joined = dataLines.join('\n');
              try {
                const evt = JSON.parse(joined);
                onEvent?.(evt);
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
