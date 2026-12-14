/**
 * 로그인·회원가입 화면 (실제 GAS Auth.gs 연동)
 */
import { callApi, setToken } from './api.js';
import { el, showToast } from './ui/dom.js';

/** 로그인 / 회원가입 화면 렌더링 */
export function renderAuthScreen({ onLoginSuccess }) {
  let mode = 'login'; // login | signup
  let busy = false;
  const root = el('div', { className: 'auth-screen scroll-y' });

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

      const deviceInfo = navigator.userAgent.slice(0, 100);
      const res = await callApi(
        isSignup ? 'signup' : 'login',
        isSignup
          ? { loginId, password, displayName, inviteCode, deviceInfo }
          : { loginId, password, deviceInfo },
        { retries: 1 }
      );

      busy = false;
      submitBtn.disabled = false;
      submitBtn.textContent = isSignup ? '가입하고 시작하기' : '로그인';

      if (!res.ok) {
        errorEl.textContent = res.error?.message || '인증에 실패했습니다.';
        return;
      }

      await setToken(res.data.token);
      showToast(isSignup ? '환영합니다! 계정이 생성되었습니다.' : '로그인되었습니다.');
      onLoginSuccess(res.data.user);
    };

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
      errorEl,
      submitBtn,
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
