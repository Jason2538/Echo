/**
 * 확장 사용자 설정 모달 (5개 탭: 프로필 / 화면·디자인 / 채팅·입력 / 알림·동기화 / 연결·데이터)
 * - 모든 설정은 IndexedDB/localStorage 또는 실제 Google Apps Script API에 즉시 반영됩니다.
 */
import { CONFIG } from '../config.js';
import { callApi, pingServer, setCustomGasUrl, getActiveGasUrl } from './api.js';
import { savePrefs, resetPrefs, clearMessageCaches } from './store.js';
import { el, avatarEl, openSheet, showToast, showInAppBanner, playChime, formatBytes } from './ui/dom.js';
import {
  requestNotificationPermission,
  disablePushNotifications,
  ensurePushSynced,
  sendDelayedLocalTest,
  sendDelayedServerTestPush,
  getPushDiagnostics,
  syncPrefsToSw,
  canInstallPwa,
  promptPwaInstall,
  isStandalonePwa,
  isIosOrIpad,
} from './push.js';
import {
  getRealtimeStatus,
  initRealtimeEngine,
  FIRESTORE_RULES_SNIPPET,
  listAdminUsersFromRealtime,
  adminUpdateUserRealtime,
  getAdminConfigRealtime,
  setAdminInviteCodeRealtime,
  sendAdminBroadcastRealtime,
  syncUserDirectoryProfile,
  syncKnownUsersToDirectory,
} from './realtime-fb.js';

const ACCENT_PRESETS = [
  { id: 'blurple', label: '인디고', hex: '#5865F2' },
  { id: 'blue', label: '블루', hex: '#007AFF' },
  { id: 'emerald', label: '에메랄드', hex: '#10B981' },
  { id: 'rose', label: '로즈', hex: '#F43F5E' },
  { id: 'amber', label: '앰버', hex: '#F59E0B' },
  { id: 'violet', label: '바이올렛', hex: '#8B5CF6' },
];

const BASE_TABS = [
  { id: 'profile', label: '내 프로필' },
  { id: 'display', label: '화면·디자인' },
  { id: 'chat', label: '채팅·입력' },
  { id: 'notify', label: '알림·동기화' },
  { id: 'data', label: '연결·데이터' },
];

function isAdminAccount(me) {
  return Boolean(me && (me.role === 'admin' || String(me.loginId || '').toLowerCase() === 'lsj0503'));
}

let lastActiveTab = 'notify';

function makeSegmented(options, current, onPick) {
  return el(
    'div',
    { className: 'segmented' },
    options.map((opt) =>
      el('button', {
        type: 'button',
        className: current === opt.id ? 'active' : '',
        text: opt.label,
        onClick: () => onPick(opt.id),
      })
    )
  );
}

function makeSwitchRow({ title, sub = '', checked, onToggle }) {
  return el(
    'div',
    { className: 'list-row' },
    el(
      'div',
      { className: 'list-row-main' },
      el('div', { className: 'list-row-title', text: title }),
      sub ? el('div', { className: 'list-row-sub', text: sub }) : null
    ),
    el('button', {
      type: 'button',
      className: 'ios-switch',
      role: 'switch',
      'aria-checked': String(Boolean(checked)),
      onClick: onToggle,
    })
  );
}

