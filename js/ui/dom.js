/**
 * 안전한 DOM 유틸리티 및 공용 UI 컴포넌트
 * - XSS 방지를 위해 사용자 입력은 항상 textContent로만 삽입합니다.
 */

const AVATAR_GRADIENTS = [
  ['#5AC8FA', '#007AFF'],
  ['#64D2FF', '#32D7C4'],
  ['#FF9F0A', '#FF375F'],
  ['#BF5AF2', '#5E5CE6'],
  ['#30D158', '#00C7BE'],
  ['#FF6482', '#FF9500'],
  ['#5E5CE6', '#0A84FF'],
];

/** 요소 생성 헬퍼 */
export function el(tag, props = {}, ...children) {
  const node = document.createElement(tag);
  for (const [k, v] of Object.entries(props || {})) {
    if (v === null || v === undefined || v === false) continue;
    if (k === 'className') node.className = v;
    else if (k === 'text') node.textContent = v;
    else if (k === 'style' && typeof v === 'object') Object.assign(node.style, v);
    else if (k.startsWith('on') && typeof v === 'function') {
      node.addEventListener(k.slice(2).toLowerCase(), v);
    } else if (k === 'dataset' && typeof v === 'object') {
      Object.assign(node.dataset, v);
    } else {
      node.setAttribute(k, v === true ? '' : String(v));
    }
  }
  for (const ch of children.flat()) {
    if (ch === null || ch === undefined || ch === false) continue;
    node.appendChild(typeof ch === 'string' || typeof ch === 'number' ? document.createTextNode(String(ch)) : ch);
  }
  return node;
}

