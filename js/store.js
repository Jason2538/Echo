/**
 * IndexedDB + localStorage 백업 저장소
 * - 세션 토큰, 최근 대화, 오프라인 전송 대기열, 이어 올리기 상태, 확장 사용자 설정을 저장합니다.
 */
const SCOPE_DIR =
  (typeof location !== 'undefined' ? location.pathname.replace(/\/[^/]*$/, '') : '') || '/';
const SCOPE_KEY = SCOPE_DIR.replace(/[^a-zA-Z0-9]/g, '_').replace(/^_+|_+$/g, '') || 'root';
const DB_NAME = `echo_v2_${SCOPE_KEY}`;
const LS_PREFIX = `echo_v2_${SCOPE_KEY}_`;
const DB_VERSION = 1;
const STORES = ['kv', 'messages', 'outbox', 'uploads'];

let dbPromise = null;
let systemThemeListenerAttached = false;

export const DEFAULT_PREFS = {
  // 화면 & 디자인
  uiStyle: 'discord', // discord | apple
  theme: 'light', // light | dark | auto
  accentColor: 'blurple', // blurple | blue | emerald | rose | amber | violet
  fontScale: 'medium', // small | medium | large | xlarge | custom
  fontSizePct: 100, // 85 ~ 140 (%)
  density: 'normal', // compact | normal | comfortable
  timeFormat: '12h', // 12h | 24h
  reducedMotion: false,

  // 채팅 & 입력
  enterToSend: true, // false면 Enter 줄바꿈, 전송 버튼으로만 전송
  keepKeyboardOpen: true, // 모바일 전송 후 키보드 유지
  sendTypingIndicator: true,
  sendReadReceipts: true,
  largeEmoji: true,
  imageQuality: 'high', // high(2048px) | balanced(1280px) | original

  // 실시간 동기화 & 알림
  syncSpeed: 'fast', // fast(즉시) | normal(균형) | eco(절전)
  notifications: false,
  notificationsUserDisabled: false,
  hidePreview: false,
  sound: true,
  soundStyle: 'chime', // chime | pop | crystal | mute
  vibration: true,
  quietHoursEnabled: false,
  quietHoursStart: '23:00',
  quietHoursEnd: '07:00',

  // 고급 / 연결
  customGasUrl: '',
  autoDeleteDays: 0,
  onboardingDone: true,
};

