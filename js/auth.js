/**
 * Echo 로그인 화면 — Google 계정 즉시 로그인 + 에디토리얼 비주얼 쇼케이스
 * - Firebase Auth Google Sign-In(signInWithPopup)으로 비밀번호 입력 없이 1탭 즉시 로그인
 * - 데스크톱 2단 에디토리얼 분할 + 모바일 몰입형 카드 레이아웃
 * - PWA 원클릭 설치 배너 포함
 */
import { signInWithGoogle, logOutFirebase } from '../src/lib/firebase.ts';
import { callApi } from './api.js';
import { el, icon, showToast } from './ui/dom.js';
import { VISUAL_ASSETS } from './ui/visual-assets.js';
import {
  canInstallPwa,
  promptPwaInstall,
  onPwaInstallStateChange,
  isIosSafariNotInstalled,
} from './push.js';

function createGoogleMark() {
  const svgNS = 'http://www.w3.org/2000/svg';
  const svg = document.createElementNS(svgNS, 'svg');
  svg.setAttribute('viewBox', '0 0 24 24');
  svg.setAttribute('width', '18');
  svg.setAttribute('height', '18');
  svg.setAttribute('aria-hidden', 'true');
  const paths = [
    {
      d: 'M22.56 12.25c0-.78-.07-1.53-.2-2.25H12v4.26h5.92c-.26 1.37-1.04 2.53-2.21 3.31v2.77h3.57c2.08-1.92 3.28-4.74 3.28-8.09z',
      fill: '#4285F4',
    },
    {
      d: 'M12 23c2.97 0 5.46-.98 7.28-2.66l-3.57-2.77c-.98.66-2.23 1.06-3.71 1.06-2.86 0-5.29-1.93-6.16-4.53H2.18v2.84C3.99 20.53 7.7 23 12 23z',
      fill: '#34A853',
    },
    {
      d: 'M5.84 14.09c-.22-.66-.35-1.36-.35-2.09s.13-1.43.35-2.09V7.07H2.18C1.43 8.55 1 10.22 1 12s.43 3.45 1.18 4.93l2.85-2.22.81-.62z',
      fill: '#FBBC05',
    },
    {
      d: 'M12 5.38c1.62 0 3.06.56 4.21 1.64l3.15-3.15C17.45 2.09 14.97 1 12 1 7.7 1 3.99 3.47 2.18 7.07l3.66 2.84c.87-2.6 3.3-4.53 6.16-4.53z',
      fill: '#EA4335',
    },
  ];
  for (const p of paths) {
    const path = document.createElementNS(svgNS, 'path');
    path.setAttribute('d', p.d);
    path.setAttribute('fill', p.fill);
    svg.appendChild(path);
  }
  return svg;
}

