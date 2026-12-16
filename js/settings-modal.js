/**
 * Echo 사용자 설정 모달
 * - 5개 기본 탭(내 프로필 / 화면·디자인 / 채팅·입력 / 알림·동기화 / 데이터·앱) + 관리자 탭(관리자 전용)
 * - 깔끔한 UI 격리: 데이터베이스 내부 상태나 구버전 스크립트 안내를 노출하지 않습니다.
 */
import { callApi, getBackendModeSync } from './api.js';
import { savePrefs, resetPrefs, clearMessageCaches } from './store.js';
import { el, icon, avatarEl, openSheet, showToast, playChime, vibrateDevice } from './ui/dom.js';
import { compressAvatarImage } from './upload.js';
import { openImageEditorModal } from './file-tools.js';
import {
  requestNotificationPermission,
  disablePushNotifications,
  sendDelayedLocalTest,
  showInstantOsNotification,
  syncPrefsToSw,
  canInstallPwa,
  promptPwaInstall,
  openAppInstallSheet,
  isStandalonePwa,
  isAndroidDevice,
  isIosOrIpad,
} from './push.js';
import {
  listAdminUsersFromRealtime,
  getAdminConfigRealtime,
  adminUpdateUserRealtime,
  setAdminInviteCodeRealtime,
  sendAdminBroadcastRealtime,
  syncUserDirectoryProfile,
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
  { id: 'notify', label: '알림' },
  { id: 'data', label: '데이터·앱' },
];

function isAdminAccount(me) {
  if (!me) return false;
  if (me.role === 'admin') return true;
  const id = String(me.loginId || '').toLowerCase();
  return id === 'lsj0503' || id === 'lee0503';
}

