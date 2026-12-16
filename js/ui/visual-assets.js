/**
 * Echo 비주얼 에셋 레지스트리 (순수 브라우저 호환 상대 경로)
 * - 앱 아이콘은 PWA 홈 화면·파비콘·인앱 로고 모두 동일한 최신 미니멀 아이콘으로 통일합니다.
 */
import { el } from './dom.js';

export const VISUAL_ASSETS = {
  brandEmblem: './assets/app-icon/icon-192.png?v=3',
  emptyChats: './src/assets/images/echo_empty_chats_1797391255399.jpg',
  emptyFriends: './src/assets/images/echo_empty_friends_1797391255213.jpg',
};

export function createEditorialArtwork({ src, alt, width = '200px', className = '' }) {
  const frame = el('div', {
    className: `editorial-art-frame ${className}`.trim(),
    style: { width, maxWidth: '100%' },
  });
  const img = el('img', {
    src,
    alt,
    loading: 'lazy',
    decoding: 'async',
  });
  img.referrerPolicy = 'no-referrer';
  img.addEventListener('error', () => {
    frame.style.display = 'none';
  });
  frame.appendChild(img);
  return frame;
}