export function renderAuthScreen({ onLoginSuccess }) {
  let busy = false;
  const root = el('div', { className: 'auth-screen scroll-y' });

  const installSlot = el('div', { className: 'auth-install-slot' });

  const renderInstallSlot = () => {
    installSlot.innerHTML = '';
    if (canInstallPwa()) {
      installSlot.appendChild(
        el(
          'div',
          { className: 'pwa-install-banner' },
          el(
            'div',
            { style: { flex: '1', minWidth: '0' } },
            el('div', { style: { fontWeight: '700', fontSize: '13px' }, text: 'Echo 앱으로 설치' }),
            el('div', {
              style: { fontSize: '12px', color: 'var(--text-secondary)', marginTop: '2px' },
              text: '홈 화면에서 바로 실행하고 알림을 받아보세요',
            })
          ),
          el(
            'button',
            {
              type: 'button',
              className: 'btn btn-secondary',
              style: { minHeight: '34px', padding: '0 12px', fontSize: '12.5px', flexShrink: '0' },
              onClick: async () => {
                const ok = await promptPwaInstall();
                if (!ok) showToast('설치가 취소되었습니다.');
              },
            },
            icon('download', 'icon icon-sm'),
            '설치'
          )
        )
      );
    } else if (isIosSafariNotInstalled()) {
      installSlot.appendChild(
        el(
          'div',
          { className: 'pwa-install-banner' },
          el('span', {
            style: { fontSize: '12px', color: 'var(--text-secondary)' },
            text: 'iPhone/iPad: Safari 공유 버튼 → "홈 화면에 추가"로 앱처럼 사용할 수 있어요.',
          })
        )
      );
    }
  };

  const unsubInstall = onPwaInstallStateChange(() => {
    if (!root.isConnected) {
      unsubInstall();
      return;
    }
    renderInstallSlot();
  });

  const errorEl = el('div', { className: 'auth-error', role: 'alert' });
  const googleBtnLabel = el('span', { text: 'Google 계정으로 계속하기' });
  const googleBtn = el(
    'button',
    {
      type: 'button',
      className: 'btn-google-auth',
      onClick: async () => {
        if (busy) return;
        busy = true;
        errorEl.textContent = '';
        googleBtn.disabled = true;
        googleBtn.classList.add('is-loading');
        googleBtnLabel.textContent = '계정 확인 중…';

        try {
          await signInWithGoogle();
          const res = await callApi('me', {}, { retries: 1 });
          if (!res.ok || !res.data?.user) {
            if (res.error?.code === 'ACCOUNT_DELETED') {
              await logOutFirebase().catch(() => {});
            }
            throw new Error(res.error?.message || '계정 정보를 불러오지 못했습니다.');
          }
          unsubInstall();
          showToast(`${res.data.user.displayName}님, 환영해요!`);
          onLoginSuccess(res.data.user);
        } catch (err) {
          const code = err?.code || '';
          if (code === 'auth/popup-closed-by-user' || code === 'auth/cancelled-popup-request') {
            errorEl.textContent = '로그인 창이 닫혔습니다. 다시 시도해 주세요.';
          } else if (code === 'auth/popup-blocked') {
            errorEl.textContent = '브라우저에서 팝업이 차단되었습니다. 팝업 허용 후 다시 눌러 주세요.';
          } else {
            errorEl.textContent = err?.message || '로그인 중 문제가 발생했습니다.';
          }
        } finally {
          busy = false;
          googleBtn.disabled = false;
          googleBtn.classList.remove('is-loading');
          googleBtnLabel.textContent = 'Google 계정으로 계속하기';
        }
      },
    },
    createGoogleMark(),
    googleBtnLabel
  );

  renderInstallSlot();

  // 고해상도 에디토리얼 히어로 비주얼 패널 (데스크톱 좌측 / 모바일 배경)
  const heroImg = el('img', {
    src: VISUAL_ASSETS.authHero,
    alt: 'Echo 미니멀 건축 유리 갤러리 배경',
    className: 'auth-hero-img',
    decoding: 'async',
  });
  heroImg.referrerPolicy = 'no-referrer';
  heroImg.addEventListener('load', () => heroImg.classList.add('loaded'));
  if (heroImg.complete && heroImg.naturalWidth > 0) heroImg.classList.add('loaded');

  const emblemImg = el('img', {
    src: VISUAL_ASSETS.brandEmblem,
    alt: 'Echo 브랜드 엠블럼',
    className: 'auth-logo',
    decoding: 'async',
  });
  emblemImg.referrerPolicy = 'no-referrer';

  const layout = el(
    'div',
    { className: 'auth-split-shell' },
    el(
      'div',
      { className: 'auth-visual-pane' },
      heroImg,
      el('div', { className: 'auth-visual-scrim' }),
      el(
        'div',
        { className: 'auth-visual-copy' },
        el('div', { className: 'auth-visual-kicker', text: 'Echo Messenger' }),
        el('h2', { text: '생각이 닿는 속도 그대로, 고요하고 또렷한 대화.' }),
        el('p', {
          text: '1:1 다이렉트 메시지부터 팀 그룹 채널까지. 불필요한 기다림 없이 모든 기기에서 즉각 이어집니다.',
        }),
        el(
          'div',
          { className: 'auth-visual-meta' },
          el('span', { text: '실시간 동기화' }),
          el('span', { 'aria-hidden': 'true', text: '·' }),
          el('span', { text: '디스코드 & 애플 테마' }),
          el('span', { 'aria-hidden': 'true', text: '·' }),
          el('span', { text: '모바일 앱 지원' })
        )
      )
    ),
    el(
      'div',
      { className: 'auth-form-pane' },
      el(
        'div',
        { className: 'auth-card' },
        el('div', { className: 'auth-logo-wrap' }, emblemImg),
        el(
          'div',
          { className: 'auth-heading' },
          el('h1', { text: 'Echo 시작하기' }),
          el('p', {
            text: 'Google 계정으로 한 번만 로그인하면 모든 대화와 친구 목록이 바로 열립니다.',
          })
        ),
        googleBtn,
        errorEl,
        installSlot,
        el('div', {
          className: 'auth-footnote',
          text: '로그인 시 모든 기기에서 대화가 안전하게 동기화됩니다.',
        })
      )
    )
  );

  root.appendChild(layout);
  return root;
}
