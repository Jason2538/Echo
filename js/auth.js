/**
 * Echo 미니멀 로그인 화면 — Preview(Cloud SQL) & GitHub Pages(정적 호스팅) 통합 디자인
 * - 두 환경 모두에서 동일한 깔끔한 라이트 미니멀 카드와 "Google 계정으로 계속하기" 지원
 * - GitHub Pages 모드에서는 Google 계정 1탭 로그인 + 아이디/비밀번호 로그인 모두 제공
 * - 안드로이드/모바일 PWA 설치 안내 버튼 내장
 */
import { callApi, pingServer, setToken, getBackendModeSync } from './api.js';
import { ensureFirebaseAuth, signInWithGoogle, logOutFirebase } from './firebase-client.js';
import { el, icon, showToast } from './ui/dom.js';
import { VISUAL_ASSETS } from './ui/visual-assets.js';
import {
  canInstallPwa,
  promptPwaInstall,
  onPwaInstallStateChange,
  isAndroidDevice,
  isIosSafariNotInstalled,
  isStandalonePwa,
  openAppInstallSheet,
} from './push.js';
import { getAdminConfigRealtime, getUserAdminOverride, initRealtimeEngine } from './realtime-fb.js';

const LSJ_ALIAS_KEY = 'echo_lsj_resolved_id';
const OWNER_EMAIL = 'leesj050300@gmail.com';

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

function createBrandEmblem() {
  const wrap = el('div', { className: 'auth-logo-wrap' });
  const img = el('img', {
    src: VISUAL_ASSETS.brandEmblem,
    alt: 'Echo 로고',
    className: 'auth-logo',
    decoding: 'async',
  });
  img.referrerPolicy = 'no-referrer';
  img.addEventListener('error', () => {
    img.src = './assets/app-icon/icon-192.png';
  });
  wrap.appendChild(img);
  return wrap;
}

function deriveGasCredentialsFromGoogle(fbUser) {
  const uidRaw = String(fbUser?.uid || '').replace(/[^a-zA-Z0-9]/g, '');
  let hash = 2166136261;
  const seed = String(fbUser?.uid || fbUser?.email || 'echo');
  for (let i = 0; i < seed.length; i++) {
    hash ^= seed.charCodeAt(i);
    hash = Math.imul(hash, 16777619) >>> 0;
  }
  const suffix = (uidRaw.toLowerCase().slice(0, 8) + hash.toString(36)).slice(0, 12);
  const loginId = `g_${suffix}`.slice(0, 20);
  const password = `EchoG9${uidRaw.slice(0, 10)}${hash.toString(36).slice(0, 4)}`;
  const emailPrefix = String(fbUser?.email || '').split('@')[0] || '사용자';
  const displayName = String(fbUser?.displayName || emailPrefix).trim().slice(0, 30) || 'Echo 사용자';
  return { loginId, password, displayName };
}

