/**
 * Echo 공개 설정 파일
 * - 공개 저장소에 포함되므로 비밀값(서비스 계정 키, 초대 코드 등)은 절대 넣지 않습니다.
 */
export const CONFIG = {
  APP_NAME: 'Echo',
  APP_VERSION: '2.1.0',

  // false: 실제 Google Apps Script 백엔드 연동
  MOCK_MODE: false,

  // Google Apps Script 웹앱 배포 URL
  GAS_URL:
    'https://script.google.com/macros/s/AKfycbwONzBdTxG16gpVxlE4hONdeZME6vfhpBhx7p75jj2qUspTwd-wOC4HvuSXzr1ByZ-zqg/exec',

  // Firebase 웹 앱 공개 설정 (echo-messenger-2538)
  FIREBASE: {
    apiKey: 'AIzaSyBQDVMlnHCAC-OHDtsxjZ_eXpD7At0t8DA',
    authDomain: 'echo-messenger-2538.firebaseapp.com',
    projectId: 'echo-messenger-2538',
    storageBucket: 'echo-messenger-2538.firebasestorage.app',
    messagingSenderId: '291591863891',
    appId: '1:291591863891:web:ad970bb6564e025ed190a6',
  },

  // Web Push VAPID 공개키 (echo-messenger-2538)
  VAPID_PUBLIC_KEY:
    'BMQj0wBY1wZiw5PLNzVKZy_psDFQ9_Y473XULaiy_0jXLqkDrUFlU1PjJYQWw3N142HgcKe3zwxfLifeH91k_MI',

  // 기본 폴링 간격 (ms) — 반응성 개선
  POLL_INTERVALS: {
    ACTIVE_ROOM: 1000,
    ROOM_LIST: 3000,
    IDLE_MAX: 8000,
    IDLE_THRESHOLD: 180000,
  },

  // 파일 업로드 설정
  UPLOAD: {
    CHUNK_SIZE: 8 * 1024 * 1024, // 8MB (256KB 배수)
    RELAY_CHUNK_SIZE: 15 * 1024 * 1024,
    HIGH_QUALITY_MAX_DIM: 2048,
    BALANCED_MAX_DIM: 1280,
    AVATAR_MAX_DIM: 512,
  },
};