/** 인라인 SVG 아이콘 정의 (외부 sprite.svg 경로 의존 제거 → 어떤 호스팅/하위경로에서도 절대 깨지지 않음) */
const ICON_DEFS = {
  chat: { fill: false, body: '<path d="M21 11.5a8.38 8.38 0 0 1-.9 3.8 8.5 8.5 0 0 1-7.6 4.7 8.38 8.38 0 0 1-3.8-.9L3 21l1.9-5.7a8.38 8.38 0 0 1-.9-3.8 8.5 8.5 0 0 1 4.7-7.6 8.38 8.38 0 0 1 3.8-.9h.5a8.48 8.48 0 0 1 8 8v.5z"/>' },
  'chat-fill': { fill: true, body: '<path d="M12 3C6.9 3 3 6.6 3 11.2c0 1.5.4 2.9 1.2 4.1L2.9 20.1a.8.8 0 0 0 1 1l4.9-1.3c1 .5 2.1.7 3.2.7 5.1 0 9-3.6 9-8.3S17.1 3 12 3z"/>' },
  friends: { fill: false, body: '<path d="M16 21v-2a4 4 0 0 0-4-4H6a4 4 0 0 0-4 4v2"/><circle cx="9" cy="7" r="4"/><path d="M22 21v-2a4 4 0 0 0-3-3.87"/><path d="M16 3.13a4 4 0 0 1 0 7.75"/>' },
  'friends-fill': { fill: true, body: '<circle cx="9" cy="7.5" r="4"/><path d="M2.5 20.5a6.5 6.5 0 0 1 13 0 .5.5 0 0 1-.5.5H3a.5.5 0 0 1-.5-.5z"/><circle cx="16.5" cy="8.5" r="3" opacity=".75"/><path d="M16.5 13.5c2.8 0 5 2 5 4.8v1.2a.5.5 0 0 1-.5.5h-4a.5.5 0 0 1-.5-.5v-.7a7.8 7.8 0 0 0-1.6-4.8c.5-.3 1-.5 1.6-.5z" opacity=".75"/>' },
  settings: { fill: false, body: '<circle cx="12" cy="12" r="3"/><path d="M19.4 15a1.65 1.65 0 0 0 .33 1.82l.06.06a2 2 0 1 1-2.83 2.83l-.06-.06a1.65 1.65 0 0 0-1.82-.33 1.65 1.65 0 0 0-1 1.51V21a2 2 0 1 1-4 0v-.09A1.65 1.65 0 0 0 9 19.4a1.65 1.65 0 0 0-1.82.33l-.06.06a2 2 0 1 1-2.83-2.83l.06-.06a1.65 1.65 0 0 0 .33-1.82 1.65 1.65 0 0 0-1.51-1H3a2 2 0 1 1 0-4h.09A1.65 1.65 0 0 0 4.6 9a1.65 1.65 0 0 0-.33-1.82l-.06-.06a2 2 0 1 1 2.83-2.83l.06.06a1.65 1.65 0 0 0 1.82.33H9a1.65 1.65 0 0 0 1-1.51V3a2 2 0 1 1 4 0v.09a1.65 1.65 0 0 0 1 1.51 1.65 1.65 0 0 0 1.82-.33l.06-.06a2 2 0 1 1 2.83 2.83l-.06.06a1.65 1.65 0 0 0-.33 1.82V9c.26.6.85 1 1.51 1H21a2 2 0 1 1 0 4h-.09a1.65 1.65 0 0 0-1.51 1z"/>' },
  'settings-fill': { fill: true, body: '<path fill-rule="evenodd" clip-rule="evenodd" d="M10.4 2.6a1.6 1.6 0 0 1 3.2 0v.4a1.8 1.8 0 0 0 2.7 1.1l.3-.2a1.6 1.6 0 0 1 2.3 2.3l-.2.3a1.8 1.8 0 0 0 1.1 2.7h.4a1.6 1.6 0 0 1 0 3.2h-.4a1.8 1.8 0 0 0-1.1 2.7l.2.3a1.6 1.6 0 0 1-2.3 2.3l-.3-.2a1.8 1.8 0 0 0-2.7 1.1v.4a1.6 1.6 0 0 1-3.2 0v-.4a1.8 1.8 0 0 0-2.7-1.1l-.3.2a1.6 1.6 0 0 1-2.3-2.3l.2-.3a1.8 1.8 0 0 0-1.1-2.7H3.6a1.6 1.6 0 0 1 0-3.2H4a1.8 1.8 0 0 0 1.1-2.7l-.2-.3a1.6 1.6 0 0 1 2.3-2.3l.3.2a1.8 1.8 0 0 0 2.7-1.1v-.4zM12 8.8a3.2 3.2 0 1 0 0 6.4 3.2 3.2 0 0 0 0-6.4z"/>' },
  compose: { fill: false, body: '<path d="M12 20h9"/><path d="M16.5 3.5a2.12 2.12 0 1 1 3 3L7 19l-4 1 1-4 12.5-12.5z"/>' },
  plus: { fill: false, sw: '2', body: '<line x1="12" y1="5" x2="12" y2="19"/><line x1="5" y1="12" x2="19" y2="12"/>' },
  camera: { fill: false, body: '<path d="M23 19a2 2 0 0 1-2 2H3a2 2 0 0 1-2-2V8a2 2 0 0 1 2-2h4l2-3h6l2 3h4a2 2 0 0 1 2 2z"/><circle cx="12" cy="13" r="4"/>' },
  photo: { fill: false, body: '<rect x="3" y="3" width="18" height="18" rx="3" ry="3"/><circle cx="8.5" cy="8.5" r="1.5"/><path d="M21 15l-5-5L5 21"/>' },
  file: { fill: false, body: '<path d="M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8z"/><polyline points="14 2 14 8 20 8"/><line x1="16" y1="13" x2="8" y2="13"/><line x1="16" y1="17" x2="8" y2="17"/>' },
  send: { fill: false, sw: '2.2', body: '<line x1="12" y1="19" x2="12" y2="5"/><polyline points="6 11 12 5 18 11"/>' },
  back: { fill: false, sw: '2.2', body: '<polyline points="15 18 9 12 15 6"/>' },
  'chevron-right': { fill: false, sw: '2', body: '<polyline points="9 18 15 12 9 6"/>' },
  search: { fill: false, body: '<circle cx="11" cy="11" r="7.5"/><line x1="20.5" y1="20.5" x2="16.4" y2="16.4"/>' },
  bell: { fill: false, body: '<path d="M18 8A6 6 0 0 0 6 8c0 7-3 9-3 9h18s-3-2-3-9"/><path d="M13.73 21a2 2 0 0 1-3.46 0"/>' },
  'bell-off': { fill: false, body: '<path d="M13.73 21a2 2 0 0 1-3.46 0"/><path d="M18.63 13A17.89 17.89 0 0 1 18 8"/><path d="M6.26 6.26A5.86 5.86 0 0 0 6 8c0 7-3 9-3 9h14"/><path d="M18 8a6 6 0 0 0-9.33-5"/><line x1="2" y1="2" x2="22" y2="22"/>' },
  pin: { fill: false, body: '<path d="M12 17v5"/><path d="M9 10.76a2 2 0 0 1-1.11 1.79l-1.78.9A2 2 0 0 0 5 15.24V16h14v-.76a2 2 0 0 0-1.11-1.79l-1.78-.9A2 2 0 0 1 15 10.76V7a1 1 0 0 1 1-1 2 2 0 0 0 0-4H8a2 2 0 0 0 0 4 1 1 0 0 1 1 1z"/>' },
  trash: { fill: false, body: '<polyline points="3 6 5 6 21 6"/><path d="M19 6l-1 14a2 2 0 0 1-2 2H8a2 2 0 0 1-2-2L5 6"/><path d="M10 11v6"/><path d="M14 11v6"/><path d="M9 6V4a1 1 0 0 1 1-1h4a1 1 0 0 1 1 1v2"/>' },
  reply: { fill: false, body: '<polyline points="9 14 4 9 9 4"/><path d="M20 20v-7a4 4 0 0 0-4-4H4"/>' },
  copy: { fill: false, body: '<rect x="9" y="9" width="13" height="13" rx="2.5"/><path d="M5 15H4a2 2 0 0 1-2-2V4a2 2 0 0 1 2-2h9a2 2 0 0 1 2 2v1"/>' },
  download: { fill: false, body: '<path d="M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4"/><polyline points="7 10 12 15 17 10"/><line x1="12" y1="15" x2="12" y2="3"/>' },
  share: { fill: false, body: '<path d="M4 12v8a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2v-8"/><polyline points="16 6 12 2 8 6"/><line x1="12" y1="2" x2="12" y2="15"/>' },
  close: { fill: false, sw: '2', body: '<line x1="18" y1="6" x2="6" y2="18"/><line x1="6" y1="6" x2="18" y2="18"/>' },
  check: { fill: false, sw: '2.2', body: '<polyline points="20 6 9 17 4 12"/>' },
  clock: { fill: false, body: '<circle cx="12" cy="12" r="9"/><polyline points="12 7 12 12 15 14"/>' },
  alert: { fill: false, body: '<circle cx="12" cy="12" r="10"/><line x1="12" y1="8" x2="12" y2="12"/><line x1="12" y1="16" x2="12.01" y2="16"/>' },
  lock: { fill: false, body: '<rect x="4" y="11" width="16" height="10" rx="2.5"/><path d="M8 11V7a4 4 0 0 1 8 0v4"/>' },
  'user-add': { fill: false, body: '<path d="M16 21v-2a4 4 0 0 0-4-4H5a4 4 0 0 0-4 4v2"/><circle cx="8.5" cy="7" r="4"/><line x1="20" y1="8" x2="20" y2="14"/><line x1="17" y1="11" x2="23" y2="11"/>' },
  more: { fill: true, body: '<circle cx="5" cy="12" r="1.8"/><circle cx="12" cy="12" r="1.8"/><circle cx="19" cy="12" r="1.8"/>' },
  play: { fill: true, body: '<polygon points="7 4 20 12 7 20 7 4"/>' },
  mic: { fill: false, body: '<rect x="9" y="2" width="6" height="12" rx="3"/><path d="M5 10a7 7 0 0 0 14 0"/><line x1="12" y1="17" x2="12" y2="22"/><line x1="8" y1="22" x2="16" y2="22"/>' },
  smile: { fill: false, body: '<circle cx="12" cy="12" r="10"/><path d="M8 14s1.5 2 4 2 4-2 4-2"/><line x1="9" y1="9" x2="9.01" y2="9"/><line x1="15" y1="9" x2="15.01" y2="9"/>' },
  edit: { fill: false, body: '<path d="M11 4H4a2 2 0 0 0-2 2v14a2 2 0 0 0 2 2h14a2 2 0 0 0 2-2v-7"/><path d="M18.5 2.5a2.12 2.12 0 0 1 3 3L12 15l-4 1 1-4 9.5-9.5z"/>' },
  star: { fill: false, body: '<polygon points="12 2 15.09 8.26 22 9.27 17 14.14 18.18 21.02 12 17.77 5.82 21.02 7 14.14 2 9.27 8.91 8.26 12 2"/>' },
  'star-fill': { fill: true, body: '<polygon points="12 2 15.09 8.26 22 9.27 17 14.14 18.18 21.02 12 17.77 5.82 21.02 7 14.14 2 9.27 8.91 8.26 12 2"/>' },
  info: { fill: false, body: '<circle cx="12" cy="12" r="10"/><line x1="12" y1="16" x2="12" y2="12"/><line x1="12" y1="8" x2="12.01" y2="8"/>' },
  'arrow-down': { fill: false, sw: '2', body: '<line x1="12" y1="5" x2="12" y2="19"/><polyline points="19 12 12 19 5 12"/>' },
  logout: { fill: false, body: '<path d="M9 21H5a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h4"/><polyline points="16 17 21 12 16 7"/><line x1="21" y1="12" x2="9" y2="12"/>' },
  'wifi-off': { fill: false, body: '<line x1="2" y1="2" x2="22" y2="22"/><path d="M8.5 16.5a5 5 0 0 1 7 0"/><path d="M5 12.55a10.94 10.94 0 0 1 5.17-2.39"/><path d="M14.2 10.22A10.94 10.94 0 0 1 19 12.55"/><circle cx="12" cy="20" r="1" fill="currentColor"/>' },
  'map-pin': { fill: false, body: '<path d="M21 10c0 7-9 13-9 13s-9-6-9-13a9 9 0 0 1 18 0z"/><circle cx="12" cy="10" r="3"/>' },
  compass: { fill: false, body: '<circle cx="12" cy="12" r="10"/><polygon points="16.24 7.76 14.12 14.12 7.76 16.24 9.88 9.88 16.24 7.76"/>' },
  radar: { fill: false, body: '<circle cx="12" cy="12" r="9"/><circle cx="12" cy="12" r="5"/><circle cx="12" cy="12" r="1.5" fill="currentColor"/><line x1="12" y1="12" x2="18.3" y2="5.7"/>' },
  code: { fill: false, body: '<polyline points="16 18 22 12 16 6"/><polyline points="8 6 2 12 8 18"/>' },
  rotate: { fill: false, body: '<polyline points="23 4 23 10 17 10"/><path d="M20.49 15a9 9 0 1 1-2.12-9.36L23 10"/>' },
  'arrow-up': { fill: false, sw: '2.4', body: '<line x1="12" y1="19" x2="12" y2="5"/><polyline points="5 12 12 5 19 12"/>' },
};