export function renderAuthScreen({ onLoginSuccess, backendMode = getBackendModeSync() }) {
  const isCloudSql = backendMode === 'cloudsql';
  let mode = 'login'; // login | signup (GAS 모드 전용)
  let busy = false;
  let rememberMe = true;

  const root = el('div', { className: 'auth-screen scroll-y' });

  // Firebase Google 로그인 팝업을 즉시 열 수 있도록 SDK 사전 예열
  ensureFirebaseAuth().catch(() => {});

  // GAS 정적 호스팅 모드에서는 입력하는 동안 서버/실시간 엔진 미리 예열
  if (!isCloudSql) {
    pingServer().catch(() => {});
    initRealtimeEngine().catch(() => {});
  }

  const installSlot = el('div', { className: 'auth-install-slot' });

  const renderInstallSlot = () => {
    installSlot.innerHTML = '';
    if (isStandalonePwa()) return;

    if (canInstallPwa()) {
      installSlot.appendChild(
        el(
          'div',
          { className: 'pwa-install-banner' },
          el(
            'div',
            { style: { flex: '1', minWidth: '0' } },
            el('div', { style: { fontWeight: '600', fontSize: '13px' }, text: 'Echo 앱 설치' }),
            el('div', {
              style: { fontSize: '12px', color: 'var(--text-secondary)', marginTop: '1px' },
              text: '바탕화면에 추가해 앱처럼 바로 실행하세요',
            })
          ),
          el(
            'button',
            {
              type: 'button',
              className: 'btn btn-primary',
              style: { minHeight: '32px', padding: '0 12px', fontSize: '12.5px', flexShrink: '0' },
              onClick: async () => {
                const ok = await promptPwaInstall();
                if (!ok) openAppInstallSheet();
              },
            },
            icon('download', 'icon icon-sm'),
            '설치'
          )
        )
      );
    } else if (isAndroidDevice() || isIosSafariNotInstalled()) {
      installSlot.appendChild(
        el(
          'div',
          { className: 'pwa-install-banner' },
          el(
            'div',
            { style: { flex: '1', minWidth: '0' } },
            el('div', {
              style: { fontWeight: '600', fontSize: '13px' },
              text: isAndroidDevice() ? '안드로이드 앱으로 설치' : '홈 화면에 앱으로 추가',
            }),
            el('div', {
              style: { fontSize: '12px', color: 'var(--text-secondary)', marginTop: '1px' },
              text: '바탕화면 아이콘으로 더 빠르게 접속할 수 있어요',
            })
          ),
          el(
            'button',
            {
              type: 'button',
              className: 'btn btn-secondary',
              style: { minHeight: '32px', padding: '0 11px', fontSize: '12px', flexShrink: '0' },
              text: '설치 안내',
              onClick: () => openAppInstallSheet(),
            }
          )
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

  const render = () => {
    root.innerHTML = '';
    renderInstallSlot();

    const errorEl = el('div', { className: 'auth-error', role: 'alert' });
    const googleLabel = el('span', { text: 'Google 계정으로 계속하기' });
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
          googleLabel.textContent = 'Google 연결 중…';

          try {
            const fbUser = await signInWithGoogle();

            if (isCloudSql) {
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
              return;
            }

            // GitHub Pages(GAS) 모드에서도 Google 계정으로 자동 로그인/가입 연동
            googleLabel.textContent = '계정 동기화 중…';
            const { loginId, password, displayName } = deriveGasCredentialsFromGoogle(fbUser);
            const deviceInfo = navigator.userAgent.slice(0, 100);
            let res = await callApi('login', { loginId, password, deviceInfo }, { retries: 1 });
            if (!res.ok) {
              const cfg = await getAdminConfigRealtime().catch(() => ({ inviteCode: '' }));
              const signupRes = await callApi(
                'signup',
                {
                  loginId,
                  password,
                  displayName,
                  inviteCode: cfg?.inviteCode || '',
                  deviceInfo,
                },
                { retries: 1 }
              );
              if (signupRes.ok) {
                res = signupRes;
              } else {
                // 이미 가입되어 있으나 초기 응답이 지연된 경우 로그인 1회 재시도
                res = await callApi('login', { loginId, password, deviceInfo }, { retries: 0 });
              }
            }

            if (!res.ok || !res.data?.user) {
              throw new Error(res.error?.message || 'Google 계정 연동에 실패했습니다. 아래 아이디 로그인을 이용해 주세요.');
            }

            const userObj = {
              ...res.data.user,
              email: fbUser.email || '',
              photoUrl: fbUser.photoURL || '',
              avatarUrl: res.data.user.avatarUrl || res.data.user.avatarFileId || fbUser.photoURL || '',
              role:
                String(fbUser.email || '').toLowerCase() === OWNER_EMAIL
                  ? 'admin'
                  : res.data.user.role || 'member',
            };

            if (userObj.userId) {
              const adminState = await Promise.race([
                getUserAdminOverride(userObj.userId).catch(() => null),
                new Promise((resolve) => setTimeout(() => resolve(null), 220)),
              ]);
              if (adminState?.deleted) {
                await logOutFirebase().catch(() => {});
                throw new Error('관리자에 의해 정지된 계정입니다.');
              }
              if (adminState?.editedByAdmin) {
                if (adminState.displayName) userObj.displayName = adminState.displayName;
                if (adminState.role) userObj.role = adminState.role;
              }
            }

            await setToken(res.data.token, { remember: true });
            unsubInstall();
            showToast(`${userObj.displayName}님, 환영해요!`);
            onLoginSuccess(userObj);
          } catch (err) {
            const code = err?.code || '';
            if (code === 'auth/popup-closed-by-user' || code === 'auth/cancelled-popup-request') {
              errorEl.textContent = '로그인 창이 닫혔습니다. 다시 눌러 주세요.';
            } else if (code === 'auth/popup-blocked') {
              errorEl.textContent = '팝업이 차단되었습니다. 팝업 허용 후 다시 시도해 주세요.';
            } else if (code === 'auth/unauthorized-domain') {
              errorEl.textContent =
                'Firebase 콘솔 → Authentication → 설정 → 승인된 도메인에 현재 주소를 추가하면 Google 로그인이 바로 열립니다.';
            } else {
              errorEl.textContent = err?.message || '로그인에 실패했습니다.';
            }
          } finally {
            busy = false;
            googleBtn.disabled = false;
            googleLabel.textContent = 'Google 계정으로 계속하기';
          }
        },
      },
      createGoogleMark(),
      googleLabel
    );

    if (isCloudSql) {
      root.appendChild(
        el(
          'div',
          { className: 'auth-minimal-wrap' },
          el(
            'div',
            { className: 'auth-card' },
            createBrandEmblem(),
            el(
              'div',
              { className: 'auth-heading' },
              el('h1', { text: 'Echo' }),
              el('p', { text: '가볍고 빠르게 이어지는 실시간 메신저' })
            ),
            googleBtn,
            errorEl,
            installSlot
          ),
          el('div', {
            className: 'auth-footnote',
            text: '모든 기기에서 대화가 실시간으로 동기화됩니다',
          })
        )
      );
      return;
    }

    // 정적 호스팅(GitHub Pages) 모드 — Google 로그인 + 깔끔한 아이디/비밀번호 로그인
    const isSignup = mode === 'signup';
    const idInput = el('input', {
      className: 'input-pill',
      type: 'text',
      placeholder: '아이디 (영문 소문자·숫자·_ 4~20자)',
      autocomplete: 'username',
    });
    const pwInput = el('input', {
      className: 'input-pill',
      type: 'password',
      placeholder: '비밀번호 (8자 이상, 영문+숫자)',
      autocomplete: isSignup ? 'new-password' : 'current-password',
    });
    const nameInput = el('input', {
      className: 'input-pill',
      type: 'text',
      placeholder: '표시 이름',
    });
    const inviteInput = el('input', {
      className: 'input-pill',
      type: 'text',
      placeholder: '초대 코드 (필요 시 입력)',
    });

    const rememberChk = el('input', {
      type: 'checkbox',
      checked: rememberMe,
      onChange: (e) => {
        rememberMe = Boolean(e.target.checked);
      },
    });
    const rememberRow = el(
      'label',
      { className: 'auth-remember' },
      rememberChk,
      el('span', { text: '로그인 상태 유지' })
    );

    const submitBtn = el('button', {
      type: 'submit',
      className: 'btn btn-primary btn-block',
      text: isSignup ? '가입하고 시작하기' : '아이디로 로그인',
    });

    const submit = async (e) => {
      e.preventDefault();
      if (busy) return;
      const loginId = idInput.value.trim().toLowerCase();
      const password = pwInput.value;
      const displayName = nameInput.value.trim();
      const inviteCode = inviteInput.value.trim();

      if (!/^[a-z0-9_]{4,20}$/.test(loginId)) {
        errorEl.textContent = '아이디는 영문 소문자·숫자·_ 4~20자로 입력해 주세요.';
        return;
      }
      if (!isSignup && loginId === 'lee0503') {
        errorEl.textContent = '관리자 아이디가 lsj0503으로 변경되었습니다. lsj0503으로 로그인해 주세요.';
        return;
      }
      if (password.length < 8 || !/[A-Za-z]/.test(password) || !/\d/.test(password)) {
        errorEl.textContent = '비밀번호는 영문과 숫자를 포함해 8자 이상이어야 합니다.';
        return;
      }
      if (isSignup && !displayName) {
        errorEl.textContent = '표시 이름을 입력해 주세요.';
        return;
      }

      busy = true;
      errorEl.textContent = '';
      submitBtn.disabled = true;
      submitBtn.textContent = isSignup ? '가입 처리 중…' : '로그인 중…';

      if (isSignup) {
        const cfg = await getAdminConfigRealtime().catch(() => ({ inviteCode: '' }));
        if (cfg?.inviteCode && inviteCode !== cfg.inviteCode) {
          busy = false;
          submitBtn.disabled = false;
          submitBtn.textContent = '가입하고 시작하기';
          errorEl.textContent = '초대 코드가 올바르지 않습니다.';
          return;
        }
      }

      const deviceInfo = navigator.userAgent.slice(0, 100);
      let res;

      if (isSignup) {
        res = await callApi('signup', { loginId, password, displayName, inviteCode, deviceInfo }, { retries: 1 });
      } else if (loginId === 'lsj0503') {
        let cachedServerId = '';
        try {
          cachedServerId = localStorage.getItem(LSJ_ALIAS_KEY) || '';
        } catch {}

        if (cachedServerId === 'lsj0503' || cachedServerId === 'lee0503') {
          res = await callApi('login', { loginId: cachedServerId, password, deviceInfo }, { retries: 0 });
          if (!res.ok && res.error?.code !== 'NETWORK_ERROR') {
            const altId = cachedServerId === 'lsj0503' ? 'lee0503' : 'lsj0503';
            const altRes = await callApi('login', { loginId: altId, password, deviceInfo }, { retries: 0 });
            if (altRes.ok) {
              res = altRes;
              try {
                localStorage.setItem(LSJ_ALIAS_KEY, altId);
              } catch {}
            }
          }
        } else {
          const p1 = callApi('login', { loginId: 'lsj0503', password, deviceInfo }, { retries: 0 }).then((r) => ({ id: 'lsj0503', r }));
          const p2 = callApi('login', { loginId: 'lee0503', password, deviceInfo }, { retries: 0 }).then((r) => ({ id: 'lee0503', r }));
          const winner = await new Promise((resolve) => {
            let pending = 2;
            let fallback = null;
            const handle = (entry) => {
              pending -= 1;
              if (entry.r.ok) {
                resolve(entry);
                return;
              }
              if (!fallback) fallback = entry;
              if (pending === 0) resolve(fallback);
            };
            p1.then(handle);
            p2.then(handle);
          });
          res = winner.r;
          if (res.ok) {
            try {
              localStorage.setItem(LSJ_ALIAS_KEY, winner.id);
            } catch {}
          }
        }
      } else {
        res = await callApi('login', { loginId, password, deviceInfo }, { retries: 1 });
      }

      if (res.ok && res.data?.user?.userId) {
        const adminState = await Promise.race([
          getUserAdminOverride(res.data.user.userId).catch(() => null),
          new Promise((resolve) => setTimeout(() => resolve(null), 220)),
        ]);
        if (adminState?.deleted) {
          busy = false;
          submitBtn.disabled = false;
          submitBtn.textContent = isSignup ? '가입하고 시작하기' : '아이디로 로그인';
          errorEl.textContent = '관리자에 의해 정지된 계정입니다.';
          return;
        }
        if (adminState?.editedByAdmin) {
          if (adminState.displayName) res.data.user.displayName = adminState.displayName;
          if (adminState.loginId) res.data.user.loginId = adminState.loginId;
          if (adminState.role) res.data.user.role = adminState.role;
        }
      }

      busy = false;
      submitBtn.disabled = false;
      submitBtn.textContent = isSignup ? '가입하고 시작하기' : '아이디로 로그인';

      if (!res.ok) {
        errorEl.textContent = res.error?.message || '인증에 실패했습니다.';
        return;
      }

      await setToken(res.data.token, { remember: rememberMe });
      unsubInstall();
      showToast(isSignup ? '환영합니다! 계정이 생성되었습니다.' : '로그인되었습니다.');
      onLoginSuccess(res.data.user);
    };

    root.appendChild(
      el(
        'div',
        { className: 'auth-minimal-wrap' },
        el(
          'form',
          { className: 'auth-card', onSubmit: submit },
          createBrandEmblem(),
          el(
            'div',
            { className: 'auth-heading' },
            el('h1', { text: isSignup ? 'Echo 가입하기' : 'Echo' }),
            el('p', {
              text: isSignup ? '새 계정을 만들고 바로 대화를 시작하세요.' : '가볍고 빠르게 이어지는 실시간 메신저',
            })
          ),
          !isSignup ? googleBtn : null,
          !isSignup
            ? el('div', { className: 'auth-divider' }, el('span', { text: '또는 아이디로 계속하기' }))
            : null,
          el(
            'div',
            { className: 'field-group' },
            idInput,
            pwInput,
            isSignup ? nameInput : null,
            isSignup ? inviteInput : null
          ),
          !isSignup ? rememberRow : null,
          errorEl,
          submitBtn,
          installSlot,
          el(
            'div',
            { className: 'auth-switch-row' },
            el('button', {
              type: 'button',
              className: 'auth-switch-btn',
              text: isSignup ? '이미 계정이 있나요? 로그인' : '처음이신가요? 회원가입',
              onClick: () => {
                mode = isSignup ? 'login' : 'signup';
                render();
              },
            })
          )
        ),
        el('div', {
          className: 'auth-footnote',
          text: '모든 기기에서 대화가 실시간으로 동기화됩니다',
        })
      )
    );
  };

  render();
  return root;
}