let lastActiveTab = 'profile';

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
  onLogout,
  initialTab,
}) {
  let activeTab = initialTab || lastActiveTab;
  if (activeTab === 'admin' && !isAdminAccount(state.me)) {
    activeTab = 'profile';
  }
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
      const currentAvatar = state.me?.avatarUrl || state.me?.avatarFileId || '';
      const nameInput = el('input', {
        className: 'input-pill',
        value: state.me?.displayName || '',
        placeholder: '표시할 닉네임 (1~30자)',
      });
      const statusInput = el('input', {
        className: 'input-pill',
        value: state.me?.statusMessage || '',
        placeholder: '상태 메시지 (예: 집중하는 중)',
      });

      const saveAvatarDataUrl = async (dataUrl) => {
        const res = await callApi('updateProfile', { avatarUrl: dataUrl, avatarFileId: dataUrl });
        if (!res.ok) {
          showToast(res.error?.message || '프로필 사진 저장 실패');
          return;
        }
        state.me = {
          ...state.me,
          ...(res.data?.user || {}),
          avatarUrl: dataUrl,
          avatarFileId: dataUrl,
        };
        syncUserDirectoryProfile(state.me).catch(() => {});
        if (onProfileUpdated) onProfileUpdated();
        showToast(dataUrl ? '프로필 사진을 변경했어요!' : '기본 프로필로 변경했어요.');
        renderTabBody(false);
      };

      const avatarFileInput = el('input', {
        type: 'file',
        accept: 'image/*',
        style: { display: 'none' },
        onChange: async (e) => {
          const file = e.target.files?.[0];
          avatarFileInput.value = '';
          if (!file) return;
          try {
            const dataUrl = await compressAvatarImage(file, 256);
            await saveAvatarDataUrl(dataUrl);
          } catch {
            showToast('이미지를 불러오지 못했습니다.');
          }
        },
      });

      const avatarEditInput = el('input', {
        type: 'file',
        accept: 'image/*',
        style: { display: 'none' },
        onChange: (e) => {
          const file = e.target.files?.[0];
          avatarEditInput.value = '';
          if (!file) return;
          openImageEditorModal({
            fileOrSrc: file,
            fileName: 'profile-avatar.webp',
            confirmLabel: '프로필 사진으로 적용',
            onConfirm: async (editedFile) => {
              try {
                const dataUrl = await compressAvatarImage(editedFile, 256);
                await saveAvatarDataUrl(dataUrl);
              } catch {
                showToast('편집한 이미지를 적용하지 못했습니다.');
              }
            },
          });
        },
      });

      bodyWrap.append(
        avatarFileInput,
        avatarEditInput,
        el(
          'div',
          { className: 'list-section' },
          el('div', { className: 'list-section-title', text: '내 계정 · 프로필 사진' }),
          el(
            'div',
            { className: 'list-card' },
            el(
              'div',
              { className: 'profile-avatar-picker' },
              el(
                'button',
                {
                  type: 'button',
                  className: 'profile-avatar-btn',
                  title: '프로필 사진 변경',
                  onClick: () => avatarFileInput.click(),
                },
                avatarEl({
                  id: state.me.userId,
                  name: state.me.displayName,
                  avatarUrl: currentAvatar,
                  size: 'lg',
                  presence: 'online',
                }),
                el('span', { className: 'profile-avatar-cam' }, icon('camera', 'icon icon-sm'))
              ),
              el(
                'div',
                { className: 'list-row-main' },
                el(
                  'div',
                  { className: 'list-row-title' },
                  state.me.displayName,
                  isAdminAccount(state.me) ? el('span', { className: 'user-role-tag', text: '· 관리자' }) : null
                ),
                el('div', { className: 'list-row-sub', text: `@${state.me.loginId}` }),
                el(
                  'div',
                  { style: { display: 'flex', flexWrap: 'wrap', gap: '6px', marginTop: '8px' } },
                  el('button', {
                    type: 'button',
                    className: 'btn btn-primary',
                    style: { minHeight: '30px', padding: '0 10px', fontSize: '12px' },
                    text: '사진 선택',
                    onClick: () => avatarFileInput.click(),
                  }),
                  el('button', {
                    type: 'button',
                    className: 'btn btn-secondary',
                    style: { minHeight: '30px', padding: '0 10px', fontSize: '12px' },
                    text: '편집 후 적용',
                    onClick: () => {
                      if (currentAvatar) {
                        openImageEditorModal({
                          fileOrSrc: currentAvatar,
                          fileName: 'profile-avatar.webp',
                          confirmLabel: '프로필 사진으로 적용',
                          onConfirm: async (editedFile) => {
                            const dataUrl = await compressAvatarImage(editedFile, 256);
                            await saveAvatarDataUrl(dataUrl);
                          },
                        });
                      } else {
                        avatarEditInput.click();
                      }
                    },
                  }),
                  currentAvatar
                    ? el('button', {
                        type: 'button',
                        className: 'btn btn-secondary',
                        style: { minHeight: '30px', padding: '0 10px', fontSize: '12px', color: 'var(--danger)' },
                        text: '삭제',
                        onClick: () => saveAvatarDataUrl(''),
                      })
                    : null,
                  el('button', {
                    type: 'button',
                    className: 'btn btn-secondary',
                    style: { minHeight: '30px', padding: '0 10px', fontSize: '12px' },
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
              style: { padding: '14px', display: 'flex', flexDirection: 'column', gap: '10px' },
              onSubmit: async (e) => {
                e.preventDefault();
                const displayName = nameInput.value.trim();
                const statusMessage = statusInput.value.trim();
                if (!displayName) return showToast('닉네임을 입력해 주세요.');
                const res = await callApi('updateProfile', { displayName, statusMessage });
                if (!res.ok) return showToast(res.error?.message || '프로필 수정 실패');
                state.me = { ...state.me, ...(res.data?.user || { displayName, statusMessage }) };
                syncUserDirectoryProfile(state.me).catch(() => {});
                if (onProfileUpdated) onProfileUpdated();
                showToast('프로필을 저장했습니다!');
                renderTabBody(false);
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
          el('div', { className: 'list-section-title', text: '세션' }),
          el('button', {
            type: 'button',
            className: 'btn btn-danger btn-block',
            text: '로그아웃',
            onClick: async () => {
              close();
              if (onLogout) await onLogout();
            },
          })
        )
      );
      return;
    }

    if (activeTab === 'display') {
      const swatchRow = el(
        'div',
        { className: 'accent-swatches' },
        ACCENT_PRESETS.map((a) =>
          el('button', {
            type: 'button',
            className: `accent-swatch ${(prefs.accentColor || 'blurple') === a.id ? 'active' : ''}`,
            style: { background: a.hex },
            title: a.label,
            'aria-label': `강조 색상 ${a.label}`,
            onClick: () => updatePref({ accentColor: a.id }),
          })
        )
      );

      bodyWrap.append(
        el(
          'div',
          { className: 'list-section' },
          el('div', { className: 'list-section-title', text: '인터페이스 스타일' }),
          makeSegmented(
            [
              { id: 'discord', label: '디스코드 스타일' },
              { id: 'apple', label: '애플 iOS 스타일' },
            ],
            prefs.uiStyle || 'discord',
            (id) => updatePref({ uiStyle: id }, { rebuildLayout: true })
          )
        ),
        el(
          'div',
          { className: 'list-section' },
          el('div', { className: 'list-section-title', text: '테마' }),
          makeSegmented(
            [
              { id: 'light', label: '라이트' },
              { id: 'dark', label: '다크' },
              { id: 'auto', label: '시스템' },
            ],
            prefs.theme === 'system' ? 'auto' : prefs.theme || 'light',
            (id) => updatePref({ theme: id })
          )
        ),
        el(
          'div',
          { className: 'list-section' },
          el('div', { className: 'list-section-title', text: '강조 색상' }),
          el('div', { className: 'list-card', style: { padding: '14px' } }, swatchRow)
        ),
        (() => {
          const currentPct = Number(
            prefs.fontSizePct ||
              (prefs.fontScale === 'small'
                ? 90
                : prefs.fontScale === 'large'
                  ? 112
                  : prefs.fontScale === 'xlarge'
                    ? 125
                    : 100)
          );
          const pctLabel = el('span', {
            className: 'tabular-nums',
            style: { fontSize: '12.5px', fontWeight: '700', color: 'var(--accent)', minWidth: '42px', textAlign: 'right' },
            text: `${currentPct}%`,
          });
          const previewBubble = el('div', {
            className: 'font-preview-bubble',
            text: '안녕하세요! Echo 대화 글자 크기 미리보기예요.',
          });
          const slider = el('input', {
            type: 'range',
            className: 'echo-range',
            min: '85',
            max: '140',
            step: '5',
            value: String(currentPct),
            onInput: (e) => {
              const v = Number(e.target.value);
              pctLabel.textContent = `${v}%`;
              document.documentElement.style.setProperty('--font-scale', (v / 100).toFixed(2));
            },
            onChange: (e) => {
              const v = Number(e.target.value);
              const scaleKey = v <= 92 ? 'small' : v >= 122 ? 'xlarge' : v >= 108 ? 'large' : 'medium';
              updatePref({ fontSizePct: v, fontScale: scaleKey }, { patchChatPrefs: true });
            },
          });

          return el(
            'div',
            { className: 'list-section' },
            el('div', { className: 'list-section-title', text: '글자 크기' }),
            el(
              'div',
              { className: 'font-preview-box' },
              previewBubble,
              el(
                'div',
                { className: 'font-slider-row' },
                el('span', { style: { fontSize: '12px', color: 'var(--text-secondary)' }, text: '가' }),
                slider,
                el('span', { style: { fontSize: '18px', fontWeight: '700', color: 'var(--text-strong)' }, text: '가' }),
                pctLabel
              ),
              makeSegmented(
                [
                  { id: '90', label: '작게' },
                  { id: '100', label: '보통' },
                  { id: '112', label: '크게' },
                  { id: '125', label: '아주 크게' },
                ],
                String(currentPct),
                (id) => {
                  const v = Number(id);
                  const scaleKey = v <= 92 ? 'small' : v >= 122 ? 'xlarge' : v >= 108 ? 'large' : 'medium';
                  updatePref({ fontSizePct: v, fontScale: scaleKey }, { patchChatPrefs: true });
                }
              )
            )
          );
        })(),
        el(
          'div',
          { className: 'list-section' },
          el('div', { className: 'list-section-title', text: '메시지 간격' }),
          makeSegmented(
            [
              { id: 'compact', label: '좁게' },
              { id: 'normal', label: '보통' },
              { id: 'comfortable', label: '넓게' },
            ],
            prefs.density || 'normal',
            (id) => updatePref({ density: id })
          )
        ),
        el(
          'div',
          { className: 'list-section' },
          el('div', { className: 'list-section-title', text: '모션' }),
          el(
            'div',
            { className: 'list-card' },
            makeSwitchRow({
              title: '부드러운 애니메이션 사용',
              sub: '화면 전환과 메시지 등장 모션을 켜거나 줄입니다',
              checked: !prefs.reducedMotion,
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
          el('div', { className: 'list-section-title', text: '입력 및 표시' }),
          el(
            'div',
            { className: 'list-card' },
            makeSwitchRow({
              title: 'Enter 키로 바로 전송',
              sub: '끄면 Shift+Enter 없이 줄바꿈, 버튼으로 전송합니다',
              checked: prefs.enterToSend !== false,
              onToggle: () => updatePref({ enterToSend: prefs.enterToSend === false }, { patchChatPrefs: true }),
            }),
            makeSwitchRow({
              title: '이모지 단독 크게 표시',
              sub: '이모지만 보낼 때 말풍선 대신 크게 보여줍니다',
              checked: prefs.largeEmoji !== false,
              onToggle: () => updatePref({ largeEmoji: prefs.largeEmoji === false }, { patchChatPrefs: true }),
            }),
            makeSwitchRow({
              title: '읽음 확인 보내기',
              sub: '끄면 내가 메시지를 읽어도 상대방에게 표시되지 않습니다',
              checked: prefs.sendReadReceipts !== false,
              onToggle: () => updatePref({ sendReadReceipts: prefs.sendReadReceipts === false }),
            })
          )
        ),
        el(
          'div',
          { className: 'list-section' },
          el('div', { className: 'list-section-title', text: '시간 표기 형식' }),
          makeSegmented(
            [
              { id: '12h', label: '12시간제 (오후 3:20)' },
              { id: '24h', label: '24시간제 (15:20)' },
            ],
            prefs.timeFormat || '12h',
            (id) => updatePref({ timeFormat: id }, { patchChatPrefs: true })
          )
        )
      );
      return;
    }

    if (activeTab === 'notify') {
      const perm = typeof Notification !== 'undefined' ? Notification.permission : 'unsupported';
      const permLabel =
        perm === 'granted' ? '허용됨' : perm === 'denied' ? '차단됨' : perm === 'default' ? '설정 전' : '미지원';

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

      const sections = [
        el(
          'div',
          { className: 'list-section' },
          el('div', { className: 'list-section-title', text: '푸시 알림' }),
          el(
            'div',
            { className: 'list-card' },
            makeSwitchRow({
              title: '새 메시지 알림 받기',
              sub: `브라우저 알림 권한: ${permLabel}`,
              checked: Boolean(prefs.notifications && perm === 'granted'),
              onToggle: async () => {
                if (prefs.notifications && perm === 'granted') {
                  await disablePushNotifications();
                  await updatePref({ notifications: false, notificationsUserDisabled: true });
                } else {
                  const res = await requestNotificationPermission();
                  if (res === 'granted') {
                    await updatePref({ notifications: true, notificationsUserDisabled: false });
                  }
                }
              },
            }),
            makeSwitchRow({
              title: '알림 미리보기 숨기기',
              sub: '잠금화면에서 메시지 내용을 숨기고 "새 메시지"로 표시합니다',
              checked: Boolean(prefs.hidePreview),
              onToggle: () => updatePref({ hidePreview: !prefs.hidePreview }),
            }),
            makeSwitchRow({
              title: '알림음 재생',
              sub: '대화 수신 시 부드러운 사운드를 재생합니다',
              checked: prefs.sound !== false,
              onToggle: () => updatePref({ sound: prefs.sound === false }),
            }),
            makeSwitchRow({
              title: '진동 알림',
              sub: '모바일 기기에서 새 메시지 수신 시 진동합니다',
              checked: prefs.vibration !== false,
              onToggle: () => updatePref({ vibration: prefs.vibration === false }),
            })
          )
        ),
        el(
          'div',
          { className: 'list-section' },
          el('div', { className: 'list-section-title', text: '알림음 스타일' }),
          makeSegmented(
            [
              { id: 'chime', label: '차임' },
              { id: 'pop', label: '팝' },
              { id: 'bell', label: '벨' },
            ],
            prefs.soundStyle || 'chime',
            async (id) => {
              await updatePref({ soundStyle: id });
              playChime(id);
            }
          )
        ),
        el(
          'div',
          { className: 'list-section' },
          el('div', { className: 'list-section-title', text: '방해 금지 시간' }),
          el(
            'div',
            { className: 'list-card' },
            makeSwitchRow({
              title: '방해 금지 시간 사용',
              sub: '설정한 시간 동안 알림음과 진동을 끕니다',
              checked: Boolean(prefs.quietHoursEnabled),
              onToggle: () => updatePref({ quietHoursEnabled: !prefs.quietHoursEnabled }),
            }),
            prefs.quietHoursEnabled
              ? el(
                  'div',
                  { className: 'list-row' },
                  el('div', { className: 'list-row-main', text: '적용 시간' }),
                  el('div', { className: 'time-range-row' }, quietStart, el('span', { text: '~' }), quietEnd)
                )
              : null
          )
        ),
        el(
          'div',
          { className: 'list-section' },
          el('div', { className: 'list-section-title', text: '알림 테스트' }),
          el(
            'div',
            { style: { display: 'flex', gap: '8px' } },
            el('button', {
              type: 'button',
              className: 'btn btn-secondary',
              style: { flex: '1' },
              text: '즉시 테스트 알림',
              onClick: async () => {
                if (prefs.sound !== false) playChime(prefs.soundStyle || 'chime');
                if (prefs.vibration !== false) vibrateDevice([90, 40, 90]);
                const shown = await showInstantOsNotification({
                  title: 'Echo 알림 테스트',
                  body: '실시간 알림이 즉시 정상 작동하고 있습니다!',
                });
                callApi('testPush', {}, { retries: 0 }).catch(() => {});
                showToast(shown ? '즉시 알림을 표시했습니다!' : '테스트 알림을 보냈습니다');
              },
            }),
            el('button', {
              type: 'button',
              className: 'btn btn-secondary',
              style: { flex: '1' },
              text: '3초 뒤 백그라운드 테스트',
              onClick: () => sendDelayedLocalTest(3000),
            })
          )
        ),
      ];

      if (!isStandalonePwa()) {
        sections.push(
          el(
            'div',
            { className: 'list-section' },
            el('div', {
              className: 'list-section-title',
              text: isAndroidDevice() ? '안드로이드 앱 설치' : '홈 화면 앱 설치',
            }),
            el(
              'div',
              { className: 'list-card' },
              el(
                'div',
                { className: 'list-row' },
                el(
                  'div',
                  { className: 'list-row-main' },
                  el('div', { className: 'list-row-title', text: 'Echo를 홈 화면 앱으로 설치' }),
                  el('div', {
                    className: 'list-row-sub',
                    text: '바탕화면 아이콘으로 실행하면 알림과 화면이 더 빠르고 깔끔합니다',
                  })
                ),
                el('button', {
                  type: 'button',
                  className: 'btn btn-primary',
                  style: { minHeight: '34px', padding: '0 12px', fontSize: '12.5px', flexShrink: '0' },
                  text: canInstallPwa() ? '바로 설치' : '설치 안내',
                  onClick: async () => {
                    if (canInstallPwa()) {
                      const ok = await promptPwaInstall();
                      if (!ok) openAppInstallSheet();
                    } else {
                      openAppInstallSheet();
                    }
                  },
                })
              )
            )
          )
        );
      }

      bodyWrap.append(...sections.filter(Boolean));
      return;
    }

    if (activeTab === 'data') {
      const installCard = !isStandalonePwa()
        ? el(
            'div',
            { className: 'list-section' },
            el('div', {
              className: 'list-section-title',
              text: isAndroidDevice() ? '안드로이드 · 앱 설치' : isIosOrIpad() ? 'iOS · 홈 화면 설치' : '앱 설치',
            }),
            el(
              'div',
              { className: 'list-card' },
              el(
                'div',
                { className: 'list-row' },
                el(
                  'div',
                  { className: 'list-row-main' },
                  el('div', { className: 'list-row-title', text: 'Echo 앱 설치하기' }),
                  el('div', {
                    className: 'list-row-sub',
                    text: canInstallPwa()
                      ? '버튼 한 번으로 바탕화면에 Echo 아이콘을 추가합니다'
                      : '바탕화면에 Echo 아이콘을 추가하는 방법을 안내합니다',
                  })
                ),
                el('button', {
                  type: 'button',
                  className: 'btn btn-primary',
                  style: { minHeight: '34px', padding: '0 12px', fontSize: '12.5px', flexShrink: '0' },
                  text: canInstallPwa() ? '설치하기' : '설치 메뉴',
                  onClick: async () => {
                    if (canInstallPwa()) {
                      const ok = await promptPwaInstall();
                      if (!ok) openAppInstallSheet();
                    } else {
                      openAppInstallSheet();
                    }
                  },
                })
              )
            )
          )
        : null;

      bodyWrap.append(
        installCard,
        el(
          'div',
          { className: 'list-section' },
          el('div', { className: 'list-section-title', text: '기기 저장 데이터' }),
          el(
            'div',
            { className: 'list-card' },
            el(
              'div',
              { className: 'list-row' },
              el(
                'div',
                { className: 'list-row-main' },
                el('div', { className: 'list-row-title', text: '로컬 대화 캐시 비우기' }),
                el('div', { className: 'list-row-sub', text: '이 기기에 임시 저장된 대화 미리보기만 지웁니다' })
              ),
              el('button', {
                type: 'button',
                className: 'btn btn-secondary',
                style: { minHeight: '34px', padding: '0 12px', fontSize: '12.5px' },
                text: '비우기',
                onClick: async () => {
                  await clearMessageCaches();
                  showToast('로컬 캐시를 비웠습니다.');
                },
              })
            ),
            el(
              'div',
              { className: 'list-row' },
              el(
                'div',
                { className: 'list-row-main' },
                el('div', { className: 'list-row-title', text: '화면·알림 설정 초기화' }),
                el('div', { className: 'list-row-sub', text: '테마와 글자 크기 등을 기본값으로 되돌립니다' })
              ),
              el('button', {
                type: 'button',
                className: 'btn btn-secondary',
                style: { minHeight: '34px', padding: '0 12px', fontSize: '12.5px' },
                text: '초기화',
                onClick: async () => {
                  const next = await resetPrefs();
                  syncPrefsToSw(next);
                  if (onPrefsUpdated) onPrefsUpdated(next, { rebuildLayout: true });
                  showToast('설정을 기본값으로 되돌렸습니다.');
                  renderTabBody(false);
                },
              })
            )
          )
        )
      );
      return;
    }

    if (activeTab === 'admin' && isAdminAccount(state.me)) {
      const container = el('div', { className: 'admin-panel-root' });
      container.appendChild(
        el('div', {
          style: { padding: '24px 0', textAlign: 'center', fontSize: '13.5px', color: 'var(--text-secondary)' },
          text: '운영 현황을 불러오는 중…',
        })
      );
      bodyWrap.appendChild(container);

      const loadAdmin = async () => {
        const isCloudSql = getBackendModeSync() === 'cloudsql';
        let data = null;
        let errorMsg = '';

        if (isCloudSql) {
          const res = await callApi('adminOverview');
          if (res.ok && res.data) {
            data = res.data;
          } else {
            errorMsg = res.error?.message || '관리자 데이터를 불러오지 못했습니다.';
          }
        } else {
          // GitHub Pages(정적 호스팅) 모드: Cloud Firestore 실시간 관리자 디렉토리 + 현재 상태 병합
          try {
            await syncUserDirectoryProfile(state.me, { roomsCount: (state.rooms || []).length }).catch(() => {});
            const [rtUsers, cfg] = await Promise.all([
              listAdminUsersFromRealtime().catch(() => []),
              getAdminConfigRealtime().catch(() => ({ inviteCode: '' })),
            ]);

            const byId = new Map();
            const upsert = (u) => {
              if (!u?.userId) return;
              const key = String(u.userId);
              const prev = byId.get(key) || {};
              byId.set(key, {
                userId: key,
                loginId: u.loginId || prev.loginId || '',
                displayName: u.displayName || prev.displayName || '사용자',
                role: u.role || prev.role || 'member',
                deleted: Boolean(u.deleted ?? prev.deleted),
                pushRegistered: Boolean(u.pushRegistered ?? prev.pushRegistered),
              });
            };
            upsert(state.me);
            for (const f of state.friends || []) upsert(f);
            for (const r of state.rooms || []) {
              for (const m of r.members || []) upsert(m);
            }
            for (const u of rtUsers || []) upsert(u);

            const mergedUsers = Array.from(byId.values()).sort((a, b) => {
              if (a.role === 'admin' && b.role !== 'admin') return -1;
              if (a.role !== 'admin' && b.role === 'admin') return 1;
              return String(a.displayName || '').localeCompare(String(b.displayName || ''));
            });
            const totalMessages = Object.values(state.messagesByRoom || {}).reduce(
              (sum, list) => sum + (Array.isArray(list) ? list.length : 0),
              0
            );
            const pushDevices = mergedUsers.filter((u) => u.pushRegistered).length;

            data = {
              stats: {
                totalUsers: mergedUsers.length,
                totalRooms: (state.rooms || []).length,
                totalMessages,
                pushDevices,
              },
              inviteCode: cfg?.inviteCode || '',
              users: mergedUsers,
            };
          } catch (err) {
            errorMsg = err?.message || '관리자 데이터를 불러오지 못했습니다.';
          }
        }

        if (!container.isConnected) return;
        container.innerHTML = '';

        if (!data) {
          container.appendChild(
            el('div', {
              className: 'list-card',
              style: { padding: '16px', fontSize: '13.5px', color: 'var(--danger)' },
              text: errorMsg || '관리자 데이터를 불러오지 못했습니다.',
            })
          );
          return;
        }

        const { stats, inviteCode, users } = data;
        let query = '';

        const statGrid = el(
          'div',
          { className: 'admin-stat-grid' },
          el(
            'div',
            { className: 'admin-stat-card' },
            el('div', { className: 'admin-stat-label', text: '가입 회원' }),
            el('div', { className: 'admin-stat-value tabular-nums', text: `${stats.totalUsers}명` })
          ),
          el(
            'div',
            { className: 'admin-stat-card' },
            el('div', { className: 'admin-stat-label', text: '채팅방' }),
            el('div', { className: 'admin-stat-value tabular-nums', text: `${stats.totalRooms}개` })
          ),
          el(
            'div',
            { className: 'admin-stat-card' },
            el('div', { className: 'admin-stat-label', text: '누적 메시지' }),
            el('div', { className: 'admin-stat-value tabular-nums', text: `${stats.totalMessages}건` })
          ),
          el(
            'div',
            { className: 'admin-stat-card' },
            el('div', { className: 'admin-stat-label', text: '알림 등록 기기' }),
            el('div', { className: 'admin-stat-value tabular-nums', text: `${stats.pushDevices}대` })
          )
        );

        const inviteInput = el('input', {
          className: 'input-pill',
          value: inviteCode || '',
          placeholder: '초대 코드 (비워두면 누구나 가입 가능)',
        });

        const broadcastTitle = el('input', {
          className: 'input-pill',
          value: 'Echo 공지사항',
          placeholder: '공지 제목',
        });
        const broadcastBody = el('input', {
          className: 'input-pill',
          placeholder: '접속 중인 모든 사용자에게 보낼 메시지 입력',
        });

        const userListEl = el('div', { className: 'list-card' });

        const renderUserRows = () => {
          userListEl.innerHTML = '';
          const filtered = (users || []).filter(
            (u) =>
              !query ||
              String(u.displayName || '').toLowerCase().includes(query) ||
              String(u.loginId || '').toLowerCase().includes(query)
          );
          if (filtered.length === 0) {
            userListEl.appendChild(
              el('div', {
                style: { padding: '14px', fontSize: '13px', color: 'var(--text-secondary)' },
                text: '일치하는 회원이 없습니다.',
              })
            );
            return;
          }
          filtered.forEach((u) => {
            const isSelf = String(u.userId) === String(state.me.userId);
            const subParts = [`@${u.loginId || u.userId}`];
            if (u.role === 'admin') subParts.push('관리자');
            if (u.deleted) subParts.push('정지됨');

            userListEl.appendChild(
              el(
                'div',
                { className: 'list-row' },
                avatarEl({
                  id: u.userId,
                  name: u.displayName,
                  avatarUrl: u.avatarUrl || u.avatarFileId || '',
                  size: 'sm',
                  presence: u.deleted ? 'offline' : 'online',
                }),
                el(
                  'div',
                  { className: 'list-row-main' },
                  el('div', { className: 'list-row-title', text: u.displayName }),
                  el('div', { className: 'list-row-sub', text: subParts.join(' · ') })
                ),
                !isSelf
                  ? el('button', {
                      type: 'button',
                      className: 'btn btn-secondary',
                      style: { minHeight: '32px', padding: '0 10px', fontSize: '12px' },
                      text: u.role === 'admin' ? '권한 해제' : '관리자 지정',
                      onClick: async () => {
                        const nextRole = u.role === 'admin' ? 'member' : 'admin';
                        const r = isCloudSql
                          ? await callApi('adminUpdateUser', { targetUserId: u.userId, role: nextRole })
                          : await adminUpdateUserRealtime(u.userId, { role: nextRole });
                        if (!r.ok) return showToast(r.error?.message || r.error || '변경 실패');
                        showToast(`${u.displayName}님의 권한을 변경했습니다.`);
                        loadAdmin();
                      },
                    })
                  : null,
                !isSelf
                  ? el('button', {
                      type: 'button',
                      className: u.deleted ? 'btn btn-primary' : 'btn btn-danger',
                      style: { minHeight: '32px', padding: '0 10px', fontSize: '12px' },
                      text: u.deleted ? '복구' : '정지',
                      onClick: async () => {
                        const r = isCloudSql
                          ? await callApi('adminUpdateUser', { targetUserId: u.userId, deleted: !u.deleted })
                          : await adminUpdateUserRealtime(u.userId, { deleted: !u.deleted });
                        if (!r.ok) return showToast(r.error?.message || r.error || '처리 실패');
                        showToast(u.deleted ? '계정을 복구했습니다.' : '계정을 정지했습니다.');
                        loadAdmin();
                      },
                    })
                  : null
              )
            );
          });
        };

        renderUserRows();

        container.append(
          el('div', { className: 'list-section' }, el('div', { className: 'list-section-title', text: '실시간 운영 현황' }), statGrid),
          el(
            'div',
            { className: 'list-section' },
            el('div', { className: 'list-section-title', text: '회원 관리' }),
            el('input', {
              className: 'input-pill',
              type: 'search',
              placeholder: '이름 또는 아이디 검색',
              style: { marginBottom: '8px' },
              onInput: (e) => {
                query = e.target.value.trim().toLowerCase();
                renderUserRows();
              },
            }),
            userListEl
          ),
          el(
            'div',
            { className: 'list-section' },
            el('div', { className: 'list-section-title', text: '가입 초대 코드' }),
            el(
              'form',
              {
                className: 'list-card',
                style: { padding: '12px 14px', display: 'flex', gap: '8px' },
                onSubmit: async (e) => {
                  e.preventDefault();
                  const code = inviteInput.value.trim();
                  const r = isCloudSql
                    ? await callApi('adminSetInviteCode', { inviteCode: code })
                    : await setAdminInviteCodeRealtime(code, state.me.userId);
                  if (!r.ok) return showToast(r.error?.message || r.error || '저장 실패');
                  showToast('초대 코드를 저장했습니다.');
                },
              },
              inviteInput,
              el('button', {
                type: 'submit',
                className: 'btn btn-primary',
                style: { flexShrink: '0', minHeight: '40px', padding: '0 14px' },
                text: '저장',
              })
            )
          ),
          el(
            'div',
            { className: 'list-section' },
            el('div', { className: 'list-section-title', text: '전체 실시간 공지' }),
            el(
              'form',
              {
                className: 'list-card',
                style: { padding: '12px 14px', display: 'flex', flexDirection: 'column', gap: '8px' },
                onSubmit: async (e) => {
                  e.preventDefault();
                  const body = broadcastBody.value.trim();
                  if (!body) return showToast('공지 내용을 입력해 주세요.');
                  const title = broadcastTitle.value.trim() || 'Echo 공지사항';
                  const r = isCloudSql
                    ? await callApi('adminBroadcastPush', { title, body })
                    : await sendAdminBroadcastRealtime({
                        title,
                        body,
                        senderId: state.me.userId,
                        senderName: state.me.displayName,
                      });
                  if (!r.ok) return showToast(r.error?.message || r.error || '발송 실패');
                  broadcastBody.value = '';
                  showToast(
                    isCloudSql
                      ? `접속 중인 사용자 ${r.data?.sent || 0}명에게 공지를 보냈습니다.`
                      : '전체 접속 기기에 실시간 공지를 발송했습니다.'
                  );
                },
              },
              broadcastTitle,
              broadcastBody,
              el('button', { type: 'submit', className: 'btn btn-primary btn-block', text: '공지 발송' })
            )
          )
        );
      };

      loadAdmin();
    }
  };

  renderTabs();
  renderTabBody(false);

  close = openSheet({
    title: '사용자 설정',
    content: rootWrap,
    wide: true,
  });
}