const ICON_TEMPLATE_CACHE = new Map();

/** 인라인 SVG 아이콘 생성 (템플릿 캐시 + cloneNode로 프레임 드롭 제로) */
export function icon(name, cls = 'icon') {
  const key = ICON_DEFS[name] ? name : 'info';
  let tpl = ICON_TEMPLATE_CACHE.get(key);
  if (!tpl) {
    const def = ICON_DEFS[key];
    const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
    svg.setAttribute('viewBox', '0 0 24 24');
    svg.setAttribute('aria-hidden', 'true');
    if (def.fill) {
      svg.setAttribute('fill', 'currentColor');
    } else {
      svg.setAttribute('fill', 'none');
      svg.setAttribute('stroke', 'currentColor');
      svg.setAttribute('stroke-width', def.sw || '1.8');
      svg.setAttribute('stroke-linecap', 'round');
      svg.setAttribute('stroke-linejoin', 'round');
    }
    const parsed = new DOMParser().parseFromString(
      `<svg xmlns="http://www.w3.org/2000/svg">${def.body}</svg>`,
      'image/svg+xml'
    );
    for (const child of Array.from(parsed.documentElement.childNodes)) {
      svg.appendChild(document.importNode(child, true));
    }
    ICON_TEMPLATE_CACHE.set(key, svg);
    tpl = svg;
  }
  const cloned = tpl.cloneNode(true);
  cloned.setAttribute('class', cls);
  return cloned;
}

