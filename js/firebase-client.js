/**
 * 순수 브라우저 ES 모듈 기반 Firebase Auth 클라이언트
 * - .ts 확장자나 bare npm import 없이 GitHub Pages / Vite dev / prod 어디서나 오류 없이 동작
 * - Cloud SQL Express 백엔드 모드에서만 필요 시 로드되며, localStorage에 원시 토큰을 저장하지 않음
 */
import { CONFIG } from '../config.js';

const FB_VER = '10.14.1';
const AUTH_APP_NAME = 'echo-auth-app';

let initPromise = null;
let authInstance = null;
let authMod = null;
let googleProvider = null;

async function isCloudSqlBackendActive() {
  if (typeof location === 'undefined') return false;
  const host = String(location.hostname || '').toLowerCase();
  if (host.endsWith('.github.io') || location.protocol === 'file:') {
    return false;
  }
  const ctrl = typeof AbortController !== 'undefined' ? new AbortController() : null;
  const timer = ctrl ? setTimeout(() => ctrl.abort(), 1200) : null;
  try {
    const res = await fetch('/api/health', {
      method: 'GET',
      cache: 'no-store',
      signal: ctrl?.signal,
    });
    if (timer) clearTimeout(timer);
    if (!res.ok) return false;
    const json = await res.json().catch(() => null);
    return Boolean(json && json.ok);
  } catch {
    if (timer) clearTimeout(timer);
    return false;
  }
}

async function loadFirebaseConfig() {
  // 정적 호스팅(GitHub Pages 등)에서는 사용자 Firebase 프로젝트(CONFIG.FIREBASE: echo-messenger-2538) 사용
  const useCloudSql = await isCloudSqlBackendActive();
  if (!useCloudSql) {
    return CONFIG.FIREBASE;
  }
  try {
    const res = await fetch('./firebase-applet-config.json', { cache: 'no-cache' });
    if (res.ok) {
      const cfg = await res.json();
      if (cfg && cfg.apiKey && cfg.projectId) return cfg;
    }
  } catch {}
  return CONFIG.FIREBASE;
}

export async function ensureFirebaseAuth() {
  if (authInstance && authMod) {
    return { auth: authInstance, authMod, provider: googleProvider };
  }
  if (!initPromise) {
    initPromise = (async () => {
      const [appModule, authModule, fbCfg] = await Promise.all([
        import(/* @vite-ignore */ 'https://www.gstatic.com/firebasejs/10.14.1/firebase-app.js'),
        import(/* @vite-ignore */ 'https://www.gstatic.com/firebasejs/10.14.1/firebase-auth.js'),
        loadFirebaseConfig(),
      ]);
      const existing = appModule.getApps().find((a) => a.name === AUTH_APP_NAME);
      const app = existing || appModule.initializeApp(fbCfg, AUTH_APP_NAME);
      const auth = authModule.getAuth(app);
      const provider = new authModule.GoogleAuthProvider();
      provider.setCustomParameters({ prompt: 'select_account' });
      authInstance = auth;
      authMod = authModule;
      googleProvider = provider;
      return { auth, authMod: authModule, provider };
    })().catch((err) => {
      initPromise = null;
      throw err;
    });
  }
  return initPromise;
}

export function getCurrentFirebaseUser() {
  return authInstance?.currentUser || null;
}

export async function waitForFirebaseAuthReady(timeoutMs = 2500) {
  try {
    const { auth } = await Promise.race([
      ensureFirebaseAuth(),
      new Promise((_, reject) => setTimeout(() => reject(new Error('AUTH_INIT_TIMEOUT')), timeoutMs)),
    ]);
    await Promise.race([
      auth.authStateReady(),
      new Promise((resolve) => setTimeout(resolve, timeoutMs)),
    ]);
    return auth.currentUser || null;
  } catch {
    return null;
  }
}

export async function signInWithGoogle() {
  const { auth, authMod: mod, provider } = await ensureFirebaseAuth();
  const result = await mod.signInWithPopup(auth, provider);
  return result.user;
}

export async function logOutFirebase() {
  if (!authInstance || !authMod) return;
  try {
    await authMod.signOut(authInstance);
  } catch {}
}

export async function getFreshIdToken(forceRefresh = false) {
  try {
    const { auth } = await ensureFirebaseAuth();
    const user = auth.currentUser;
    if (!user) return null;
    return await user.getIdToken(forceRefresh);
  } catch {
    return null;
  }
}
