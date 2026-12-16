/**
 * 애플(iOS / iMessage) 디자인 모드 렌더러
 * - 인플레이스 DOM 패치(_appleApi)로 키보드 깜빡임/사라짐 완전 방지
 * - 디스코드 모드와 100% 동일한 실제 Google Apps Script 백엔드 연동
 */
import { CONFIG } from '../config.js';
import {
  el,
  icon,
  avatarEl,
  openLightbox,
  showToast,
  formatTime,
  formatBytes,
  filetypeIconPath,
  renderTextWithLinks,
  isEmojiOnly,
  playChime,
} from './ui/dom.js';
import { uploadFileToRoom, resizeImageFile } from './upload.js';
import { VISUAL_ASSETS, createEditorialArtwork } from './ui/visual-assets.js';
import { canInstallPwa, promptPwaInstall, openAppInstallSheet, isStandalonePwa, isAndroidDevice, isIosOrIpad } from './push.js';

let appleTab = 'rooms'; // 'rooms' | 'friends'

function driveThumbUrl(fileId) {
  return `https://drive.google.com/thumbnail?id=${encodeURIComponent(fileId)}&sz=w1000`;
}

function driveDownloadUrl(fileId) {
  return `https://drive.google.com/uc?export=download&id=${encodeURIComponent(fileId)}`;
}