/** userId 기반 고정 파스텔 그라데이션 계산 */
function hashColorPair(seed = '') {
  let h = 0;
  for (let i = 0; i < seed.length; i++) h = (h * 31 + seed.charCodeAt(i)) >>> 0;
  return AVATAR_GRADIENTS[h % AVATAR_GRADIENTS.length];
}

function resolveAvatarSrc(raw = '') {
  const s = String(raw || '').trim();
  if (!s) return '';
  if (s.startsWith('/api/files/') || s.startsWith('data:') || s.startsWith('blob:') || s.startsWith('https://') || s.startsWith('http://') || s.startsWith('./') || s.startsWith('/')) {
    return s;
  }
  return `https://drive.google.com/thumbnail?id=${encodeURIComponent(s)}&sz=w256`;
}

/** 기본 프로필 아바타 생성 (이름 첫 글자 + 파스텔 그라데이션 + 선택적 온라인 상태 점) */
export function avatarEl({ id = '', name = '?', avatarUrl = '', size = 'md', presence = null }) {
  const [c1, c2] = hashColorPair(id || name);
  const circle = el('div', {
    className: `avatar avatar-${size}`,
    style: { background: `linear-gradient(135deg, ${c1}, ${c2})` },
  });
  const src = resolveAvatarSrc(avatarUrl);
  const initial = (name || '?').trim().charAt(0).toUpperCase() || '?';
  if (src) {
    const img = el('img', { src, alt: name, loading: 'lazy' });
    img.referrerPolicy = 'no-referrer';
    img.addEventListener('error', () => {
      img.remove();
      circle.textContent = initial;
    });
    circle.appendChild(img);
  } else {
    circle.textContent = initial;
  }
  if (!presence) return circle;
  return el(
    'div',
    { className: 'avatar-wrap' },
    circle,
    el('span', { className: `presence-dot ${presence}`, 'aria-hidden': 'true' })
  );
}

