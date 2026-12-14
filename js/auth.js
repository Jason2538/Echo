/**
 * 로그인·회원가입 화면 (실제 GAS Auth.gs 연동)
 * - lsj0503 계정 로그인 즉시 지원 (서버 마이그레이션 전에도 자동 호환) + lee0503 로그인 차단
 * - 자동 로그인 유지 옵션 (기본 꺼짐 → 첫 접속 및 새 방문 시 로그인 화면 표시)
 * - Chrome / Android / iOS PWA 앱 설치 안내 및 원클릭 설치 버튼 포함
 */
import { callApi, setToken } from './api.js';
import { el, icon, showToast } from './ui/dom.js';
import {
  canInstallPwa,
  promptPwaInstall,
  onPwaInstallStateChange,
  isIosSafariNotInstalled,
} from './push.js';
import { getAdminConfigRealtime, getUserAdminOverride } from './realtime-fb.js';

/** 로그인 / 회원가입 화면 렌더링 */
export function renderAuthScreen({ onLoginSuccess }) {
  let mode = 'login'; // login | signup
  let busy = false;
  let rememberMe = false;
  const root = el('div', { className: 'auth-screen scroll-y' });

  const installSlot = el('div');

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
            el('div', { style: { fontWeight: '700' }, text: 'Echo 앱으로 설치' }),
            el('div', { style: { fontSize: '11.5px', color: 'var(--text-secondary)' }, text: '홈 화면에서 앱처럼 바로 실행하고 알림을 받으세요' })
          ),
          el(
            'button',
            {
              type: 'button',
              className: 'btn btn-primary',
              style: { minHeight: '32px', padding: '0 12px', fontSize: '12.5px', flexShrink: '0' },
              onClick: async () => {
                const ok = await promptPwaInstall();
                if (!ok) showToast('설치가 취소되었습니다.');
              },
            },
            icon('download', 'icon icon-sm'),
            '앱 설치'
          )
        )
      );
    } else if (isIosSafariNotInstalled()) {
      installSlot.appendChild(
        el(
          'div',
          { className: 'pwa-install-banner' },
          el('span', {
            text: 'iPhone/iPad: Safari 공유 버튼 → "홈 화면에 추가"로 앱을 설치할 수 있어요.',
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

  const render = () => {
    root.innerHTML = '';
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
      placeholder: '표시 이름 (예: 제이슨)',
    });
    const inviteInput = el('input', {
      className: 'input-pill',
      type: 'text',
      placeholder: '초대 코드 (설정된 경우 입력)',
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
      el('span', { text: '자동 로그인 유지' })
    );

    const errorEl = el('div', { className: 'auth-error' });
    const submitBtn = el('button', {
      type: 'submit',
      className: 'btn btn-primary btn-block',
      text: isSignup ? '가입하고 시작하기' : '로그인',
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
      let res = await callApi(
        isSignup ? 'signup' : 'login',
        isSignup
          ? { loginId, password, displayName, inviteCode, deviceInfo }
          : { loginId, password, deviceInfo },
        { retries: 1 }
      );

      // Apps Script 시트 마이그레이션(migrateAdminAccount) 실행 전에도 lsj0503으로 즉시 로그인 호환
      if (!isSignup && !res.ok && loginId === 'lsj0503') {
        const errCode = res.error?.code || '';
        const errMsg = res.error?.message || '';
        if (errCode !== 'NETWORK_ERROR' && (errCode === 'INVALID_CREDENTIALS' || errCode === 'USER_NOT_FOUND' || errMsg.includes('아이디') || errMsg.includes('비밀번호'))) {
          const fallbackRes = await callApi(
            'login',
            { loginId: 'lee0503', password, deviceInfo },
            { retries: 1 }
          );
          if (fallbackRes.ok) {
            res = fallbackRes;
          }
        }
      }

      if (res.ok && res.data?.user?.userId) {
        const adminState = await getUserAdminOverride(res.data.user.userId).catch(() => null);
        if (adminState?.deleted) {
          busy = false;
          submitBtn.disabled = false;
          submitBtn.textContent = isSignup ? '가입하고 시작하기' : '로그인';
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
      submitBtn.textContent = isSignup ? '가입하고 시작하기' : '로그인';

      if (!res.ok) {
        errorEl.textContent = res.error?.message || '인증에 실패했습니다.';
        return;
      }

      await setToken(res.data.token, { remember: rememberMe });
      unsubInstall();
      showToast(isSignup ? '환영합니다! 계정이 생성되었습니다.' : '로그인되었습니다.');
      onLoginSuccess(res.data.user);
    };

    renderInstallSlot();

    const form = el(
      'form',
      { className: 'auth-card', onSubmit: submit },
      el('img', { className: 'auth-logo', src: 'assets/app-icon/icon-192.png', alt: 'Echo 로고' }),
      el(
        'div',
        { className: 'auth-heading' },
        el('h1', { text: isSignup ? 'Echo 계정 만들기' : 'Echo에 오신 것을 환영해요' }),
        el('p', {
          text: isSignup
            ? '아이디와 비밀번호만으로 바로 대화를 시작하세요.'
            : '내 계정으로 로그인해 실시간 대화를 이어가세요.',
        })
      ),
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
        { style: { display: 'flex', justifyContent: 'center', marginTop: '4px' } },
        el('button', {
          type: 'button',
          style: { color: '#00A8FC', fontSize: '13.5px', fontWeight: '600', minHeight: '36px' },
          text: isSignup ? '이미 계정이 있나요? 로그인' : '계정이 없으신가요? 회원가입',
          onClick: () => {
            mode = isSignup ? 'login' : 'signup';
            render();
          },
        })
      )
    );

    root.appendChild(form);
  };

  render();
  return root;
}