export function openExpandedSettingsModal({
  state,
  getPrefs,
  onPrefsUpdated,
  onProfileUpdated,
  onStorageRefresh,
  onLogout,
  onLogoutAll,
  initialTab,
}) {
  let activeTab = initialTab || lastActiveTab;
  let close = () => {};
  const rootWrap = el('div', {});
  const tabBar = el('div', { className: 'settings-tabs' });
  const bodyWrap = el('div', { className: 'settings-tab-body' });
  rootWrap.append(tabBar, bodyWrap);

  const updatePref = async (partial, opts = {}) => {
    const next = await savePrefs(partial);
    syncPrefsToSw(next);
    if (onPrefsUpdated) onPrefsUpdated(next, opts);
    renderTabBody(false);
    return next;
  };

  const renderTabs = () => {
    tabBar.innerHTML = '';
    const tabs = isAdminAccount(state.me)
      ? [...BASE_TABS, { id: 'admin', label: '관리자' }]
      : BASE_TABS;
    tabs.forEach((t) => {
      tabBar.appendChild(
        el('button', {
          type: 'button',
          className: `settings-tab-btn ${activeTab === t.id ? 'active' : ''}`,
          text: t.label,
          onClick: () => {
            if (activeTab === t.id) return;
            activeTab = t.id;
            lastActiveTab = t.id;
            renderTabs();
            renderTabBody(true);
          },
        })
      );
    });
  };

  const renderTabBody = (animate = false) => {
    const prefs = getPrefs();
    bodyWrap.innerHTML = '';
    if (animate) {
      bodyWrap.classList.remove('tab-enter');
      void bodyWrap.offsetWidth;
      bodyWrap.classList.add('tab-enter');
    }

    if (activeTab === 'profile') {
      const nameInput = el('input', {
        className: 'input-pill',
        value: state.me?.displayName || '',
        placeholder: '표시할 닉네임 (1~30자)',
      });
      const statusInput = el('input', {
        className: 'input-pill',
        value: state.me?.statusMessage || '',
        placeholder: '상태 메시지 (예: 일하는 중 ☕)',
      });

      const curPw = el('input', { className: 'input-pill', type: 'password', placeholder: '현재 비밀번호' });
      const newPw = el('input', { className: 'input-pill', type: 'password', placeholder: '새 비밀번호 (8자 이상)' });

      bodyWrap.append(
        el(
          'div',
          { className: 'list-section' },
          el('div', { className: 'list-section-title', text: '내 계정' }),
          el(
            'div',
            { className: 'list-card' },
            el(
              'div',
              { className: 'list-row' },
              avatarEl({ id: state.me.userId, name: state.me.displayName, size: 'md', presence: 'online' }),
              el(
                'div',
                { className: 'list-row-main' },
                el(
                  'div',
                  { className: 'list-row-title' },
                  state.me.displayName,
                  isAdminAccount(state.me) ? el('span', { className: 'admin-badge', text: '관리자' }) : null
                ),
                el('div', { className: 'list-row-sub', text: `@${state.me.loginId}` })
              ),
              el('button', {
                type: 'button',
                className: 'btn btn-secondary',
                style: { minHeight: '32px', padding: '0 10px', fontSize: '12.5px' },
                text: '아이디 복사',
                onClick: async () => {
                  try {
                    await navigator.clipboard.writeText(state.me.loginId);
                    showToast(`@${state.me.loginId} 복사 완료`);
                  } catch {
                    showToast(`아이디: @${state.me.loginId}`);
                  }
                },
              })
            )
          )
        ),
        el(
          'div',
          { className: 'list-section' },
          el('div', { className: 'list-section-title', text: '프로필 수정' }),
          el(
            'form',
            {
              className: 'list-card',
              style: { padding: '12px 14px', display: 'flex', flexDirection: 'column', gap: '8px' },
              onSubmit: async (e) => {
                e.preventDefault();
                const displayName = nameInput.value.trim();
                const statusMessage = statusInput.value.trim();
                if (!displayName) return showToast('닉네임을 입력해 주세요.');
                const res = await callApi('updateProfile', { displayName, statusMessage });
                if (!res.ok) return showToast(res.error?.message || '프로필 수정 실패');
                state.me.displayName = displayName;
                state.me.statusMessage = statusMessage;
                if (onProfileUpdated) onProfileUpdated();
                showToast('프로필을 저장했습니다!');
                renderTabBody();
              },
            },
            nameInput,
            statusInput,
            el('button', { type: 'submit', className: 'btn btn-primary btn-block', text: '프로필 저장' })
          )
        ),
        el(
          'div',
          { className: 'list-section' },
          el('div', { className: 'list-section-title', text: '비밀번호 변경' }),
          el(
            'form',
            {
              className: 'list-card',
              style: { padding: '12px 14px', display: 'flex', flexDirection: 'column', gap: '8px' },
              onSubmit: async (e) => {
                e.preventDefault();
                if (!curPw.value || newPw.value.length < 8) {
                  return showToast('현재 비밀번호와 8자 이상의 새 비밀번호를 입력해 주세요.');
                }
                const res = await callApi('changePassword', {
                  oldPassword: curPw.value,
                  currentPassword: curPw.value,
                  newPassword: newPw.value,
                });
                if (!res.ok) return showToast(res.error?.message || '비밀번호 변경 실패');
                curPw.value = '';
                newPw.value = '';
                showToast('비밀번호가 변경되었습니다!');
              },
            },
            curPw,
            newPw,
            el('button', { type: 'submit', className: 'btn btn-secondary btn-block', text: '비밀번호 변경' })
          )
        ),
        el(
          'div',
          { style: { display: 'flex', gap: '8px', marginTop: '8px' } },
          el('button', {
            type: 'button',
            className: 'btn btn-secondary',
            style: { flex: '1' },
            text: '모든 기기 로그아웃',
            onClick: async () => {
              close();
              await onLogoutAll();
            },
          }),
          el('button', {
            type: 'button',
            className: 'btn btn-danger',
            style: { flex: '1' },
            text: '로그아웃',
            onClick: async () => {
              close();
              await onLogout();
            },
          })
        )
      );
      return;
    }

    if (activeTab === 'display') {
      bodyWrap.append(
        el(
          'div',
          { className: 'list-section' },
          el('div', { className: 'list-section-title', text: '디자인 스타일' }),
          makeSegmented(
            [
              { id: 'discord', label: '디스코드 스타일' },
              { id: 'apple', label: '애플 (iOS) 스타일' },
            ],
            prefs.uiStyle || 'discord',
            async (id) => {
              await updatePref({ uiStyle: id }, { rebuildLayout: true });
              showToast(id === 'apple' ? '애플(iOS) 디자인으로 전환했습니다' : '디스코드 디자인으로 전환했습니다');
            }
          )
        ),
        el(
          'div',
          { className: 'list-section' },
          el('div', { className: 'list-section-title', text: '테마' }),
          makeSegmented(
            [
              { id: 'dark', label: '다크' },
              { id: 'light', label: '라이트' },
              { id: 'auto', label: '시스템 자동' },
            ],
            prefs.theme || 'dark',
            (id) => updatePref({ theme: id })
          )
        ),
        el(
          'div',
          { className: 'list-section' },
          el('div', { className: 'list-section-title', text: '강조 색상' }),
          el(
            'div',
            { className: 'list-card', style: { padding: '12px 14px' } },
            el(
              'div',
              { className: 'accent-swatches' },
              ACCENT_PRESETS.map((c) =>
                el('button', {
                  type: 'button',
                  className: `accent-swatch ${(prefs.accentColor || 'blurple') === c.id ? 'active' : ''}`,
                  style: { background: c.hex },
                  title: c.label,
                  'aria-label': `${c.label} 테마 색상`,
                  onClick: () => updatePref({ accentColor: c.id }),
                })
              )
            )
          )
        ),
        el(
          'div',
          { className: 'list-section' },
          el('div', { className: 'list-section-title', text: '글자 크기' }),
          makeSegmented(
            [
              { id: 'small', label: '작게' },
              { id: 'medium', label: '보통' },
              { id: 'large', label: '크게' },
              { id: 'xlarge', label: '아주 크게' },
            ],
            prefs.fontScale || 'medium',
            (id) => updatePref({ fontScale: id })
          )
        ),
        el(
          'div',
          { className: 'list-section' },
          el('div', { className: 'list-section-title', text: '메시지 간격 (밀도)' }),
          makeSegmented(
            [
              { id: 'compact', label: '컴팩트' },
              { id: 'normal', label: '보통' },
              { id: 'comfortable', label: '넉넉하게' },
            ],
            prefs.density || 'normal',
            (id) => updatePref({ density: id })
          )
        ),
        el(
          'div',
          { className: 'list-section' },
          el('div', { className: 'list-section-title', text: '표시 옵션' }),
          el(
            'div',
            { className: 'list-card' },
            el(
              'div',
              { className: 'list-row' },
              el('div', { className: 'list-row-main' }, el('div', { className: 'list-row-title', text: '시간 표시 형식' })),
              el(
                'div',
                { style: { width: '160px' } },
                makeSegmented(
                  [
                    { id: '12h', label: '오전/오후' },
                    { id: '24h', label: '24시간' },
                  ],
                  prefs.timeFormat || '12h',
                  (id) => updatePref({ timeFormat: id }, { patchChatPrefs: true })
                )
              )
            ),
            makeSwitchRow({
              title: '애니메이션 줄이기',
              sub: '화면 전환 모션을 최소화해 저사양 기기에서 부드럽게 표시',
              checked: prefs.reducedMotion,
              onToggle: () => updatePref({ reducedMotion: !prefs.reducedMotion }),
            })
          )
        )
      );
      return;
    }

    if (activeTab === 'chat') {
      bodyWrap.append(
        el(
          'div',
          { className: 'list-section' },
          el('div', { className: 'list-section-title', text: '키보드 & 입력' }),
          el(
            'div',
            { className: 'list-card' },
            makeSwitchRow({
              title: 'Enter 키로 바로 전송',
              sub: '끄면 Enter는 줄바꿈, 전송 버튼으로만 보냅니다 (모바일 오타 방지)',
              checked: prefs.enterToSend !== false,
              onToggle: () => updatePref({ enterToSend: !(prefs.enterToSend !== false) }, { patchChatPrefs: true }),
            }),
            makeSwitchRow({
              title: '전송 후 키보드 유지',
              sub: '모바일·태블릿에서 메시지를 보낸 뒤에도 키보드가 내려가지 않게 유지',
              checked: prefs.keepKeyboardOpen !== false,
              onToggle: () =>
                updatePref({ keepKeyboardOpen: !(prefs.keepKeyboardOpen !== false) }, { patchChatPrefs: true }),
            }),
            makeSwitchRow({
              title: '단독 이모지 크게 표시',
              sub: '이모지만 1~3개 보냈을 때 큰 크기로 표시',
              checked: prefs.largeEmoji !== false,
              onToggle: () => updatePref({ largeEmoji: !(prefs.largeEmoji !== false) }, { patchChatPrefs: true }),
            })
          )
        ),
        el(
          'div',
          { className: 'list-section' },
          el('div', { className: 'list-section-title', text: '프라이버시' }),
          el(
            'div',
            { className: 'list-card' },
            makeSwitchRow({
              title: '입력 중(타이핑) 상태 표시',
              sub: '내가 입력 중일 때 상대방에게 "입력하고 있어요…" 표시',
              checked: prefs.sendTypingIndicator !== false,
              onToggle: () =>
                updatePref({ sendTypingIndicator: !(prefs.sendTypingIndicator !== false) }, { patchChatPrefs: true }),
            }),
            makeSwitchRow({
              title: '읽음 확인 전송',
              sub: '채팅방을 열었을 때 상대방의 안 읽음 숫자를 자동으로 지웁니다',
              checked: prefs.sendReadReceipts !== false,
              onToggle: () => updatePref({ sendReadReceipts: !(prefs.sendReadReceipts !== false) }),
            })
          )
        ),
        el(
          'div',
          { className: 'list-section' },
          el('div', { className: 'list-section-title', text: '사진 업로드 화질 (Google Drive)' }),
          makeSegmented(
            [
              { id: 'balanced', label: '절약 (1280px)' },
              { id: 'high', label: '고화질 (2048px)' },
              { id: 'original', label: '원본 유지' },
            ],
            prefs.imageQuality || 'high',
            (id) => updatePref({ imageQuality: id }, { patchChatPrefs: true })
          )
        )
      );
      return;
    }

    if (activeTab === 'notify') {
      const diagBox = el('div', { className: 'list-card', style: { padding: '12px 14px', display: 'flex', flexDirection: 'column', gap: '8px' } });
      diagBox.appendChild(el('div', { style: { fontSize: '13px', color: 'var(--text-secondary)' }, text: '기기 푸시 상태 확인 중…' }));

      Promise.all([getPushDiagnostics(), pingServer()]).then(([d, pingRes]) => {
        diagBox.innerHTML = '';
        const permChip =
          d.permission === 'granted'
            ? el('span', { className: 'status-chip ok', text: '권한: 허용됨' })
            : d.permission === 'denied'
            ? el('span', { className: 'status-chip err', text: '권한: 차단됨' })
            : el('span', { className: 'status-chip warn', text: '권한: 미요청' });
        const swChip = d.swActive
          ? el('span', { className: 'status-chip ok', text: '서비스워커: 활성' })
          : el('span', { className: 'status-chip warn', text: '서비스워커: 대기' });
        const subChip = d.hasPushSubscription
          ? el('span', { className: 'status-chip ok', text: '앱 종료 수신: 준비됨' })
          : el('span', { className: 'status-chip warn', text: '구독 재연결 필요' });
        const tokenChip = d.tokenRegistered
          ? el('span', { className: 'status-chip ok', text: `기기 등록됨 (${d.platform})` })
          : el('span', { className: 'status-chip warn', text: '기기 미등록' });
        const serverPushChip = pingRes.ok
          ? pingRes.data?.pushConfigured
            ? el('span', { className: 'status-chip ok', text: `서버 FCM: 활성 (${pingRes.latencyMs}ms)` })
            : el('span', { className: 'status-chip err', text: '서버 FCM: 미설정' })
          : el('span', { className: 'status-chip warn', text: '서버 응답 지연' });

        diagBox.append(
          el('div', { style: { display: 'flex', flexWrap: 'wrap', gap: '6px' } }, permChip, swChip, subChip, tokenChip, serverPushChip),
          d.lastPushError
            ? el('div', {
                style: { fontSize: '12.5px', color: 'var(--danger)', lineHeight: '1.45' },
                text: `최근 푸시 오류: ${d.lastPushError}`,
              })
            : null,
          d.iosNeedsInstall
            ? el('div', {
                style: { fontSize: '12.5px', color: 'var(--warning)', lineHeight: '1.45' },
                text: '⚠️ 아이폰·아이패드에서는 Safari 하단 [공유] → [홈 화면에 추가]로 설치한 아이콘에서 실행해야 앱을 닫아도 알림이 도착합니다.',
              })
            : el('div', {
                style: { fontSize: '12.5px', color: 'var(--text-secondary)', lineHeight: '1.5' },
                text: d.tokenRegistered && d.hasPushSubscription
                  ? '앱을 완전히 닫거나 화면을 잠가도 OS 푸시 서비스가 Echo를 깨워 즉시 알림을 띄웁니다. (안드로이드/삼성 기기는 설정 → 앱 → Echo/Chrome → 배터리 "제한 없음"으로 두면 절전 중에도 누락되지 않습니다.)'
                  : '아래 "백그라운드 푸시 알림" 스위치를 켜거나 "이 기기 푸시 토큰 강제 재등록" 버튼을 눌러 앱 종료 상태 알림을 활성화해 주세요.',
              })
        );
      });

      const quietStart = el('input', {
        type: 'time',
        className: 'time-input',
        value: prefs.quietHoursStart || '23:00',
        onChange: (e) => updatePref({ quietHoursStart: e.target.value }),
      });
      const quietEnd = el('input', {
        type: 'time',
        className: 'time-input',
        value: prefs.quietHoursEnd || '07:00',
        onChange: (e) => updatePref({ quietHoursEnd: e.target.value }),
      });

      // PWA 설치 섹션 (Android/Desktop 설치 버튼 또는 iOS/iPadOS 가이드)
      const pwaSection = !isStandalonePwa()
        ? el(
            'div',
            { className: 'list-section' },
            el('div', { className: 'list-section-title', text: '모바일·태블릿 앱 설치 (PWA)' }),
            el(
              'div',
              { className: 'list-card', style: { padding: '12px 14px', display: 'flex', flexDirection: 'column', gap: '8px' } },
              canInstallPwa()
                ? el('button', {
                    type: 'button',
                    className: 'btn btn-primary btn-block',
                    text: '홈 화면에 Echo 앱 설치하기',
                    onClick: async () => {
                      const ok = await promptPwaInstall();
                      if (ok) renderTabBody();
                    },
                  })
                : el('div', {
                    style: { fontSize: '12.5px', color: 'var(--text-secondary)', lineHeight: '1.5' },
                    text: isIosOrIpad()
                      ? 'Safari 공유 버튼(↑) → "홈 화면에 추가"를 눌러 설치하면 일반 앱처럼 백그라운드 알림을 받을 수 있습니다.'
                      : '브라우저 메뉴(⋮) → "홈 화면에 추가 / 앱 설치"로 설치하면 백그라운드 알림 수신이 더 안정적입니다.',
                  })
            )
          )
        : null;

      const rt = getRealtimeStatus();
      const rtChip = rt.connected
        ? el('span', { className: 'status-chip ok', text: `Firebase 실시간: 활성 (${rt.latencyMs ?? 50}ms)` })
        : rt.status === 'connecting'
        ? el('span', { className: 'status-chip warn', text: 'Firebase 실시간: 연결 중…' })
        : el('span', { className: 'status-chip warn', text: 'Firebase 실시간: Firestore 설정 필요' });

      const copyRulesSafe = async () => {
        try {
          if (navigator.clipboard?.writeText) {
            await navigator.clipboard.writeText(FIRESTORE_RULES_SNIPPET);
            showToast('Firestore 보안 규칙을 복사했습니다!');
            return;
          }
        } catch {}
        try {
          const ta = document.createElement('textarea');
          ta.value = FIRESTORE_RULES_SNIPPET;
          ta.style.position = 'fixed';
          ta.style.opacity = '0';
          document.body.appendChild(ta);
          ta.focus();
          ta.select();
          document.execCommand('copy');
          ta.remove();
          showToast('Firestore 보안 규칙을 복사했습니다!');
        } catch {
          showToast('복사에 실패했습니다. 권한을 확인해 주세요.');
        }
      };

      const rtCard = el(
        'div',
        { className: 'list-section' },
        el('div', { className: 'list-section-title', text: '초고속 실시간 엔진 (Firebase Firestore · ~50ms)' }),
        el(
          'div',
          {
            className: 'list-card',
            style: {
              padding: '12px 14px',
              display: 'flex',
              flexDirection: 'column',
              gap: '8px',
              borderColor: rt.connected ? 'var(--success)' : 'var(--accent)',
            },
          },
          el('div', { style: { display: 'flex', flexWrap: 'wrap', gap: '6px' } }, rtChip),
          el('div', {
            style: { fontSize: '12.5px', color: 'var(--text-secondary)', lineHeight: '1.5' },
            text: rt.connected
              ? '메시지·읽음·입력 중 상태가 Firebase 실시간 소켓(~0.05초)으로 즉시 전송되며, 사진·파일은 Google Drive, 대화 원본은 Google Sheets에 자동 백업됩니다.'
              : `Firebase 콘솔(${rt.projectId || 'echo-messenger-2538'}) → 빌드 → Firestore Database → [데이터베이스 만들기] 후, 아래 보안 규칙을 붙여넣어 [게시]하면 즉시 0.05초 실시간 모드로 자동 전환됩니다.${rt.error ? ` (${rt.error})` : ''}`,
          }),
          el(
            'div',
            { style: { display: 'flex', gap: '8px' } },
            el('button', {
              type: 'button',
              className: rt.connected ? 'btn btn-secondary' : 'btn btn-primary',
              style: { flex: '1', minHeight: '36px', fontSize: '12.5px' },
              text: 'Firestore 보안 규칙 복사',
              onClick: copyRulesSafe,
            }),
            el('button', {
              type: 'button',
              className: 'btn btn-secondary',
              style: { flex: '1', minHeight: '36px', fontSize: '12.5px' },
              text: rt.connected ? '연결 다시 점검' : '설정 완료 · 실시간 연결 확인',
              onClick: async () => {
                showToast('Firebase 실시간 연결 확인 중…');
                const ok = await initRealtimeEngine({ forceRetry: true });
                if (ok) showToast('Firebase 초고속 실시간 모드(0.05초)가 활성화되었습니다!');
                else showToast(getRealtimeStatus().error || 'Firestore 설정을 확인해 주세요.');
                renderTabBody(false);
              },
            })
          )
        )
      );

      bodyWrap.append(
        rtCard,
        el(
          'div',
          { className: 'list-section' },
          el('div', { className: 'list-section-title', text: '실시간 메시지 동기화 속도 (GAS 폴백)' }),
          makeSegmented(
            [
              { id: 'fast', label: '초고속 (즉시)' },
              { id: 'normal', label: '균형 (0.6초)' },
              { id: 'eco', label: '절전 (2초)' },
            ],
            prefs.syncSpeed || 'fast',
            (id) => updatePref({ syncSpeed: id }, { updateSyncSpeed: true })
          )
        ),
        el('div', { className: 'list-section' }, el('div', { className: 'list-section-title', text: '기기 푸시 진단' }), diagBox),
        pwaSection,
        el(
          'div',
          { className: 'list-section' },
          el('div', { className: 'list-section-title', text: '백그라운드 & 인앱 알림' }),
          el(
            'div',
            { className: 'list-card' },
            makeSwitchRow({
              title: '백그라운드 푸시 알림',
              sub: '스마트폰·태블릿 잠금화면 및 백그라운드 알림 수신',
              checked: prefs.notifications,
              onToggle: async () => {
                if (!prefs.notifications) {
                  const res = await requestNotificationPermission();
                  if (res === 'granted') {
                    await updatePref({ notifications: true, notificationsUserDisabled: false });
                  } else {
                    renderTabBody();
                  }
                } else {
                  await disablePushNotifications();
                  await updatePref({ notifications: false, notificationsUserDisabled: true });
                  showToast('이 기기의 백그라운드 푸시 알림을 껐습니다.');
                }
              },
            }),
            makeSwitchRow({
              title: '알림음 재생',
              checked: prefs.sound !== false,
              onToggle: () => updatePref({ sound: !(prefs.sound !== false) }, { patchChatPrefs: true }),
            }),
            el(
              'div',
              { className: 'list-row' },
              el('div', { className: 'list-row-main' }, el('div', { className: 'list-row-title', text: '알림음 스타일' })),
              el(
                'div',
                { style: { width: '220px' } },
                makeSegmented(
                  [
                    { id: 'chime', label: '띵동' },
                    { id: 'pop', label: '팝' },
                    { id: 'crystal', label: '크리스탈' },
                  ],
                  prefs.soundStyle || 'chime',
                  async (id) => {
                    playChime(id);
                    await updatePref({ soundStyle: id }, { patchChatPrefs: true });
                  }
                )
              )
            ),
            makeSwitchRow({
              title: '진동 피드백',
              sub: '알림 도착 시 모바일 기기 진동',
              checked: prefs.vibration !== false,
              onToggle: () => updatePref({ vibration: !(prefs.vibration !== false) }),
            }),
            makeSwitchRow({
              title: '알림 내용 미리보기 숨기기',
              sub: '잠금화면·배너에 본문 대신 "새 메시지가 도착했습니다" 표시',
              checked: prefs.hidePreview,
              onToggle: () => updatePref({ hidePreview: !prefs.hidePreview }),
            }),
            makeSwitchRow({
              title: '조용한 시간 (방해금지)',
              sub: '설정한 시간대에는 인앱 알림음·배너를 울리지 않습니다',
              checked: prefs.quietHoursEnabled,
              onToggle: () => updatePref({ quietHoursEnabled: !prefs.quietHoursEnabled }),
            }),
            prefs.quietHoursEnabled
              ? el(
                  'div',
                  { className: 'list-row' },
                  el('div', { className: 'list-row-main', text: '방해금지 시간대' }),
                  el('div', { className: 'time-range-row' }, quietStart, el('span', { text: '~' }), quietEnd)
                )
              : null
          )
        ),
        el(
          'div',
          { className: 'list-section' },
          el('div', { className: 'list-section-title', text: '푸시 등록 & 백그라운드 테스트' }),
          el(
            'div',
            { className: 'list-card' },
            el(
              'button',
              {
                type: 'button',
                className: 'list-row pressable',
                onClick: async () => {
                  showToast('기기 푸시 토큰을 다시 등록하는 중…');
                  const res =
                    Notification.permission === 'granted'
                      ? await ensurePushSynced({ silent: false })
                      : { ok: (await requestNotificationPermission()) === 'granted' };
                  if (res.ok) await updatePref({ notifications: true, notificationsUserDisabled: false });
                  else renderTabBody();
                },
              },
              el('div', { className: 'list-row-main', style: { color: 'var(--accent)', fontWeight: '600' }, text: '이 기기 푸시 토큰 강제 재등록' })
            ),
            el(
              'button',
              {
                type: 'button',
                className: 'list-row pressable',
                onClick: async () => {
                  playChime(prefs.soundStyle || 'chime');
                  showInAppBanner({ title: 'Echo 테스트 알림', body: '서버 FCM 푸시 발송을 요청했습니다!' });
                  const r = await callApi('testPush');
                  if (r.ok) showToast(`서버 FCM 푸시 발송 완료 (${r.data?.sent ?? 1}대)`);
                  else showToast(r.error?.message || '테스트 푸시 실패');
                },
              },
              el('div', { className: 'list-row-main', text: '즉시 서버 FCM 테스트 푸시 보내기' })
            ),
            el(
              'button',
              {
                type: 'button',
                className: 'list-row pressable',
                onClick: async () => {
                  const ok = await sendDelayedServerTestPush(5000);
                  if (ok) {
                    showToast('5초 뒤 서버 FCM 알림이 발송됩니다! 지금 Echo 앱을 완전히 닫아 보세요.', 4500);
                  }
                },
              },
              el(
                'div',
                { className: 'list-row-main' },
                el('div', { className: 'list-row-title', text: '5초 뒤 서버 FCM 푸시 테스트 (앱 완전히 닫고 확인)' }),
                el('div', { className: 'list-row-sub', text: '누른 직후 앱을 완전히 꺼도 Google FCM 서버가 기기를 깨워 알림을 보냅니다' })
              )
            ),
            el(
              'button',
              {
                type: 'button',
                className: 'list-row pressable',
                onClick: async () => {
                  const ok = await sendDelayedLocalTest(5000);
                  if (ok) {
                    showToast('5초 뒤 알림이 울립니다! 지금 홈 화면으로 나가거나 화면을 잠가 보세요.', 4000);
                  }
                },
              },
              el('div', { className: 'list-row-main', text: '5초 뒤 로컬 백그라운드 알림 테스트 (화면 잠금 확인용)' })
            )
          )
        )
      );
      return;
    }

    if (activeTab === 'data') {
      const usedRatio = state.storage.limitBytes
        ? Math.min(100, Math.round((state.storage.usedBytes / state.storage.limitBytes) * 100))
        : 0;

      const gasInput = el('input', {
        className: 'input-pill',
        value: prefs.customGasUrl || '',
        placeholder: CONFIG.GAS_URL,
      });

      const pingResultEl = el('div', {
        style: { fontSize: '12.5px', color: 'var(--text-secondary)' },
        text: `현재 연결: ${getActiveGasUrl().slice(0, 52)}…`,
      });

      bodyWrap.append(
        el(
          'div',
          { className: 'list-section' },
          el('div', { className: 'list-section-title', text: 'Google Drive 저장 공간' }),
          el(
            'div',
            { className: 'list-card', style: { padding: '12px 14px' } },
            el(
              'div',
              { style: { display: 'flex', justifyContent: 'space-between', fontSize: '13px' } },
              el('span', { text: `${formatBytes(state.storage.usedBytes)} 사용 중` }),
              el('span', { style: { color: 'var(--text-secondary)' }, text: formatBytes(state.storage.limitBytes) })
            ),
            el('div', { className: 'storage-bar' }, el('div', { className: 'storage-bar-fill', style: { width: `${usedRatio}%` } })),
            el('button', {
              type: 'button',
              className: 'btn btn-secondary',
              style: { marginTop: '10px', minHeight: '34px', fontSize: '13px', width: '100%' },
              text: '저장 공간 정보 새로고침',
              onClick: async () => {
                await onStorageRefresh();
                showToast('저장 공간 정보를 업데이트했습니다.');
                renderTabBody();
              },
            })
          )
        ),
        el(
          'div',
          { className: 'list-section' },
          el('div', { className: 'list-section-title', text: 'Google Apps Script 백엔드 연결' }),
          el(
            'div',
            { className: 'list-card', style: { padding: '12px 14px', display: 'flex', flexDirection: 'column', gap: '8px' } },
            pingResultEl,
            gasInput,
            el(
              'div',
              { style: { display: 'flex', gap: '8px' } },
              el('button', {
                type: 'button',
                className: 'btn btn-secondary',
                style: { flex: '1', minHeight: '36px', fontSize: '13px' },
                text: '연결 테스트 (Ping)',
                onClick: async () => {
                  pingResultEl.textContent = '연결 테스트 중…';
                  const res = await pingServer(gasInput.value.trim() || getActiveGasUrl());
                  if (res.ok) {
                    const pushLabel = res.data?.pushConfigured ? 'FCM 설정됨' : 'FCM 미설정';
                    const verLabel = res.data?.adminSupported ? `v${res.data?.version || '2.0'} 최신` : '구버전';
                    pingResultEl.textContent = `✅ 정상 연결 (${res.latencyMs}ms · ${verLabel} · ${pushLabel})`;
                  } else {
                    pingResultEl.textContent = `❌ 연결 실패 (${res.error || '오류'})`;
                  }
                },
              }),
              el('button', {
                type: 'button',
                className: 'btn btn-primary',
                style: { flex: '1', minHeight: '36px', fontSize: '13px' },
                text: 'URL 저장',
                onClick: async () => {
                  const val = gasInput.value.trim();
                  setCustomGasUrl(val);
                  await updatePref({ customGasUrl: val });
                  showToast(val ? '사용자 지정 GAS URL을 적용했습니다.' : '기본 GAS URL로 복원했습니다.');
                },
              })
            )
          )
        ),
        el(
          'div',
          { className: 'list-section' },
          el('div', { className: 'list-section-title', text: '캐시 & 초기화' }),
          el(
            'div',
            { className: 'list-card' },
            el(
              'button',
              {
                type: 'button',
                className: 'list-row pressable',
                onClick: async () => {
                  await clearMessageCaches();
                  showToast('로컬 메시지 캐시를 비웠습니다.');
                },
              },
              el(
                'div',
                { className: 'list-row-main' },
                el('div', { className: 'list-row-title', text: '로컬 메시지 캐시 정리' }),
                el('div', { className: 'list-row-sub', text: '기기에 임시 저장된 대화 캐시를 비우고 서버에서 새로 불러옵니다' })
              )
            ),
            el(
              'button',
              {
                type: 'button',
                className: 'list-row pressable',
                onClick: async () => {
                  const next = await resetPrefs();
                  setCustomGasUrl('');
                  syncPrefsToSw(next);
                  if (onPrefsUpdated) onPrefsUpdated(next, { rebuildLayout: true, updateSyncSpeed: true });
                  showToast('모든 설정을 기본값으로 되돌렸습니다.');
                  renderTabBody();
                },
              },
              el(
                'div',
                { className: 'list-row-main' },
                el('div', { className: 'list-row-title', style: { color: 'var(--danger)' }, text: '앱 설정 기본값으로 초기화' }),
                el('div', { className: 'list-row-sub', text: `Echo v${CONFIG.APP_VERSION}` })
              )
            )
          )
        )
      );
      return;
    }

    if (activeTab === 'admin' && isAdminAccount(state.me)) {
      const adminBody = el('div', { style: { display: 'flex', flexDirection: 'column', gap: '14px' } });
      adminBody.appendChild(
        el('div', { style: { fontSize: '13px', color: 'var(--text-secondary)', padding: '12px 0' }, text: '관리자 데이터를 불러오는 중…' })
      );
      bodyWrap.appendChild(adminBody);

      const copyTextSafe = async (text) => {
        try {
          if (navigator.clipboard?.writeText) {
            await navigator.clipboard.writeText(text);
            return true;
          }
        } catch {}
        try {
          const ta = document.createElement('textarea');
          ta.value = text;
          ta.style.position = 'fixed';
          ta.style.opacity = '0';
          document.body.appendChild(ta);
          ta.focus();
          ta.select();
          const ok = document.execCommand('copy');
          ta.remove();
          return ok;
        } catch {
          return false;
        }
      };

      const copyGasFile = async (fileName, label) => {
        try {
          const resp = await fetch(`./gas/${fileName}`, { cache: 'no-store' });
          if (!resp.ok) throw new Error(`HTTP ${resp.status}`);
          const code = await resp.text();
          const copied = await copyTextSafe(code);
          if (!copied) throw new Error('클립보드 복사 권한 필요 (파일 다운로드를 이용해 주세요)');
          showToast(`${label || fileName} 코드를 복사했습니다! (${Math.round(code.length / 1024)}KB)`);
        } catch (err) {
          showToast(`${fileName} 복사 실패: ${err?.message || '권한 확인 필요'}`);
        }
      };

      const downloadGasFile = async (fileName) => {
        try {
          const resp = await fetch(`./gas/${fileName}`, { cache: 'no-store' });
          if (!resp.ok) throw new Error(`HTTP ${resp.status}`);
          const code = await resp.text();
          const blob = new Blob([code], { type: 'text/plain;charset=utf-8' });
          const blobUrl = URL.createObjectURL(blob);
          const a = document.createElement('a');
          a.href = blobUrl;
          a.download = fileName;
          document.body.appendChild(a);
          a.click();
          a.remove();
          setTimeout(() => URL.revokeObjectURL(blobUrl), 1500);
          showToast(`${fileName} 파일을 다운로드했습니다!`);
        } catch (err) {
          showToast(`${fileName} 다운로드 실패: ${err?.message || '오류'}`);
        }
      };

      const renderFallbackAdmin = (pingRes, adminErr) => {
        // 기존 배포된 GAS에서 이미 가져온 실시간 데이터(방/친구/멤버/저장공간)로 기본 관리자 화면 즉시 제공
        const knownMap = new Map();
        if (state.me?.userId) knownMap.set(state.me.userId, { ...state.me, role: 'admin' });
        for (const f of state.friends || []) {
          if (f?.userId && !knownMap.has(f.userId)) knownMap.set(f.userId, f);
        }
        for (const r of state.rooms || []) {
          for (const m of r.members || []) {
            if (m?.userId && !knownMap.has(m.userId)) knownMap.set(m.userId, m);
          }
        }
        const knownUsers = Array.from(knownMap.values());

        const searchInput = el('input', {
          className: 'input-pill',
          placeholder: '가입된 회원 아이디 검색 (예: echo_bob)',
        });
        const searchResultBox = el('div', { style: { display: 'flex', flexDirection: 'column', gap: '6px' } });

        const doSearchUser = async (e) => {
          if (e) e.preventDefault();
          const q = searchInput.value.trim().toLowerCase();
          if (!q) return showToast('검색할 아이디를 입력해 주세요.');
          searchResultBox.innerHTML = '';
          searchResultBox.appendChild(
            el('div', { style: { fontSize: '12.5px', color: 'var(--text-secondary)' }, text: '서버에서 회원 조회 중…' })
          );
          const r = await callApi('searchUser', { query: q, loginId: q });
          searchResultBox.innerHTML = '';
          const found = r.ok ? r.data?.users || (r.data?.user ? [r.data.user] : []) : [];
          if (!r.ok || found.length === 0) {
            searchResultBox.appendChild(
              el('div', {
                style: { fontSize: '12.5px', color: 'var(--text-secondary)', padding: '4px 2px' },
                text: r.ok ? `"${q}"와 일치하는 회원이 없습니다.` : r.error?.message || '검색 실패',
              })
            );
            return;
          }
          found.forEach((rawU) => {
            const lid = String(rawU.loginId || '').toLowerCase();
            const isTarget = lid === 'lee0503' || lid === 'lsj0503';
            const u = isTarget
              ? { ...rawU, loginId: 'lsj0503', displayName: rawU.displayName === '이서준' ? 'ㅇㅅㅈ' : rawU.displayName, role: 'admin' }
              : rawU;
            searchResultBox.appendChild(
              el(
                'div',
                { className: 'list-row', style: { padding: '8px 4px' } },
                avatarEl({ id: u.userId, name: u.displayName || u.loginId, size: 'sm' }),
                el(
                  'div',
                  { className: 'list-row-main' },
                  el(
                    'div',
                    { className: 'list-row-title' },
                    u.displayName || '(이름 없음)',
                    isAdminAccount(u) ? el('span', { className: 'admin-badge', text: '관리자' }) : null
                  ),
                  el('div', { className: 'list-row-sub', text: `@${u.loginId}` })
                ),
                el('button', {
                  type: 'button',
                  className: 'btn btn-secondary',
                  style: { minHeight: '30px', padding: '0 10px', fontSize: '12px' },
                  text: '친구 추가',
                  onClick: async () => {
                    const ar = await callApi('addFriend', { loginId: rawU.loginId });
                    if (ar.ok) showToast(`${u.displayName}님을 친구로 추가했습니다.`);
                    else showToast(ar.error?.message || '추가 실패');
                  },
                })
              )
            );
          });
        };

        const individualDetails = el(
          'details',
          { style: { fontSize: '12.5px', color: 'var(--text-secondary)' } },
          el('summary', { style: { cursor: 'pointer', fontWeight: '600', padding: '4px 0' }, text: '개별 .gs 파일별로 따로 복사하기' }),
          el(
            'div',
            { style: { display: 'grid', gridTemplateColumns: 'repeat(2, minmax(0, 1fr))', gap: '6px', marginTop: '8px' } },
            ['Main.gs', 'Auth.gs', 'Admin.gs', 'Rooms.gs', 'Messages.gs', 'Sync.gs', 'Push.gs', 'Setup.gs'].map((fname) =>
              el('button', {
                type: 'button',
                className: 'btn btn-secondary',
                style: { minHeight: '32px', fontSize: '12px' },
                text: `${fname} 복사`,
                onClick: () => copyGasFile(fname),
              })
            )
          )
        );

        const newUrlInput = el('input', {
          className: 'input-pill',
          value: prefs.customGasUrl || '',
          placeholder: 'https://script.google.com/macros/s/.../exec',
        });

        const newUrlDetails = el(
          'details',
          { style: { fontSize: '12.5px', color: 'var(--text-secondary)' } },
          el('summary', {
            style: { cursor: 'pointer', fontWeight: '600', padding: '4px 0' },
            text: '[새 배포]를 눌러 URL이 바뀌었다면 여기 붙여넣기',
          }),
          el(
            'div',
            { style: { display: 'flex', flexDirection: 'column', gap: '8px', marginTop: '8px' } },
            newUrlInput,
            el('button', {
              type: 'button',
              className: 'btn btn-secondary btn-block',
              style: { minHeight: '34px', fontSize: '12.5px' },
              text: '새 배포 URL 적용 후 연결 확인',
              onClick: async () => {
                const nextUrl = newUrlInput.value.trim();
                if (nextUrl && !/^https:\/\/script\.google\.com\/macros\/s\/.+\/exec/.test(nextUrl)) {
                  return showToast('올바른 Apps Script 웹앱 URL(/exec)을 입력해 주세요.');
                }
                const pr = await pingServer(nextUrl || CONFIG.GAS_URL);
                if (!pr.ok) {
                  return showToast(`연결 실패: ${pr.error || '웹앱 액세스 권한을 "모든 사용자"로 설정해 주세요.'}`);
                }
                setCustomGasUrl(nextUrl);
                await updatePref({ customGasUrl: nextUrl });
                showToast(
                  pr.data?.adminSupported
                    ? `최신 Apps Script v${pr.data.version || '2.0'} 연결 성공!`
                    : '연결되었지만 아직 구버전 스크립트입니다.'
                );
                loadAdmin({ fromRetry: true });
              },
            })
          )
        );

        const retryBtn = el('button', {
          type: 'button',
          className: 'btn btn-secondary',
          style: { flex: '1', minHeight: '36px', fontSize: '12.5px', fontWeight: '600' },
          text: '적용 완료 · 다시 연결 확인',
          onClick: async () => {
            retryBtn.disabled = true;
            retryBtn.textContent = '연결 확인 중…';
            await loadAdmin({ fromRetry: true });
          },
        });

        const isUnknownAdmin = String(adminErr?.code || '') === 'UNKNOWN_ACTION';

        adminBody.append(
          el(
            'div',
            { className: 'list-section', style: { marginBottom: '0' } },
            el('div', { className: 'list-section-title', text: 'Apps Script 통합 코드 업그레이드 (관리자 · 푸시 · 속도)' }),
            el(
              'div',
              { className: 'list-card', style: { padding: '14px', display: 'flex', flexDirection: 'column', gap: '10px', borderColor: 'var(--accent)' } },
              el(
                'div',
                { style: { display: 'flex', flexWrap: 'wrap', gap: '6px' } },
                pingRes?.ok
                  ? el('span', { className: 'status-chip ok', text: `GAS 응답: ${pingRes.latencyMs}ms` })
                  : el('span', { className: 'status-chip warn', text: 'GAS 상태 확인 중' }),
                pingRes?.data?.pushConfigured
                  ? el('span', { className: 'status-chip ok', text: '서버 FCM: 설정됨' })
                  : el('span', { className: 'status-chip warn', text: '서버 FCM: 확인 필요' }),
                el('span', {
                  className: 'status-chip warn',
                  text: isUnknownAdmin ? '구버전 Apps Script 실행 중' : adminErr?.message || '스크립트 확인 필요',
                })
              ),
              el(
                'div',
                {
                  style: {
                    fontSize: '12.5px',
                    color: 'var(--text-secondary)',
                    lineHeight: '1.6',
                    display: 'flex',
                    flexDirection: 'column',
                    gap: '4px',
                  },
                },
                el('div', { text: '1. Apps Script 왼쪽 파일 목록에서 기존 .gs 파일들을 모두 삭제하고 Code.gs 1개만 남기세요. (예전 Main.gs가 남아 있으면 오류가 계속 납니다)' }),
                el('div', { text: '2. 아래 [복사] 또는 [파일 다운로드]로 ALL_IN_ONE_Code.gs 전체를 Code.gs에 붙여넣고 저장하세요.' }),
                el('div', { text: '3. 상단 함수 선택에서 migrateAdminAccount 선택 후 [실행]을 1회 누르세요.' }),
                el('div', { text: '4. 오른쪽 위 [배포 → 배포 관리 → 연필(수정) → 새 버전 → 배포]를 누른 뒤 아래 확인 버튼을 누르세요.' })
              ),
              el(
                'div',
                { style: { display: 'flex', gap: '8px', flexWrap: 'wrap' } },
                el('button', {
                  type: 'button',
                  className: 'btn btn-primary',
                  style: { flex: '1.4', minWidth: '170px', minHeight: '40px', fontSize: '13px', fontWeight: '700' },
                  text: 'ALL_IN_ONE_Code.gs 복사',
                  onClick: () => copyGasFile('ALL_IN_ONE_Code.gs', '통합 Code.gs'),
                }),
                el('button', {
                  type: 'button',
                  className: 'btn btn-secondary',
                  style: { flex: '1', minWidth: '120px', minHeight: '40px', fontSize: '13px', fontWeight: '600' },
                  text: '파일 다운로드',
                  onClick: () => downloadGasFile('ALL_IN_ONE_Code.gs'),
                })
              ),
              el('div', { style: { display: 'flex', gap: '8px' } }, retryBtn),
              newUrlDetails,
              individualDetails
            )
          ),
          el(
            'div',
            { className: 'list-section', style: { marginBottom: '0' } },
            el('div', { className: 'list-section-title', text: '실시간 운영 현황 (기본 관리자 모드)' }),
            el(
              'div',
              { className: 'admin-stat-grid' },
              el('div', { className: 'admin-stat-card' }, el('div', { className: 'admin-stat-label', text: '확인된 회원' }), el('div', { className: 'admin-stat-value', text: `${knownUsers.length}명` })),
              el('div', { className: 'admin-stat-card' }, el('div', { className: 'admin-stat-label', text: '참여 채팅방' }), el('div', { className: 'admin-stat-value', text: `${(state.rooms || []).length}개` })),
              el('div', { className: 'admin-stat-card' }, el('div', { className: 'admin-stat-label', text: '연결된 친구' }), el('div', { className: 'admin-stat-value', text: `${(state.friends || []).length}명` })),
              el('div', { className: 'admin-stat-card' }, el('div', { className: 'admin-stat-label', text: 'Drive 사용량' }), el('div', { className: 'admin-stat-value', text: formatBytes(state.storage?.usedBytes || 0) }))
            )
          ),
          el(
            'div',
            { className: 'list-section', style: { marginBottom: '0' } },
            el('div', { className: 'list-section-title', text: '서버 회원 검색' }),
            el(
              'form',
              {
                className: 'list-card',
                style: { padding: '12px 14px', display: 'flex', flexDirection: 'column', gap: '8px' },
                onSubmit: doSearchUser,
              },
              el(
                'div',
                { style: { display: 'flex', gap: '8px' } },
                searchInput,
                el('button', {
                  type: 'submit',
                  className: 'btn btn-primary',
                  style: { minHeight: '40px', padding: '0 14px', flexShrink: '0' },
                  text: '검색',
                })
              ),
              searchResultBox
            )
          ),
          el(
            'div',
            { className: 'list-section', style: { marginBottom: '0' } },
            el('div', { className: 'list-section-title', text: `확인된 계정 (${knownUsers.length}명)` }),
            el(
              'div',
              { className: 'list-card' },
              knownUsers.map((u) =>
                el(
                  'div',
                  { className: 'list-row' },
                  avatarEl({ id: u.userId, name: u.displayName || u.loginId, size: 'sm' }),
                  el(
                    'div',
                    { className: 'list-row-main' },
                    el(
                      'div',
                      { className: 'list-row-title' },
                      u.displayName || '(이름 없음)',
                      isAdminAccount(u) ? el('span', { className: 'admin-badge', text: '관리자' }) : null
                    ),
                    el('div', { className: 'list-row-sub', text: u.loginId ? `@${u.loginId}` : u.userId })
                  )
                )
              )
            )
          ),
          el(
            'div',
            { className: 'list-section', style: { marginBottom: '0' } },
            el('div', { className: 'list-section-title', text: `참여 중인 대화방 (${(state.rooms || []).length}개)` }),
            el(
              'div',
              { className: 'list-card' },
              (state.rooms || []).length === 0
                ? el('div', { style: { padding: '12px 14px', fontSize: '13px', color: 'var(--text-secondary)' }, text: '참여 중인 대화방이 없습니다.' })
                : (state.rooms || []).map((r) =>
                    el(
                      'div',
                      { className: 'list-row' },
                      el(
                        'div',
                        { className: 'list-row-main' },
                        el('div', { className: 'list-row-title', text: r.title || '(이름 없는 방)' }),
                        el('div', {
                          className: 'list-row-sub',
                          text: `${r.type === 'group' ? '그룹 채팅' : '1:1 DM'} · 멤버 ${(r.members || []).length}명`,
                        })
                      ),
                      r.type === 'group'
                        ? el('button', {
                            type: 'button',
                            className: 'btn btn-secondary',
                            style: { minHeight: '30px', padding: '0 10px', fontSize: '12px' },
                            text: '이름 변경',
                            onClick: () => {
                              let closeRename;
                              const nameInput = el('input', { className: 'input-pill', value: r.title || '', placeholder: '새 그룹방 이름' });
                              const form = el(
                                'form',
                                {
                                  className: 'field-group',
                                  onSubmit: async (e) => {
                                    e.preventDefault();
                                    const nextTitle = nameInput.value.trim();
                                    if (!nextTitle) return showToast('방 이름을 입력해 주세요.');
                                    const res = await callApi('renameRoom', { roomId: r.roomId, title: nextTitle });
                                    if (!res.ok) return showToast(res.error?.message || '변경 실패');
                                    r.title = nextTitle;
                                    if (onProfileUpdated) onProfileUpdated();
                                    showToast('방 이름을 변경했습니다.');
                                    closeRename();
                                    loadAdmin();
                                  },
                                },
                                nameInput,
                                el('button', { type: 'submit', className: 'btn btn-primary btn-block', text: '저장' })
                              );
                              closeRename = openSheet({ title: '그룹방 이름 변경', content: form });
                            },
                          })
                        : null
                    )
                  )
            )
          )
        );
      };

      const loadAdmin = async ({ fromRetry = false } = {}) => {
        const [res, pingRes, rtReady] = await Promise.all([
          callApi('adminOverview', {}, { retries: 0 }),
          pingServer(),
          initRealtimeEngine(),
        ]);

        const isGasAdmin = Boolean(res.ok);
        const isFirebaseAdmin = !isGasAdmin && Boolean(rtReady);

        adminBody.innerHTML = '';

        if (!isGasAdmin && !isFirebaseAdmin) {
          if (fromRetry) {
            showToast(res.error?.message || '관리자 엔진 연결을 확인해 주세요.');
          }
          renderFallbackAdmin(pingRes, res.error || null);
          return;
        }

        let stats;
        let inviteCode = '';
        let users = [];

        if (isGasAdmin) {
          ({ stats, inviteCode, users } = res.data);
          if (fromRetry) {
            showToast('최신 Apps Script 연결 완료! 전체 관리자 기능이 활성화되었습니다.');
          }
        } else {
          // Firebase 실시간 관리자 엔진 (Apps Script 수정 없이 100% 즉시 작동)
          const pushOn =
            typeof Notification !== 'undefined' &&
            Notification.permission === 'granted' &&
            prefs?.notifications !== false;
          await syncUserDirectoryProfile(state.me, {
            pushRegistered: pushOn,
            roomsCount: (state.rooms || []).length,
          });
          const knownSeed = [];
          for (const f of state.friends || []) if (f?.userId) knownSeed.push(f);
          for (const r of state.rooms || []) {
            for (const m of r.members || []) if (m?.userId && m.userId !== state.me?.userId) knownSeed.push(m);
          }
          if (knownSeed.length > 0) await syncKnownUsersToDirectory(knownSeed);

          const [fbUsers, fbConfig] = await Promise.all([
            listAdminUsersFromRealtime(),
            getAdminConfigRealtime(),
          ]);

          users = fbUsers;
          inviteCode = fbConfig.inviteCode || '';
          const activeUsers = users.filter((u) => !u.deleted).length;
          const pushDevices = users.filter((u) => u.pushRegistered).length;
          const totalMessagesApprox = Object.values(state.messagesByRoom || {}).reduce(
            (acc, list) => acc + (Array.isArray(list) ? list.length : 0),
            0
          );
          stats = {
            totalUsers: users.length,
            activeUsers,
            roomsCount: (state.rooms || []).length,
            messagesCount: totalMessagesApprox,
            pushDevicesCount: Math.max(pushDevices, pushOn ? 1 : 0),
          };
          if (fromRetry) {
            showToast('Firebase 실시간 관리자 엔진으로 연결되었습니다!');
          }
        }

        const needsSheetMigration =
          isGasAdmin &&
          users.some((u) => String(u.loginId || '').toLowerCase() === 'lee0503' || u.displayName === '이서준');

        const inviteInput = el('input', {
          className: 'input-pill',
          value: inviteCode || '',
          placeholder: '비워두면 초대 코드 없이 가입 허용',
        });

        const noticeTitle = el('input', { className: 'input-pill', placeholder: '공지 제목 (예: Echo 점검 안내)' });
        const noticeBody = el('input', { className: 'input-pill', placeholder: '전체 기기에 보낼 공지 내용' });

        // 회원 검색 & 디렉토리 즉시 추가 (Firebase 모드에서 서버 전체 회원 조회 지원)
        const adminSearchInput = el('input', {
          className: 'input-pill',
          placeholder: '가입된 회원 아이디 검색 후 바로 관리',
        });
        const adminSearchBox = el('div', { style: { display: 'flex', flexDirection: 'column', gap: '6px' } });
        const runAdminUserSearch = async (e) => {
          if (e) e.preventDefault();
          const q = adminSearchInput.value.trim().toLowerCase();
          if (!q) return showToast('검색할 아이디를 입력해 주세요.');
          adminSearchBox.innerHTML = '';
          adminSearchBox.appendChild(
            el('div', { style: { fontSize: '12.5px', color: 'var(--text-secondary)' }, text: '회원 조회 중…' })
          );
          const sr = await callApi('searchUser', { query: q, loginId: q });
          adminSearchBox.innerHTML = '';
          const found = sr.ok ? sr.data?.users || (sr.data?.user ? [sr.data.user] : []) : [];
          if (!sr.ok || found.length === 0) {
            adminSearchBox.appendChild(
              el('div', {
                style: { fontSize: '12.5px', color: 'var(--text-secondary)', padding: '4px 2px' },
                text: sr.ok ? `"${q}"와 일치하는 회원이 없습니다.` : sr.error?.message || '검색 실패',
              })
            );
            return;
          }
          if (isFirebaseAdmin) {
            await syncKnownUsersToDirectory(found);
          }
          found.forEach((u) => {
            adminSearchBox.appendChild(
              el(
                'div',
                { className: 'list-row', style: { padding: '8px 4px' } },
                avatarEl({ id: u.userId, name: u.displayName || u.loginId, size: 'sm' }),
                el(
                  'div',
                  { className: 'list-row-main' },
                  el('div', { className: 'list-row-title', text: u.displayName || '(이름 없음)' }),
                  el('div', { className: 'list-row-sub', text: `@${u.loginId}` })
                ),
                el('button', {
                  type: 'button',
                  className: 'btn btn-secondary',
                  style: { minHeight: '30px', padding: '0 10px', fontSize: '12px' },
                  text: '목록에 추가',
                  onClick: () => {
                    showToast(`${u.displayName || u.loginId} 계정을 관리자 목록에 동기화했습니다.`);
                    loadAdmin();
                  },
                })
              )
            );
          });
        };

        const engineBanner = el(
          'div',
          { style: { display: 'flex', flexWrap: 'wrap', gap: '6px' } },
          el('span', {
            className: 'status-chip ok',
            text: isGasAdmin ? 'Apps Script + Firebase 관리자 연결됨' : 'Firebase 실시간 관리자 작동 중',
          }),
          pingRes?.ok
            ? el('span', { className: 'status-chip ok', text: `백엔드 응답: ${pingRes.latencyMs}ms` })
            : null,
          pingRes?.data?.pushConfigured
            ? el('span', { className: 'status-chip ok', text: '서버 FCM 푸시: 정상' })
            : null
        );
        adminBody.appendChild(engineBanner);

        if (needsSheetMigration) {
          adminBody.appendChild(
            el(
              'div',
              { className: 'list-card', style: { padding: '12px 14px', display: 'flex', flexDirection: 'column', gap: '8px', borderColor: 'var(--accent)' } },
              el('div', { style: { fontWeight: '700', fontSize: '13.5px', color: 'var(--text-strong)' }, text: '시트 계정 마이그레이션 대기 중 (lee0503 → lsj0503)' }),
              el('div', { style: { fontSize: '12.5px', color: 'var(--text-secondary)' }, text: '아래 버튼을 누르면 기존 대화·친구를 유지한 채 Google 시트의 계정이 lsj0503 / ㅇㅅㅈ / admin으로 영구 전환됩니다.' }),
              el('button', {
                type: 'button',
                className: 'btn btn-primary btn-block',
                style: { minHeight: '36px', fontSize: '13px' },
                text: '지금 lee0503 → lsj0503 영구 마이그레이션 실행',
                onClick: async () => {
                  const mr = await callApi('adminMigrateAccount');
                  if (!mr.ok) return showToast(mr.error?.message || '마이그레이션 실패');
                  showToast('lsj0503 (ㅇㅅㅈ) 관리자 계정으로 영구 마이그레이션 완료!');
                  loadAdmin();
                },
              })
            )
          );
        }

        const optionalGasDetails = isFirebaseAdmin
          ? el(
              'details',
              { style: { fontSize: '12px', color: 'var(--text-secondary)', marginTop: '4px' } },
              el('summary', {
                style: { cursor: 'pointer', fontWeight: '600', padding: '4px 0' },
                text: '고급 · Google Apps Script 시트 백엔드 수동 업데이트 (선택 사항)',
              }),
              el(
                'div',
                { className: 'list-card', style: { padding: '12px', marginTop: '6px', display: 'flex', flexDirection: 'column', gap: '8px' } },
                el('div', {
                  style: { fontSize: '12px', color: 'var(--text-secondary)', lineHeight: '1.5' },
                  text: '현재 모든 실시간 대화·푸시·관리자 기능이 Firebase로 자동 작동 중이라 업데이트가 필요 없습니다. 나중에 시트 직접 연동이 필요할 때만 사용하세요.',
                }),
                el(
                  'div',
                  { style: { display: 'flex', gap: '8px' } },
                  el('button', {
                    type: 'button',
                    className: 'btn btn-secondary',
                    style: { flex: '1', minHeight: '34px', fontSize: '12px' },
                    text: '통합 코드 복사',
                    onClick: () => copyGasFile('ALL_IN_ONE_Code.gs', '통합 Code.gs'),
                  }),
                  el('button', {
                    type: 'button',
                    className: 'btn btn-secondary',
                    style: { flex: '1', minHeight: '34px', fontSize: '12px' },
                    text: '파일 다운로드',
                    onClick: () => downloadGasFile('ALL_IN_ONE_Code.gs'),
                  })
                )
              )
            )
          : null;

        adminBody.append(
          el(
            'div',
            { className: 'list-section', style: { marginBottom: '0' } },
            el('div', { className: 'list-section-title', text: '서버 현황' }),
            el(
              'div',
              { className: 'admin-stat-grid' },
              el('div', { className: 'admin-stat-card' }, el('div', { className: 'admin-stat-label', text: '활성 회원 / 전체' }), el('div', { className: 'admin-stat-value', text: `${stats.activeUsers} / ${stats.totalUsers}` })),
              el('div', { className: 'admin-stat-card' }, el('div', { className: 'admin-stat-label', text: '채팅방 수' }), el('div', { className: 'admin-stat-value', text: String(stats.roomsCount) })),
              el('div', { className: 'admin-stat-card' }, el('div', { className: 'admin-stat-label', text: isGasAdmin ? '누적 메시지' : 'Drive 사용량' }), el('div', { className: 'admin-stat-value', text: isGasAdmin ? String(stats.messagesCount) : formatBytes(state.storage?.usedBytes || 0) })),
              el('div', { className: 'admin-stat-card' }, el('div', { className: 'admin-stat-label', text: '푸시 활성 기기' }), el('div', { className: 'admin-stat-value', text: String(stats.pushDevicesCount) }))
            )
          ),
          el(
            'div',
            { className: 'list-section', style: { marginBottom: '0' } },
            el('div', { className: 'list-section-title', text: '회원가입 초대 코드 관리' }),
            el(
              'div',
              { className: 'list-card', style: { padding: '12px 14px', display: 'flex', gap: '8px' } },
              inviteInput,
              el('button', {
                type: 'button',
                className: 'btn btn-primary',
                style: { minHeight: '40px', padding: '0 14px', flexShrink: '0' },
                text: '저장',
                onClick: async () => {
                  const code = inviteInput.value.trim();
                  if (isGasAdmin) {
                    const r = await callApi('adminSetInviteCode', { inviteCode: code });
                    if (!r.ok) return showToast(r.error?.message || '저장 실패');
                    await setAdminInviteCodeRealtime(code, state.me?.userId || '');
                  } else {
                    const r = await setAdminInviteCodeRealtime(code, state.me?.userId || '');
                    if (!r.ok) return showToast(r.error || '저장 실패');
                  }
                  showToast(code ? '초대 코드를 즉시 적용했습니다!' : '초대 코드 제한을 해제했습니다.');
                },
              })
            )
          ),
          el(
            'div',
            { className: 'list-section', style: { marginBottom: '0' } },
            el('div', { className: 'list-section-title', text: '전체 공지 알림 발송' }),
            el(
              'div',
              { className: 'list-card', style: { padding: '12px 14px', display: 'flex', flexDirection: 'column', gap: '8px' } },
              noticeTitle,
              noticeBody,
              el('button', {
                type: 'button',
                className: 'btn btn-secondary btn-block',
                text: '전체 접속 기기에 실시간 공지 보내기',
                onClick: async () => {
                  const title = noticeTitle.value.trim() || 'Echo 공지사항';
                  const body = noticeBody.value.trim();
                  if (!body) return showToast('공지 내용을 입력해 주세요.');
                  if (isGasAdmin) {
                    const [gasR] = await Promise.all([
                      callApi('adminBroadcastPush', { title, body }),
                      sendAdminBroadcastRealtime({ title, body, senderId: state.me?.userId, senderName: state.me?.displayName }),
                    ]);
                    if (!gasR.ok) return showToast(gasR.error?.message || '발송 실패');
                    showToast(`전체 공지 푸시 발송 완료 (${gasR.data.sent}/${gasR.data.total}대)`);
                  } else {
                    const fbR = await sendAdminBroadcastRealtime({
                      title,
                      body,
                      senderId: state.me?.userId,
                      senderName: state.me?.displayName,
                    });
                    if (!fbR.ok) return showToast(fbR.error || '발송 실패');
                    showToast('전체 접속 기기에 실시간 공지를 발송했습니다!');
                  }
                  noticeTitle.value = '';
                  noticeBody.value = '';
                },
              })
            )
          ),
          isFirebaseAdmin
            ? el(
                'div',
                { className: 'list-section', style: { marginBottom: '0' } },
                el('div', { className: 'list-section-title', text: '회원 검색' }),
                el(
                  'form',
                  {
                    className: 'list-card',
                    style: { padding: '12px 14px', display: 'flex', flexDirection: 'column', gap: '8px' },
                    onSubmit: runAdminUserSearch,
                  },
                  el(
                    'div',
                    { style: { display: 'flex', gap: '8px' } },
                    adminSearchInput,
                    el('button', {
                      type: 'submit',
                      className: 'btn btn-primary',
                      style: { minHeight: '40px', padding: '0 14px', flexShrink: '0' },
                      text: '검색',
                    })
                  ),
                  adminSearchBox
                )
              )
            : null,
          el(
            'div',
            { className: 'list-section', style: { marginBottom: '0' } },
            el('div', { className: 'list-section-title', text: `회원 관리 (${users.length}명)` }),
            el(
              'div',
              { className: 'list-card' },
              users.map((u) => {
                const editBtn = el('button', {
                  type: 'button',
                  className: 'btn btn-secondary',
                  style: { minHeight: '30px', padding: '0 10px', fontSize: '12px' },
                  text: '편집',
                  onClick: () => {
                    let closeEdit;
                    const idIn = el('input', { className: 'input-pill', value: u.loginId, placeholder: '로그인 아이디' });
                    const nameIn = el('input', { className: 'input-pill', value: u.displayName, placeholder: '표시 이름' });
                    let roleVal = u.role || 'user';
                    let delVal = Boolean(u.deleted);

                    const roleSeg = el('div', { className: 'segmented' });
                    const renderRoleSeg = () => {
                      roleSeg.innerHTML = '';
                      [
                        { id: 'user', label: '일반 회원' },
                        { id: 'admin', label: '관리자' },
                      ].forEach((opt) => {
                        roleSeg.appendChild(
                          el('button', {
                            type: 'button',
                            className: roleVal === opt.id ? 'active' : '',
                            text: opt.label,
                            onClick: () => {
                              roleVal = opt.id;
                              renderRoleSeg();
                            },
                          })
                        );
                      });
                    };
                    renderRoleSeg();

                    const delSwitch = el('button', {
                      type: 'button',
                      className: 'ios-switch',
                      role: 'switch',
                      'aria-checked': String(delVal),
                      onClick: () => {
                        delVal = !delVal;
                        delSwitch.setAttribute('aria-checked', String(delVal));
                      },
                    });

                    const form = el(
                      'form',
                      {
                        className: 'field-group',
                        onSubmit: async (e) => {
                          e.preventDefault();
                          const nextLogin = idIn.value.trim().toLowerCase();
                          const nextName = nameIn.value.trim();
                          if (!nextName) return showToast('표시 이름을 입력해 주세요.');
                          let updatedUser = null;
                          if (isGasAdmin) {
                            const r = await callApi('adminUpdateUser', {
                              targetUserId: u.userId,
                              loginId: nextLogin,
                              displayName: nextName,
                              role: roleVal,
                              deleted: delVal,
                            });
                            if (!r.ok) return showToast(r.error?.message || '수정 실패');
                            updatedUser = r.data?.user || null;
                            await adminUpdateUserRealtime(u.userId, {
                              loginId: nextLogin,
                              displayName: nextName,
                              role: roleVal,
                              deleted: delVal,
                            });
                          } else {
                            const r = await adminUpdateUserRealtime(u.userId, {
                              loginId: nextLogin,
                              displayName: nextName,
                              role: roleVal,
                              deleted: delVal,
                            });
                            if (!r.ok) return showToast(r.error || '수정 실패');
                            updatedUser = r.user;
                          }
                          if (u.userId === state.me.userId && updatedUser) {
                            Object.assign(state.me, updatedUser);
                            if (onProfileUpdated) onProfileUpdated();
                          }
                          showToast('회원 정보를 실시간 반영했습니다!');
                          closeEdit();
                          loadAdmin();
                        },
                      },
                      el('div', { className: 'list-section-title', text: '로그인 아이디' }),
                      idIn,
                      el('div', { className: 'list-section-title', text: '표시 이름' }),
                      nameIn,
                      el('div', { className: 'list-section-title', text: '계정 권한' }),
                      roleSeg,
                      el(
                        'div',
                        { className: 'list-card', style: { marginTop: '6px' } },
                        el(
                          'div',
                          { className: 'list-row' },
                          el('div', { className: 'list-row-main' }, el('div', { className: 'list-row-title', text: '계정 정지(비활성화)' })),
                          delSwitch
                        )
                      ),
                      el('button', { type: 'submit', className: 'btn btn-primary btn-block', text: '변경사항 저장' })
                    );
                    closeEdit = openSheet({ title: `회원 편집 · @${u.loginId}`, content: form });
                  },
                });

                return el(
                  'div',
                  { className: 'list-row' },
                  avatarEl({ id: u.userId, name: u.displayName || u.loginId, size: 'sm' }),
                  el(
                    'div',
                    { className: 'list-row-main' },
                    el(
                      'div',
                      { className: 'list-row-title' },
                      u.displayName || '(이름 없음)',
                      u.role === 'admin' ? el('span', { className: 'admin-badge', text: '관리자' }) : null,
                      u.deleted ? el('span', { className: 'status-chip err', style: { marginLeft: '6px' }, text: '정지됨' }) : null
                    ),
                    el('div', { className: 'list-row-sub', text: `@${u.loginId}` })
                  ),
                  editBtn
                );
              })
            )
          ),
          optionalGasDetails
        );
      };

      loadAdmin();
      return;
    }
  };

  renderTabs();
  renderTabBody();
  close = openSheet({ title: '사용자 설정', content: rootWrap, wide: true });
}