/** 하단 토스트 메시지 */
let toastTimer = null;
export function showToast(message, duration = 2200) {
  const t = document.getElementById('toast');
  if (!t) return;
  t.textContent = message;
  t.classList.add('show');
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => t.classList.remove('show'), duration);
}

/** 상단 인앱 알림 배너 */
export function showInAppBanner({ title, body, avatar, onClick }) {
  const root = document.getElementById('overlay-root');
  if (!root) return;
  const banner = el(
    'button',
    {
      className: 'inapp-banner',
      type: 'button',
      onClick: () => {
        banner.classList.remove('show');
        setTimeout(() => banner.remove(), 350);
        if (onClick) onClick();
      },
    },
    avatar || avatarEl({ id: title, name: title, size: 'sm' }),
    el(
      'div',
      { style: { flex: '1', minWidth: '0', textAlign: 'left' } },
      el('div', { style: { fontWeight: '700', fontSize: '14px' }, text: title }),
      el('div', {
        style: {
          fontSize: '13px',
          color: 'var(--text-secondary)',
          whiteSpace: 'nowrap',
          overflow: 'hidden',
          textOverflow: 'ellipsis',
        },
        text: body,
      })
    )
  );
  root.appendChild(banner);
  requestAnimationFrame(() => requestAnimationFrame(() => banner.classList.add('show')));
  setTimeout(() => {
    banner.classList.remove('show');
    setTimeout(() => banner.remove(), 360);
  }, 3800);
}

