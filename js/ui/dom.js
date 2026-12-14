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

/** SVG 스프라이트 아이콘 생성 */
export function icon(name, cls = 'icon') {
  const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
  svg.setAttribute('class', cls);
  svg.setAttribute('aria-hidden', 'true');
  const use = document.createElementNS('http://www.w3.org/2000/svg', 'use');
  use.setAttribute('href', `assets/icons/sprite.svg#icon-${name}`);
  svg.appendChild(use);
  return svg;
}

/** userId 기반 고정 파스텔 그라데이션 계산 */
function hashColorPair(seed = '') {
  let h = 0;
  for (let i = 0; i < seed.length; i++) h = (h * 31 + seed.charCodeAt(i)) >>> 0;
  return AVATAR_GRADIENTS[h % AVATAR_GRADIENTS.length];
}

/** 기본 프로필 아바타 생성 (이름 첫 글자 + 파스텔 그라데이션 + 선택적 온라인 상태 점) */
export function avatarEl({ id = '', name = '?', avatarUrl = '', size = 'md', presence = null }) {
  const [c1, c2] = hashColorPair(id || name);
  const circle = el('div', {
    className: `avatar avatar-${size}`,
    style: { background: `linear-gradient(135deg, ${c1}, ${c2})` },
  });
  if (avatarUrl) {
    circle.appendChild(el('img', { src: avatarUrl, alt: name, loading: 'lazy' }));
  } else {
    const ch = (name || '?').trim().charAt(0).toUpperCase();
    circle.textContent = ch || '?';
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
  requestAnimationFrame(() => banner.classList.add('show'));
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
    backdrop.classList.add('open');
    app?.classList.add('sheet-behind');
  });
  return close;
}

/** 전체 화면 이미지 뷰어 (핀치/더블탭 줌 + 닫기) */
export function openLightbox({ src, caption = '' }) {
  const root = document.getElementById('overlay-root');
  if (!root) return;
  let zoomed = false;
  const img = el('img', {
    src,
    alt: caption || '이미지',
    onClick: () => {
      zoomed = !zoomed;
      img.style.transform = zoomed ? 'scale(2)' : 'scale(1)';
    },
  });
  const close = () => box.remove();
  const box = el(
    'div',
    { className: 'lightbox' },
    el(
      'div',
      { className: 'lightbox-top' },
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
}

/** Web Audio API로 알림음 생성 (chime | pop | crystal | mute) */
let audioCtx = null;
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
      osc.frequency.exponentialRampToValueAtTime(780, now + 0.07);
      gain.gain.setValueAtTime(0.001, now);
      gain.gain.exponentialRampToValueAtTime(0.16, now + 0.012);
      gain.gain.exponentialRampToValueAtTime(0.0001, now + 0.16);
      osc.connect(gain);
      gain.connect(audioCtx.destination);
      osc.start(now);
      osc.stop(now + 0.18);
    } else if (style === 'crystal') {
      osc.type = 'sine';
      osc.frequency.setValueAtTime(1046.5, now);
      osc.frequency.setValueAtTime(1567.98, now + 0.08);
      gain.gain.setValueAtTime(0.001, now);
      gain.gain.exponentialRampToValueAtTime(0.12, now + 0.015);
      gain.gain.exponentialRampToValueAtTime(0.0001, now + 0.38);
      osc.connect(gain);
      gain.connect(audioCtx.destination);
      osc.start(now);
      osc.stop(now + 0.4);
    } else {
      osc.type = 'sine';
      osc.frequency.setValueAtTime(880, now);
      osc.frequency.exponentialRampToValueAtTime(1318.5, now + 0.09);
      gain.gain.setValueAtTime(0.001, now);
      gain.gain.exponentialRampToValueAtTime(0.14, now + 0.015);
      gain.gain.exponentialRampToValueAtTime(0.0001, now + 0.32);
      osc.connect(gain);
      gain.connect(audioCtx.destination);
      osc.start(now);
      osc.stop(now + 0.34);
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