/** IndexedDB 열기 */
function openDb() {
  if (dbPromise) return dbPromise;
  dbPromise = new Promise((resolve, reject) => {
    const req = indexedDB.open(DB_NAME, DB_VERSION);
    req.onupgradeneeded = () => {
      const db = req.result;
      for (const name of STORES) {
        if (!db.objectStoreNames.contains(name)) {
          db.createObjectStore(name);
        }
      }
    };
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
  return dbPromise;
}

/** 키-값 저장 */
export async function kvSet(key, value) {
  try {
    const db = await openDb();
    await new Promise((resolve, reject) => {
      const tx = db.transaction('kv', 'readwrite');
      tx.objectStore('kv').put(value, key);
      tx.oncomplete = resolve;
      tx.onerror = () => reject(tx.error);
    });
  } catch {
    // IndexedDB 불가 환경 fallback
  }
  try {
    localStorage.setItem(`${LS_PREFIX}${key}`, JSON.stringify(value));
  } catch {
    // 용량 초과 무시
  }
}

/** 동기식 로컬 캐시 즉시 조회 (콜드 스타트 0ms 화면 복원용) */
export function kvGetSync(key, fallback = null) {
  try {
    const raw = localStorage.getItem(`${LS_PREFIX}${key}`);
    return raw !== null ? JSON.parse(raw) : fallback;
  } catch {
    return fallback;
  }
}

/** 키-값 조회 */
export async function kvGet(key, fallback = null) {
  try {
    const db = await openDb();
    const val = await new Promise((resolve, reject) => {
      const tx = db.transaction('kv', 'readonly');
      const req = tx.objectStore('kv').get(key);
      req.onsuccess = () => resolve(req.result);
      req.onerror = () => reject(req.error);
    });
    if (val !== undefined) return val;
  } catch {
    // fallback
  }
  return kvGetSync(key, fallback);
}

/** 키-값 삭제 */
export async function kvDel(key) {
  try {
    const db = await openDb();
    await new Promise((resolve, reject) => {
      const tx = db.transaction('kv', 'readwrite');
      tx.objectStore('kv').delete(key);
      tx.oncomplete = resolve;
      tx.onerror = () => reject(tx.error);
    });
  } catch {}
  try {
    localStorage.removeItem(`${LS_PREFIX}${key}`);
  } catch {}
}

/** 캐시된 방 메시지 전체 정리 (세션 토큰 & 사용자 설정은 유지) */
export async function clearMessageCaches() {
  try {
    const db = await openDb();
    await new Promise((resolve, reject) => {
      const tx = db.transaction('kv', 'readwrite');
      const store = tx.objectStore('kv');
      const req = store.getAllKeys();
      req.onsuccess = () => {
        for (const k of req.result || []) {
          if (typeof k === 'string' && (k.startsWith('msgs_') || k.startsWith('up_'))) {
            store.delete(k);
          }
        }
      };
      tx.oncomplete = resolve;
      tx.onerror = () => reject(tx.error);
    });
  } catch {}
  try {
    const toRemove = [];
    for (let i = 0; i < localStorage.length; i++) {
      const k = localStorage.key(i);
      if (k && (k.startsWith(`${LS_PREFIX}msgs_`) || k.startsWith(`${LS_PREFIX}up_`))) {
        toRemove.push(k);
      }
    }
    toRemove.forEach((k) => localStorage.removeItem(k));
  } catch {}
}

function normalizeLoadedPrefs(saved) {
  const merged = {
    ...DEFAULT_PREFS,
    ...(saved || {}),
  };
  if (typeof Notification !== 'undefined') {
    if (Notification.permission === 'granted' && !merged.notificationsUserDisabled) {
      merged.notifications = true;
    } else if (Notification.permission !== 'granted') {
      merged.notifications = false;
    }
  }
  return merged;
}

/** 동기식 설정 즉시 로드 (초기 프레임 깜빡임 방지) */
export function loadPrefsSync() {
  return normalizeLoadedPrefs(kvGetSync('prefs', null));
}

/** 기본 앱 설정 로드 */
export async function loadPrefs() {
  const saved = await kvGet('prefs', null);
  return normalizeLoadedPrefs(saved);
}

/** 앱 설정 저장 및 DOM 적용 */
export async function savePrefs(partial) {
  const next = { ...(await loadPrefs()), ...partial };
  await kvSet('prefs', next);
  applyPrefsToDom(next);
  return next;
}

/** 설정 기본값 초기화 */
export async function resetPrefs() {
  const next = { ...DEFAULT_PREFS };
  if (typeof Notification !== 'undefined' && Notification.permission === 'granted') {
    next.notifications = true;
  }
  await kvSet('prefs', next);
  applyPrefsToDom(next);
  return next;
}

function resolveEffectiveTheme(theme) {
  if (theme === 'auto' || theme === 'system') {
    return window.matchMedia?.('(prefers-color-scheme: light)').matches ? 'light' : 'dark';
  }
  return theme || 'light';
}

/** 테마·글자 크기·디자인 스타일·강조색·밀도·모션을 루트 요소에 반영 */
export function applyPrefsToDom(prefs) {
  const root = document.documentElement;
  root.setAttribute('data-style', prefs.uiStyle || 'discord');
  root.setAttribute('data-theme', resolveEffectiveTheme(prefs.theme));
  root.setAttribute('data-font-scale', prefs.fontScale || 'medium');
  root.setAttribute('data-accent', prefs.accentColor || 'blurple');
  root.setAttribute('data-density', prefs.density || 'normal');
  root.setAttribute('data-reduced-motion', String(Boolean(prefs.reducedMotion)));

  const presetMap = { small: 90, medium: 100, large: 112, xlarge: 124 };
  const rawPct = Number(prefs.fontSizePct || presetMap[prefs.fontScale] || 100);
  const clampedPct = Math.max(85, Math.min(140, Math.round(rawPct)));
  root.style.setProperty('--font-scale', (clampedPct / 100).toFixed(2));

  if (!systemThemeListenerAttached && window.matchMedia) {
    systemThemeListenerAttached = true;
    const mq = window.matchMedia('(prefers-color-scheme: light)');
    mq.addEventListener?.('change', async () => {
      const cur = await loadPrefs();
      if (cur.theme === 'auto') {
        root.setAttribute('data-theme', resolveEffectiveTheme('auto'));
      }
    });
  }
}