/** 바텀 시트 열기 (뒤 화면 살짝 축소되는 iOS 효과 포함) */
export function openSheet({ title = '', content, onClose, wide = false }) {
  const root = document.getElementById('overlay-root');
  const app = document.getElementById('app');
  if (!root) return () => {};

  const close = () => {
    backdrop.classList.remove('open');
    app?.classList.remove('sheet-behind');
    setTimeout(() => {
      backdrop.remove();
      if (onClose) onClose();
    }, 260);
  };

  const panel = el(
    'div',
    {
      className: `sheet-panel ${wide ? 'sheet-wide' : ''}`,
      onClick: (e) => e.stopPropagation(),
    },
    el('div', { className: 'sheet-handle' }),
    title
      ? el(
          'div',
          { className: 'sheet-header' },
          el('div', { className: 'sheet-title', text: title }),
          el(
            'button',
            { className: 'icon-btn', type: 'button', 'aria-label': '닫기', onClick: close },
            icon('close')
          )
        )
      : null,
    el('div', { className: 'sheet-body' }, content)
  );

  const backdrop = el('div', { className: 'sheet-backdrop', onClick: close }, panel);
  root.appendChild(backdrop);
  requestAnimationFrame(() => {
    requestAnimationFrame(() => {
      backdrop.classList.add('open');
      app?.classList.add('sheet-behind');
    });
  });
  return close;
}

/** 전체 화면 이미지 뷰어 (핀치/더블탭 줌 + 부드러운 페이드/줌 전환) */
export function openLightbox({ src, caption = '' }) {
  const root = document.getElementById('overlay-root');
  if (!root) return;
  let zoomed = false;
  let closed = false;
  const img = el('img', {
    src,
    alt: caption || '이미지',
    onClick: (e) => {
      e.stopPropagation();
      zoomed = !zoomed;
      img.style.transform = zoomed ? 'scale(2)' : 'scale(1)';
    },
  });
  const close = () => {
    if (closed) return;
    closed = true;
    box.classList.remove('open');
    setTimeout(() => box.remove(), 220);
  };
  const box = el(
    'div',
    { className: 'lightbox', onClick: close },
    el(
      'div',
      { className: 'lightbox-top', onClick: (e) => e.stopPropagation() },
      el('button', { className: 'icon-btn', style: { color: '#fff' }, onClick: close }, icon('close')),
      el('div', { style: { fontSize: '14px', opacity: '0.85' }, text: caption }),
      el(
        'a',
        {
          className: 'icon-btn',
          style: { color: '#fff' },
          href: src,
          target: '_blank',
          rel: 'noopener noreferrer',
          'aria-label': '새 탭에서 열기',
        },
        icon('download')
      )
    ),
    el('div', { className: 'lightbox-stage' }, img)
  );
  root.appendChild(box);
  requestAnimationFrame(() => requestAnimationFrame(() => box.classList.add('open')));
}

/** Web Audio API로 알림음 생성 (chime | pop | bell | crystal | mute) + 첫 터치 시 오디오 컨텍스트 즉시 예열 */
let audioCtx = null;
let audioWarmupAttached = false;