/** 애플(iOS) 전체 셸 렌더링 */
export function renderAppleApp({
  state,
  prefs,
  activeRoomId,
  draftByRoom = {},
  onDraftChange,
  onSelectRoom,
  onCloseRoom,
  onOpenDm,
  onSendMessage,
  onTypingChange,
  onReact,
  onFileUploaded,
  onOpenAddFriend,
  onOpenCreateGroup,
  onOpenSettings,
  onSwitchToDiscord,
}) {
  const shell = el('div', { className: 'apple-shell' });
  const sidePane = el('div', { className: 'apple-sidebar-pane' });
  const totalUnread = state.rooms.reduce((s, r) => s + (r.unreadCount || 0), 0);

  let searchQ = '';
  const listWrap = el('div', { className: 'scroll-y', style: { flex: '1', minHeight: '0', paddingBottom: '72px' } });

  const renderSideList = () => {
    listWrap.innerHTML = '';
    const timeFmt = prefs?.timeFormat || '12h';

    if (appleTab === 'rooms') {
      const filtered = state.rooms.filter((r) => !searchQ || r.title.toLowerCase().includes(searchQ));
      if (filtered.length === 0) {
        listWrap.appendChild(
          el(
            'div',
            { className: 'empty-editorial-state compact' },
            createEditorialArtwork({
              src: VISUAL_ASSETS.emptyChats,
              alt: '아직 대화가 없습니다',
              width: '190px',
            }),
            el('div', { className: 'empty-editorial-title', text: '아직 대화가 없어요' }),
            el('div', { className: 'empty-editorial-desc', text: '오른쪽 위 + 버튼으로 친구와 대화를 시작해 보세요.' })
          )
        );
      } else {
        filtered.forEach((r) => {
          const other = r.type === 'dm' ? r.members.find((m) => m.userId !== state.me.userId) : null;
          listWrap.appendChild(
            el(
              'button',
              {
                type: 'button',
                className: `apple-room-cell ${activeRoomId === r.roomId ? 'active' : ''}`,
                onClick: () => onSelectRoom(r.roomId),
              },
              avatarEl({ id: other?.userId || r.roomId, name: r.title, size: 'md', presence: 'online' }),
              el(
                'div',
                { style: { flex: '1', minWidth: '0' } },
                el(
                  'div',
                  { style: { display: 'flex', justifyContent: 'space-between', alignItems: 'baseline', gap: '8px' } },
                  el('span', { className: 'apple-room-name', text: r.title }),
                  el('span', {
                    className: 'apple-row-time',
                    text: r.lastMessageAt ? formatTime(r.lastMessageAt, timeFmt) : '',
                  })
                ),
                el(
                  'div',
                  { style: { display: 'flex', alignItems: 'center', gap: '8px', marginTop: '3px' } },
                  el('span', { className: 'apple-room-preview', text: r.lastMessagePreview || '대화를 시작해 보세요' }),
                  r.unreadCount > 0
                    ? el('span', {
                        className: 'badge',
                        style: { background: 'var(--apple-accent)' },
                        text: r.unreadCount > 99 ? '99+' : String(r.unreadCount),
                      })
                    : null
                )
              )
            )
          );
        });
      }
    } else {
      const filtered = state.friends.filter(
        (f) => !searchQ || f.displayName.toLowerCase().includes(searchQ) || f.loginId.toLowerCase().includes(searchQ)
      );
      if (filtered.length === 0) {
        listWrap.appendChild(
          el(
            'div',
            { className: 'empty-editorial-state compact' },
            createEditorialArtwork({
              src: VISUAL_ASSETS.emptyFriends,
              alt: '친구가 아직 없습니다',
              width: '190px',
            }),
            el('div', { className: 'empty-editorial-title', text: '친구가 아직 없어요' }),
            el('div', { className: 'empty-editorial-desc', text: '오른쪽 위 버튼으로 아이디를 입력해 친구를 추가하세요.' })
          )
        );
      } else {
        filtered.forEach((f) => {
          listWrap.appendChild(
            el(
              'button',
              {
                type: 'button',
                className: 'apple-room-cell',
                onClick: () => onOpenDm(f),
              },
              avatarEl({ id: f.userId, name: f.displayName, size: 'md', presence: 'online' }),
              el(
                'div',
                { style: { flex: '1', minWidth: '0' } },
                el('div', { className: 'apple-room-name', text: f.displayName }),
                el('div', { className: 'apple-room-preview', text: `${f.statusMessage || ''} @${f.loginId}`.trim() })
              ),
              el('span', { style: { fontSize: '13px', fontWeight: '600', color: 'var(--apple-accent)', flexShrink: '0' }, text: '채팅' })
            )
          );
        });
      }
    }
  };

  // 상단 내비게이션 바 + 대형 타이틀 + 검색
  sidePane.append(
    el(
      'header',
      { className: 'apple-nav' },
      el('button', {
        type: 'button',
        style: { color: 'var(--apple-accent)', fontSize: '13.5px', fontWeight: '600', padding: '4px 6px' },
        text: '디스코드 모드',
        onClick: onSwitchToDiscord,
      }),
      el('div', { style: { flex: '1' } }),
      !isStandalonePwa() && (canInstallPwa() || isAndroidDevice() || isIosOrIpad())
        ? el(
            'button',
            {
              type: 'button',
              className: 'icon-btn',
              style: { color: 'var(--apple-accent)' },
              title: isAndroidDevice() ? '안드로이드 앱 설치' : 'Echo 앱 설치',
              onClick: async () => {
                if (canInstallPwa()) {
                  const ok = await promptPwaInstall();
                  if (!ok) openAppInstallSheet();
                } else {
                  openAppInstallSheet();
                }
              },
            },
            icon('download')
          )
        : null,
      el(
        'button',
        {
          type: 'button',
          className: 'icon-btn',
          style: { color: 'var(--apple-accent)' },
          title: appleTab === 'rooms' ? '새 그룹 채팅' : '아이디로 친구 추가',
          onClick: () => (appleTab === 'rooms' ? onOpenCreateGroup() : onOpenAddFriend()),
        },
        icon('plus')
      )
    ),
    el('div', { className: 'apple-large-title', text: appleTab === 'rooms' ? '채팅' : '친구' }),
    el(
      'div',
      { className: 'apple-search-wrap' },
      el(
        'div',
        { className: 'apple-search' },
        icon('search', 'icon icon-sm'),
        el('input', {
          type: 'search',
          placeholder: appleTab === 'rooms' ? '대화방 검색' : '친구 이름·아이디 검색',
          onInput: (e) => {
            searchQ = e.target.value.trim().toLowerCase();
            renderSideList();
          },
        })
      )
    ),
    listWrap
  );

  renderSideList();

  // 하단 iOS 반투명 탭바 (3탭: 채팅 / 친구 / 설정)
  const roomsTabBtn = el(
    'button',
    {
      type: 'button',
      className: `apple-tab-btn ${appleTab === 'rooms' ? 'active' : ''}`,
      onClick: () => {
        appleTab = 'rooms';
        onCloseRoom();
      },
    },
    icon(appleTab === 'rooms' ? 'chat-fill' : 'chat'),
    totalUnread > 0 ? `채팅 (${totalUnread})` : '채팅'
  );

  sidePane.appendChild(
    el(
      'nav',
      { className: 'apple-tabbar' },
      roomsTabBtn,
      el(
        'button',
        {
          type: 'button',
          className: `apple-tab-btn ${appleTab === 'friends' ? 'active' : ''}`,
          onClick: () => {
            appleTab = 'friends';
            onCloseRoom();
          },
        },
        icon(appleTab === 'friends' ? 'friends-fill' : 'friends'),
        '친구'
      ),
      el(
        'button',
        {
          type: 'button',
          className: 'apple-tab-btn',
          onClick: onOpenSettings,
        },
        icon('settings'),
        '설정'
      )
    )
  );

  // 오른쪽(모바일 푸시) 패널: iMessage 채팅방
  const activeRoom = state.rooms.find((r) => r.roomId === activeRoomId);
  const detailPane = el('div', { className: `apple-detail-pane ${activeRoom ? 'open' : ''}` });
  let activeChatApi = null;

  if (!activeRoom) {
    detailPane.appendChild(
      el(
        'div',
        { className: 'empty-editorial-state', style: { flex: '1', justifyContent: 'center' } },
        createEditorialArtwork({
          src: VISUAL_ASSETS.emptyChats,
          alt: '대화방을 선택해 주세요',
          width: '240px',
        }),
        el('div', { className: 'empty-editorial-title', text: '대화방을 선택해 주세요' }),
        el('div', {
          className: 'empty-editorial-desc',
          text: '왼쪽 목록에서 대화를 고르거나 새 그룹 채팅을 시작해 보세요.',
        })
      )
    );
  } else {
    const chatNode = buildAppleChatRoom({
      state,
      prefs,
      room: activeRoom,
      initialDraft: draftByRoom[activeRoom.roomId] || '',
      onDraftChange,
      onCloseRoom,
      onSendMessage,
      onTypingChange,
      onReact,
      onFileUploaded,
    });
    activeChatApi = chatNode._chatApi;
    detailPane.appendChild(chatNode);
  }

  shell.append(sidePane, detailPane);

  // 인플레이스 패치 API 노출 (키보드 유지!)
  shell._appleApi = {
    roomId: activeRoom?.roomId || null,
    patchSidebar() {
      renderSideList();
      const nextUnread = state.rooms.reduce((s, r) => s + (r.unreadCount || 0), 0);
      roomsTabBtn.lastChild.textContent = nextUnread > 0 ? `채팅 (${nextUnread})` : '채팅';
    },
    patchMessages(nextMessages, nextMembers, forceBottom = false) {
      activeChatApi?.patchMessages(nextMessages, nextMembers, forceBottom);
    },
    patchTyping(nextTyping) {
      activeChatApi?.patchTyping(nextTyping);
    },
    patchPrefs(nextPrefs) {
      prefs = nextPrefs;
      renderSideList();
      activeChatApi?.patchPrefs(nextPrefs);
    },
  };

  return shell;
}

