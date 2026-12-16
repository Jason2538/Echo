/**
 * Echo 고해상도 생성 이미지 에셋 & 폴백 렌더러
 * - 클라이언트 번들 전용 (server.ts에서 import 금지)
 * - 이미지 로드 실패 시에도 깨진 프레임 없이 정갈한 CSS/SVG 폴백 유지
 */
import authHeroUrl from '../../src/assets/images/echo_auth_hero_1797391252981.jpg';
import brandEmblemUrl from '../../src/assets/images/echo_brand_emblem_1797391253578.jpg';
import emptyChatsUrl from '../../src/assets/images/echo_empty_chats_1797391255399.jpg';
import emptyFriendsUrl from '../../src/assets/images/echo_empty_friends_1797391255213.jpg';
import { el } from './dom.js';

export const VISUAL_ASSETS = {
  authHero: authHeroUrl,
  brandEmblem: brandEmblemUrl,
  emptyChats: emptyChatsUrl,
  emptyFriends: emptyFriendsUrl,
};

/**
 * 깨지지 않는 에디토리얼 아트워크 컨테이너 생성
 * - 부드러운 opacity/scale 페이드인
 * - 로드 실패 시 자동으로 절제된 기하학 폴백 표시
 */
export function createEditorialArtwork({ src, alt, className = 'editorial-art-frame', width = '220px' }) {
  const wrap = el('div', {
    className,
    style: width ? { width } : undefined,
  });

  const img = el('img', {
    src,
    alt,
    className: 'editorial-art-img',
    loading: 'eager',
    decoding: 'async',
  });
  img.referrerPolicy = 'no-referrer';

  img.addEventListener('load', () => {
    img.classList.add('loaded');
    wrap.classList.add('is-loaded');
  });

  img.addEventListener('error', () => {
    img.remove();
    wrap.classList.add('is-fallback');
    wrap.appendChild(
      el(
        'div',
        { className: 'editorial-art-fallback', 'aria-label': alt },
        el('span', { className: 'editorial-art-fallback-ring' }),
        el('span', { className: 'editorial-art-fallback-label', text: 'Echo' })
      )
    );
  });

  if (img.complete && img.naturalWidth > 0) {
    img.classList.add('loaded');
    wrap.classList.add('is-loaded');
  }

  wrap.appendChild(img);
  return wrap;
}