function ensureAudioWarmup() {
  if (audioWarmupAttached || typeof window === 'undefined') return;
  audioWarmupAttached = true;
  const unlock = () => {
    try {
      const AudioCtx = window.AudioContext || window.webkitAudioContext;
      if (!AudioCtx) return;
      if (!audioCtx) audioCtx = new AudioCtx();
      if (audioCtx.state === 'suspended') audioCtx.resume().catch(() => {});
    } catch {}
  };
  window.addEventListener('pointerdown', unlock, { passive: true, once: true });
  window.addEventListener('keydown', unlock, { passive: true, once: true });
}
ensureAudioWarmup();

export function playChime(style = 'chime') {
  if (style === 'mute') return;
  try {
    const AudioCtx = window.AudioContext || window.webkitAudioContext;
    if (!AudioCtx) return;
    if (!audioCtx) audioCtx = new AudioCtx();
    if (audioCtx.state === 'suspended') audioCtx.resume();
    const now = audioCtx.currentTime;
    const osc = audioCtx.createOscillator();
    const gain = audioCtx.createGain();
    if (style === 'pop') {
      osc.type = 'triangle';
      osc.frequency.setValueAtTime(520, now);
      osc.frequency.exponentialRampToValueAtTime(780, now + 0.06);
      gain.gain.setValueAtTime(0.001, now);
      gain.gain.exponentialRampToValueAtTime(0.16, now + 0.01);
      gain.gain.exponentialRampToValueAtTime(0.0001, now + 0.14);
      osc.connect(gain);
      gain.connect(audioCtx.destination);
      osc.start(now);
      osc.stop(now + 0.16);
    } else if (style === 'crystal' || style === 'bell') {
      osc.type = 'sine';
      osc.frequency.setValueAtTime(1046.5, now);
      osc.frequency.setValueAtTime(1567.98, now + 0.07);
      gain.gain.setValueAtTime(0.001, now);
      gain.gain.exponentialRampToValueAtTime(0.13, now + 0.012);
      gain.gain.exponentialRampToValueAtTime(0.0001, now + 0.34);
      osc.connect(gain);
      gain.connect(audioCtx.destination);
      osc.start(now);
      osc.stop(now + 0.36);
    } else {
      osc.type = 'sine';
      osc.frequency.setValueAtTime(880, now);
      osc.frequency.exponentialRampToValueAtTime(1318.5, now + 0.08);
      gain.gain.setValueAtTime(0.001, now);
      gain.gain.exponentialRampToValueAtTime(0.14, now + 0.012);
      gain.gain.exponentialRampToValueAtTime(0.0001, now + 0.28);
      osc.connect(gain);
      gain.connect(audioCtx.destination);
      osc.start(now);
      osc.stop(now + 0.3);
    }
  } catch {
    // 자동 재생 정책 등으로 실패 시 조용히 무시
  }
}

/** 모바일 진동 피드백 */
export function vibrateDevice(pattern = [120, 60, 120]) {
  try {
    if (navigator.vibrate) navigator.vibrate(pattern);
  } catch {}
}

/** 현재 시각이 방해금지(조용한 시간) 범위인지 판별 */
export function isQuietHoursNow(prefs) {
  if (!prefs?.quietHoursEnabled) return false;
  const parseMin = (hhmm) => {
    const [h, m] = String(hhmm || '00:00').split(':').map(Number);
    return (Number.isFinite(h) ? h : 0) * 60 + (Number.isFinite(m) ? m : 0);
  };
  const now = new Date();
  const cur = now.getHours() * 60 + now.getMinutes();
  const start = parseMin(prefs.quietHoursStart || '23:00');
  const end = parseMin(prefs.quietHoursEnd || '07:00');
  if (start === end) return false;
  if (start < end) return cur >= start && cur < end;
  return cur >= start || cur < end;
}