/** iMessage 스타일 채팅방 본문 */
function buildAppleChatRoom({
  state,
  prefs,
  room,
  initialDraft = '',
  onDraftChange,
  onCloseRoom,
  onSendMessage,
  onTypingChange,
  onReact,
  onFileUploaded,
}) {
  let currentMessages = state.messagesByRoom[room.roomId] || [];
  let currentMembers = room.members || [];
  let currentTyping = state.typingByRoom[room.roomId] || [];
  let currentPrefs = prefs || {};
  let hasInitialRendered = false;
  const seenMsgKeys = new Set();
  const getMsgKey = (m) => (m.clientMsgId ? `c:${m.clientMsgId}` : m.seq ? `s:${m.seq}` : `t:${m.createdAt}:${m.senderId}`);

  const wrap = el('div', {
    style: { display: 'flex', flexDirection: 'column', flex: '1', width: '100%', height: '100%', minHeight: '0' },
  });
  const other = room.type === 'dm' ? currentMembers.find((m) => m.userId !== state.me.userId) : null;

  const navSubEl = el('div', {
    style: { fontSize: '11.5px', color: currentTyping.length ? 'var(--apple-accent)' : 'var(--apple-sub)' },
    text: currentTyping.length ? '입력 중…' : room.type === 'group' ? `멤버 ${currentMembers.length}명` : 'Echo 메시지',
  });

  const nav = el(
    'header',
    { className: 'apple-nav' },
    el(
      'button',
      { type: 'button', className: 'icon-btn apple-mobile-back', style: { color: 'var(--apple-accent)' }, onClick: onCloseRoom, 'aria-label': '뒤로' },
      icon('back')
    ),
    el(
      'div',
      { style: { display: 'flex', flexDirection: 'column', alignItems: 'center', flex: '1', minWidth: '0' } },
      el('div', { className: 'apple-nav-title', text: room.title }),
      navSubEl
    ),
    avatarEl({ id: other?.userId || room.roomId, name: room.title, size: 'xs' })
  );

  const msgList = el('div', { className: 'apple-messages scroll-y' });

  const isNearBottom = () => {
    const gap = msgList.scrollHeight - msgList.scrollTop - msgList.clientHeight;
    return gap < 120;
  };

  const calcUnread = (msg) => {
    if (!msg.seq) return 0;
    const readMap = state.memberReadByRoom[room.roomId] || {};
    const others = currentMembers.filter((m) => m.userId !== msg.senderId);
    return others.filter((m) => (readMap[m.userId] ?? m.lastReadSeq ?? 0) < msg.seq).length;
  };

  const renderMessages = (forceBottom = false) => {
    const wasInitialized = hasInitialRendered;
    const shouldStick = forceBottom || isNearBottom();
    const prevScrollTop = msgList.scrollTop;
    const timeFmt = currentPrefs.timeFormat || '12h';
    const allowLargeEmoji = currentPrefs.largeEmoji !== false;
    let hasBrandNew = false;

    msgList.innerHTML = '';
    let lastDate = '';

    currentMessages.forEach((msg, idx) => {
      const dStr = new Date(msg.createdAt || Date.now()).toLocaleDateString('ko-KR', {
        month: 'long',
        day: 'numeric',
        weekday: 'short',
      });
      if (dStr !== lastDate) {
        lastDate = dStr;
        msgList.appendChild(el('div', { className: 'apple-date-pill', text: dStr }));
      }

      const prev = currentMessages[idx - 1];
      const next = currentMessages[idx + 1];
      const isMe = msg.senderId === state.me.userId;
      const samePrev = prev && prev.senderId === msg.senderId && msg.createdAt - prev.createdAt < 60000;
      const sameNext = next && next.senderId === msg.senderId && next.createdAt - msg.createdAt < 60000;

      let bubble;
      if (msg.deletedAt) {
        bubble = el('div', { className: 'apple-bubble', style: { opacity: '0.6', fontStyle: 'italic' }, text: '삭제된 메시지입니다' });
      } else if (msg.type === 'image' && msg.fileId) {
        const thumb = driveThumbUrl(msg.fileId);
        bubble = el('img', {
          src: thumb,
          alt: msg.fileName || '사진',
          style: { maxWidth: '230px', maxHeight: '260px', borderRadius: '18px', cursor: 'pointer' },
          onClick: () => openLightbox({ src: thumb, caption: msg.fileName }),
        });
      } else if (msg.type === 'file' && msg.fileId) {
        bubble = el(
          'a',
          {
            className: 'apple-bubble',
            href: driveDownloadUrl(msg.fileId),
            target: '_blank',
            rel: 'noopener noreferrer',
            style: { display: 'flex', alignItems: 'center', gap: '8px', textDecoration: 'none' },
          },
          el('img', { src: filetypeIconPath(msg.fileName, msg.mimeType), style: { width: '32px', height: '32px' } }),
          el(
            'div',
            {},
            el('div', { style: { fontWeight: '600', fontSize: '14px' }, text: msg.fileName }),
            el('div', { style: { fontSize: '12px', opacity: '0.75' }, text: formatBytes(msg.fileSize) })
          )
        );
      } else {
        const emoji = allowLargeEmoji && isEmojiOnly(msg.text);
        bubble = el('div', { className: `apple-bubble ${emoji ? 'emoji-only' : ''}` });
        renderTextWithLinks(bubble, msg.text || '');
      }

      const msgKey = getMsgKey(msg);
      const isBrandNew = hasInitialRendered && !seenMsgKeys.has(msgKey);
      if (isBrandNew) hasBrandNew = true;
      seenMsgKeys.add(msgKey);

      const unread = calcUnread(msg);
      const meta = el(
        'div',
        { className: 'apple-meta' },
        msg._failed
          ? el('span', { className: 'apple-time', style: { color: 'var(--danger)' }, text: '실패' })
          : !msg._pending && unread > 0
          ? el('span', { className: 'apple-unread', text: String(unread) })
          : null,
        !sameNext ? el('span', { className: 'apple-time', text: formatTime(msg.createdAt, timeFmt) }) : null
      );

      msgList.appendChild(
        el(
          'div',
          {
            className: `apple-msg-row ${isMe ? 'me' : 'other'} ${!samePrev ? 'group-start' : ''} ${!sameNext ? 'group-end' : ''} ${isBrandNew ? 'msg-enter' : ''} ${msg._pending ? 'is-pending' : ''}`,
          },
          !isMe
            ? el('div', { style: { width: '32px', flexShrink: '0' } }, !samePrev ? avatarEl({ id: msg.senderId, name: msg.senderName || '?', size: 'sm' }) : null)
            : null,
          el(
            'div',
            { className: 'apple-msg-col' },
            !isMe && !samePrev ? el('div', { style: { fontSize: '11.5px', color: 'var(--apple-sub)', margin: '0 0 3px 6px' }, text: msg.senderName || '' }) : null,
            el('div', { className: 'apple-msg-line' }, bubble, meta),
            msg.reactions?.length
              ? el(
                  'div',
                  { style: { display: 'flex', gap: '4px', marginTop: '4px' } },
                  msg.reactions.map((r) =>
                    el('button', {
                      type: 'button',
                      className: 'dc-reaction-chip',
                      style: { borderRadius: '999px' },
                      text: `${r.emoji} ${r.users.length}`,
                      onClick: () => onReact(room.roomId, msg.seq, r.emoji),
                    })
                  )
                )
              : null
          )
        )
      );
    });

    if (currentTyping.length > 0) {
      msgList.appendChild(
        el(
          'div',
          { className: 'apple-msg-row other group-start group-end' },
          el('div', { style: { width: '32px' } }),
          el(
            'div',
            { className: 'apple-typing-bubble' },
            el('span', { className: 'typing-dot' }),
            el('span', { className: 'typing-dot' }),
            el('span', { className: 'typing-dot' })
          )
        )
      );
    }

    hasInitialRendered = true;

    if (shouldStick) {
      const useSmooth = wasInitialized && (hasBrandNew || forceBottom) && !currentPrefs.reducedMotion;
      requestAnimationFrame(() => {
        if (useSmooth && msgList.scrollTo) {
          msgList.scrollTo({ top: msgList.scrollHeight, behavior: 'smooth' });
        } else {
          msgList.scrollTop = msgList.scrollHeight;
        }
      });
    } else {
      msgList.scrollTop = prevScrollTop;
    }
  };

  // 하단 캡슐 입력창
  let lastTyp = 0;
  let typTimer = null;
  const textarea = el('textarea', {
    rows: '1',
    enterkeyhint: currentPrefs.enterToSend !== false ? 'send' : 'enter',
    placeholder: 'Echo 메시지',
  });
  if (initialDraft) textarea.value = initialDraft;

  const preventFocusLoss = (e) => {
    if (currentPrefs.keepKeyboardOpen !== false) {
      e.preventDefault();
    }
  };

  const sendBtn = el(
    'button',
    {
      type: 'button',
      className: 'apple-send-circle',
      'aria-label': '전송',
      onMouseDown: preventFocusLoss,
      onPointerDown: preventFocusLoss,
    },
    icon('send', 'icon icon-sm')
  );

  const syncInput = () => {
    textarea.style.height = 'auto';
    textarea.style.height = textarea.value ? `${Math.min(textarea.scrollHeight, 110)}px` : '';
    sendBtn.classList.toggle('ready', textarea.value.trim().length > 0);
  };

  const doSend = () => {
    const t = textarea.value.trim();
    if (!t) return;
    clearTimeout(typTimer);
    onSendMessage(room.roomId, t, null);
    if (currentPrefs.sound !== false) playChime(currentPrefs.soundStyle || 'chime');
    textarea.value = '';
    if (onDraftChange) onDraftChange(room.roomId, '');
    syncInput();
    if (currentPrefs.keepKeyboardOpen !== false && document.activeElement !== textarea) {
      textarea.focus({ preventScroll: true });
    }
  };

  sendBtn.onclick = doSend;

  textarea.addEventListener('focus', () => {
    setTimeout(() => {
      if (isNearBottom()) msgList.scrollTop = msgList.scrollHeight;
    }, 180);
  });

  textarea.addEventListener('input', () => {
    syncInput();
    if (onDraftChange) onDraftChange(room.roomId, textarea.value);
    if (currentPrefs.sendTypingIndicator === false) return;
    if (textarea.value.trim()) {
      if (Date.now() - lastTyp > 2500) {
        lastTyp = Date.now();
        onTypingChange(room.roomId, true);
      }
      clearTimeout(typTimer);
      typTimer = setTimeout(() => onTypingChange(room.roomId, false), 4000);
    } else {
      onTypingChange(room.roomId, false);
    }
  });

  textarea.addEventListener('keydown', (e) => {
    const enterToSend = currentPrefs.enterToSend !== false;
    if (enterToSend && e.key === 'Enter' && !e.shiftKey && !e.isComposing && e.keyCode !== 229) {
      e.preventDefault();
      doSend();
      requestAnimationFrame(() => {
        textarea.value = '';
        syncInput();
      });
    }
  });

  const fileInput = el('input', {
    type: 'file',
    style: { display: 'none' },
    onChange: async (e) => {
      const f = e.target.files?.[0];
      fileInput.value = '';
      if (!f) return;
      showToast(`${f.name} 업로드 중…`);
      let targetFile = f;
      if (f.type.startsWith('image/') && currentPrefs.imageQuality !== 'original') {
        const maxDim =
          currentPrefs.imageQuality === 'balanced'
            ? CONFIG.UPLOAD.BALANCED_MAX_DIM
            : CONFIG.UPLOAD.HIGH_QUALITY_MAX_DIM;
        targetFile = await resizeImageFile(f, maxDim).catch(() => f);
      }
      const res = await uploadFileToRoom({ roomId: room.roomId, file: targetFile });
      if (res.ok && res.message) {
        showToast('업로드 완료!');
        onFileUploaded(room.roomId, res.message);
      } else {
        showToast(res.error || '업로드 실패');
      }
    },
  });

  const composer = el(
    'div',
    { className: 'apple-composer-wrap' },
    el(
      'div',
      { className: 'apple-composer' },
      fileInput,
      el(
        'button',
        {
          type: 'button',
          className: 'icon-btn',
          style: { color: 'var(--apple-accent)' },
          onClick: () => fileInput.click(),
          'aria-label': '파일 첨부',
        },
        icon('plus')
      ),
      el('div', { className: 'apple-pill-input' }, textarea, sendBtn)
    )
  );

  wrap.append(nav, msgList, composer);
  syncInput();
  renderMessages(true);

  wrap._chatApi = {
    roomId: room.roomId,
    patchMessages(nextMessages, nextMembers, forceBottom = false) {
      currentMessages = nextMessages || [];
      if (nextMembers) currentMembers = nextMembers;
      renderMessages(forceBottom);
    },
    patchTyping(nextTyping) {
      currentTyping = nextTyping || [];
      navSubEl.style.color = currentTyping.length ? 'var(--apple-accent)' : 'var(--apple-sub)';
      navSubEl.textContent = currentTyping.length
        ? '입력 중…'
        : room.type === 'group'
        ? `멤버 ${currentMembers.length}명`
        : 'Echo 메시지';
      renderMessages(false);
    },
    patchPrefs(nextPrefs) {
      currentPrefs = nextPrefs || {};
      textarea.setAttribute('enterkeyhint', currentPrefs.enterToSend !== false ? 'send' : 'enter');
      renderMessages(false);
    },
    scrollToBottom() {
      msgList.scrollTop = msgList.scrollHeight;
    },
  };

  return wrap;
}