/** 시간 포맷 (12시간제 / 24시간제) */
export function formatTime(isoOrMs, timeFormat = '12h') {
  const d = new Date(isoOrMs);
  if (Number.isNaN(d.getTime())) return '';
  const h = d.getHours();
  const m = String(d.getMinutes()).padStart(2, '0');
  if (timeFormat === '24h') {
    return `${String(h).padStart(2, '0')}:${m}`;
  }
  const ampm = h < 12 ? '오전' : '오후';
  const hh = h % 12 === 0 ? 12 : h % 12;
  return `${ampm} ${hh}:${m}`;
}

/** 파일 크기 포맷 */
export function formatBytes(bytes = 0) {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  if (bytes < 1024 * 1024 * 1024) return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
  return `${(bytes / (1024 * 1024 * 1024)).toFixed(2)} GB`;
}

/** 파일 확장자로 아이콘 종류 판별 */
export function filetypeIconPath(fileName = '', mime = '') {
  const ext = (fileName.split('.').pop() || '').toLowerCase();
  if (ext === 'pdf' || mime.includes('pdf')) return 'assets/filetypes/pdf.svg';
  if (['doc', 'docx', 'hwp', 'txt', 'md'].includes(ext)) return 'assets/filetypes/doc.svg';
  if (['xls', 'xlsx', 'csv'].includes(ext)) return 'assets/filetypes/sheet.svg';
  if (['ppt', 'pptx', 'key'].includes(ext)) return 'assets/filetypes/slide.svg';
  if (['zip', 'rar', '7z', 'tar', 'gz'].includes(ext)) return 'assets/filetypes/zip.svg';
  if (mime.startsWith('audio/') || ['mp3', 'wav', 'm4a', 'aac'].includes(ext)) return 'assets/filetypes/audio.svg';
  if (mime.startsWith('video/') || ['mp4', 'mov', 'mkv', 'webm'].includes(ext)) return 'assets/filetypes/video.svg';
  if (['js', 'ts', 'py', 'html', 'css', 'json'].includes(ext)) return 'assets/filetypes/code.svg';
  return 'assets/filetypes/other.svg';
}

/** 텍스트 내 http/https 링크를 안전하게 렌더링 (textContent 기반) */
export function renderTextWithLinks(container, text) {
  const urlRe = /(https?:\/\/[^\s]+)/g;
  let last = 0;
  let match;
  while ((match = urlRe.exec(text)) !== null) {
    if (match.index > last) {
      container.appendChild(document.createTextNode(text.slice(last, match.index)));
    }
    const url = match[1];
    const a = el('a', {
      href: url,
      target: '_blank',
      rel: 'noopener noreferrer',
      text: url,
      style: { textDecoration: 'underline', color: 'inherit' },
    });
    container.appendChild(a);
    last = match.index + url.length;
  }
  if (last < text.length) {
    container.appendChild(document.createTextNode(text.slice(last)));
  }
}

/** 이모지만 1~3개인지 판별 */
export function isEmojiOnly(text = '') {
  const trimmed = text.trim();
  if (!trimmed || trimmed.length > 14) return false;
  const stripped = trimmed.replace(/\p{Extended_Pictographic}|\uFE0F|\u200D|\s/gu, '');
  if (stripped.length > 0) return false;
  const segs = Array.from(trimmed.match(/\p{Extended_Pictographic}/gu) || []);
  return segs.length >= 1 && segs.length <= 3;
}

/** 한글 초성 추출 */
export function getInitialConsonant(str = '') {
  const ch = str.trim().charAt(0);
  if (!ch) return '#';
  const code = ch.charCodeAt(0);
  if (code >= 0xac00 && code <= 0xd7a3) {
    const CHO = ['ㄱ','ㄲ','ㄴ','ㄷ','ㄸ','ㄹ','ㅁ','ㅂ','ㅃ','ㅅ','ㅆ','ㅇ','ㅈ','ㅉ','ㅊ','ㅋ','ㅌ','ㅍ','ㅎ'];
    return CHO[Math.floor((code - 0xac00) / 588)];
  }
  if (/[A-Za-z]/.test(ch)) return ch.toUpperCase();
  return '#';
}
