/**
 * 애플(iOS / iPadOS / iMessage) 디자인 모드 렌더러
 * - 하단 내비게이션 바 제거 -> 상단 세그먼트(채팅 | 친구) + 우상단 설정 버튼으로 깔끔한 풀스크린 구성
 * - 하단 입력 줄 '+' 아이콘 세로 정중앙 정렬, 상단 헤더 잘림 방지
 * - 원형 파일/이미지 미리보기 + 테두리 퍼센트 진행 링, 카카오톡 스타일 공유 시트, 10분 이내 메시지 삭제 메뉴
 * - 실제 키 입력 기반 타이핑 표시, 위치 공유 카드 & UWB 레이더, 파일 미리보기/편집/HTML 실행
 */
import { CONFIG } from '../config.js';
import {
  el,
  icon,
  avatarEl,
  openSheet,
  showToast,
  formatTime,
  formatBytes,
  filetypeIconPath,
  renderTextWithLinks,
  isEmojiOnly,
  playChime,
} from './ui/dom.js';
import {
  uploadFileToRoom,
  resolveImagePreviewUrl,
  createCircularUploadPreview,
} from './upload.js';
import { openRichShareSheet } from './share-sheet.js';
import { openFilePreviewModal, isHtmlFile } from './file-tools.js';
import {
  parseLocationMessage,
  renderLocationBubbleCard,
  openLocationViewerModal,
  openNearbyFinderModal,
} from './location-finder.js';
import { VISUAL_ASSETS, createEditorialArtwork } from './ui/visual-assets.js';
import {
  canInstallPwa,
  promptPwaInstall,
  openAppInstallSheet,
  isStandalonePwa,
  isAndroidDevice,
  isIosOrIpad,
} from './push.js';

let appleTab = 'rooms'; // 'rooms' | 'friends'
const DELETE_WINDOW_MS = 10 * 60 * 1000;
const QUICK_REACTIONS = ['❤️', '👍', '😂', '😮', '😢', '🙏'];

function formatPreviewLabel(raw) {
  const s = String(raw || '').trim();
  if (!s) return '대화를 시작해 보세요';
  const loc = parseLocationMessage(s);
  if (loc) return `위치 공유 · ${loc.label}`;
  return s;
}

/** 애플(iOS / iPadOS) 전체 셸 렌더링 (하단 내비게이션 바 제거) */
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
  onOptimisticMessage,
  onUploadFailed,
  onTypingChange,
  onReact,
  onEditMessage,
  onDeleteMessage,
  onFileUploaded,
  onOpenAddFriend,
  onOpenCreateGroup,
  onOpenSettings,
  onSwitchToDiscord,
}) {
  const shell = el('div', { className: 'apple-shell' });
  const sidePane = el('div', { className: 'apple-sidebar-pane' });

  let searchQ = '';
  const listWrap = el('div', { className: 'scroll-y', style: { flex: '1', minHeight: '0', paddingBottom: '14px' } });

  const roomsSegBtn = el('button', {
    type: 'button',
    className: appleTab === 'rooms' ? 'active' : '',
    onClick: () => {
      if (appleTab === 'rooms') return;
      appleTab = 'rooms';
      syncSegmentUi();
      renderSideList();
    },
  });

  const friendsSegBtn = el('button', {
    type: 'button',
    className: appleTab === 'friends' ? 'active' : '',
    onClick: () => {
      if (appleTab === 'friends') return;
      appleTab = 'friends';
      syncSegmentUi();
      renderSideList();
    },
  });

  const largeTitleEl = el('div', { className: 'apple-large-title', text: appleTab === 'rooms' ? '채팅' : '친구' });
  const searchInputEl = el('input', {
    type: 'search',
    placeholder: appleTab === 'rooms' ? '대화방 검색' : '친구 이름·아이디 검색',
    onInput: (e) => {
      searchQ = e.target.value.trim().toLowerCase();
      renderSideList();
    },
  });
  const topPlusBtn = el(
    'button',
    {
      type: 'button',
      className: 'icon-btn',
      style: { color: 'var(--apple-accent)' },
      title: appleTab === 'rooms' ? '새 그룹 채팅' : '아이디로 친구 추가',
      onClick: () => (appleTab === 'rooms' ? onOpenCreateGroup() : onOpenAddFriend()),
    },
    icon('plus')
  );

  const syncSegmentUi = () => {
    const totalUnread = state.rooms.reduce((s, r) => s + (r.unreadCount || 0), 0);
    roomsSegBtn.textContent = totalUnread > 0 ? `채팅 (${totalUnread})` : '채팅';
    friendsSegBtn.textContent = `친구 (${state.friends.length})`;
    roomsSegBtn.className = appleTab === 'rooms' ? 'active' : '';
    friendsSegBtn.className = appleTab === 'friends' ? 'active' : '';
    largeTitleEl.textContent = appleTab === 'rooms' ? '채팅' : '친구';
    searchInputEl.placeholder = appleTab === 'rooms' ? '대화방 검색' : '친구 이름·아이디 검색';
    topPlusBtn.title = appleTab === 'rooms' ? '새 그룹 채팅' : '아이디로 친구 추가';
  };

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
              width: '180px',
            }),
            el('div', { className: 'empty-editorial-title', text: '아직 대화가 없어요' }),
            el('div', { className: 'empty-editorial-desc', text: '오른쪽 위 + 버튼으로 친구와 대화를 시작해 보세요.' })
          )
        );
      } else {
        filtered.forEach((r) => {
          const other = r.type === 'dm' ? r.members.find((m) => String(m.userId) !== String(state.me.userId)) : null;
          listWrap.appendChild(
            el(
              'button',
              {
                type: 'button',
                className: `apple-room-cell ${String(activeRoomId) === String(r.roomId) ? 'active' : ''}`,
                onClick: () => onSelectRoom(r.roomId),
              },
              avatarEl({
                id: other?.userId || r.roomId,
                name: r.title,
                avatarUrl: other?.avatarUrl || other?.avatarFileId || '',
                size: 'md',
                presence: 'online',
              }),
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
                  el('span', { className: 'apple-room-preview', text: formatPreviewLabel(r.lastMessagePreview) }),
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
              width: '180px',
            }),
            el('div', { className: 'empty-editorial-title', text: '친구가 아직 없어요' }),
            el('div', { className: 'empty-editorial-desc', text: '오른쪽 위 + 버튼으로 아이디를 입력해 친구를 추가하세요.' })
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
              avatarEl({
                id: f.userId,
                name: f.displayName,
                avatarUrl: f.avatarUrl || f.avatarFileId || '',
                size: 'md',
                presence: 'online',
              }),
              el(
                'div',
                { style: { flex: '1', minWidth: '0' } },
                el('div', { className: 'apple-room-name', text: f.displayName }),
                el('div', { className: 'apple-room-preview', text: `${f.statusMessage || ''} @${f.loginId}`.trim() })
              ),
              el('span', {
                style: { fontSize: '13px', fontWeight: '600', color: 'var(--apple-accent)', flexShrink: '0' },
                text: '채팅',
              })
            )
          );
        });
      }
    }
  };

  syncSegmentUi();

  // 상단 내비게이션 바 + 대형 타이틀 + 세그먼트 + 검색 (하단 탭바 완전 제거)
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
      topPlusBtn,
      el(
        'button',
        {
          type: 'button',
          className: 'icon-btn',
          style: { color: 'var(--apple-accent)' },
          title: '설정',
          'aria-label': '설정',
          onClick: onOpenSettings,
        },
        icon('settings')
      )
    ),
    largeTitleEl,
    el('div', { className: 'apple-top-segment' }, roomsSegBtn, friendsSegBtn),
    el(
      'div',
      { className: 'apple-search-wrap' },
      el('div', { className: 'apple-search' }, icon('search', 'icon icon-sm'), searchInputEl)
    ),
    listWrap
  );

  renderSideList();

  // 오른쪽(모바일 푸시) 패널: iMessage 채팅방
  const activeRoom = state.rooms.find((r) => String(r.roomId) === String(activeRoomId));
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
          width: '230px',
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
      onOptimisticMessage,
      onUploadFailed,
      onTypingChange,
      onReact,
      onEditMessage,
      onDeleteMessage,
      onFileUploaded,
    });
    activeChatApi = chatNode._chatApi;
    detailPane.appendChild(chatNode);
  }

  shell.append(sidePane, detailPane);

  shell._appleApi = {
    roomId: activeRoom?.roomId || null,
    patchSidebar() {
      syncSegmentUi();
      renderSideList();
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
  onOptimisticMessage,
  onUploadFailed,
  onTypingChange,
  onReact,
  onEditMessage,
  onDeleteMessage,
  onFileUploaded,
}) {
  let currentMessages = state.messagesByRoom[room.roomId] || [];
  let currentMembers = room.members || [];
  let currentTyping = state.typingByRoom[room.roomId] || [];
  let currentPrefs = prefs || {};
  let replyTo = null;
  let editingMsg = null;
  let hasInitialRendered = false;
  const seenMsgKeys = new Set();

  // 실제 키 입력 기반 타이핑 상태
  let isTypingActive = false;
  let lastTypSent = 0;
  let typTimer = null;
  let lastObservedInputValue = initialDraft || '';

  const getMsgKey = (m) =>
    m.clientMsgId ? `c:${m.clientMsgId}` : m.seq ? `s:${m.seq}` : `t:${m.createdAt}:${m.senderId}`;

  const lookupAvatar = (uid, fallback = '') => {
    if (fallback) return fallback;
    if (String(uid) === String(state.me?.userId)) {
      return state.me?.avatarUrl || state.me?.avatarFileId || '';
    }
    const m = currentMembers.find((x) => String(x.userId) === String(uid));
    return m?.avatarUrl || m?.avatarFileId || '';
  };

  const canDeleteMessage = (msg) => {
    if (!msg || !msg.seq || msg.deletedAt) return false;
    if (String(msg.senderId) !== String(state.me?.userId)) return false;
    return Date.now() - Number(msg.createdAt || 0) <= DELETE_WINDOW_MS;
  };

  const remainingDeleteMinutes = (msg) => {
    const leftMs = DELETE_WINDOW_MS - (Date.now() - Number(msg.createdAt || 0));
    return Math.max(1, Math.ceil(leftMs / 60000));
  };

  const wrap = el('div', {
    style: { display: 'flex', flexDirection: 'column', flex: '1', width: '100%', height: '100%', minHeight: '0' },
  });
  const other = room.type === 'dm' ? currentMembers.find((m) => String(m.userId) !== String(state.me.userId)) : null;

  const navSubEl = el('div', {
    className: 'apple-nav-sub',
    style: { color: currentTyping.length ? 'var(--apple-accent)' : 'var(--apple-sub)' },
    text: currentTyping.length ? '입력 중…' : room.type === 'group' ? `멤버 ${currentMembers.length}명` : 'Echo 메시지',
  });

  const nav = el(
    'header',
    { className: 'apple-nav' },
    el(
      'button',
      {
        type: 'button',
        className: 'icon-btn apple-mobile-back',
        style: { color: 'var(--apple-accent)' },
        onClick: onCloseRoom,
        'aria-label': '뒤로',
      },
      icon('back')
    ),
    el(
      'div',
      { className: 'apple-nav-center' },
      el('div', { className: 'apple-nav-title', text: room.title }),
      navSubEl
    ),
    el(
      'button',
      {
        type: 'button',
        className: 'icon-btn',
        style: { color: 'var(--apple-accent)' },
        title: '주위 친구 찾기 (UWB 레이더)',
        'aria-label': '주위 친구 찾기',
        onClick: () =>
          openNearbyFinderModal({
            roomId: room.roomId,
            me: state.me,
            onSendMyLocation: (encoded) => onSendMessage(room.roomId, encoded, null),
          }),
      },
      icon('radar', 'icon icon-sm')
    ),
    avatarEl({
      id: other?.userId || room.roomId,
      name: room.title,
      avatarUrl: other?.avatarUrl || other?.avatarFileId || '',
      size: 'xs',
    })
  );

  const msgList = el('div', { className: 'apple-messages scroll-y' });

  const isNearBottom = () => {
    const gap = msgList.scrollHeight - msgList.scrollTop - msgList.clientHeight;
    return gap < 120;
  };

  const calcUnread = (msg) => {
    if (!msg.seq) return 0;
    const readMap = state.memberReadByRoom[room.roomId] || {};
    const others = currentMembers.filter((m) => String(m.userId) !== String(msg.senderId));
    return others.filter((m) => (readMap[m.userId] ?? m.lastReadSeq ?? 0) < msg.seq).length;
  };

  const sendFilesParallel = async (files) => {
    const list = Array.from(files || []).filter(Boolean);
    if (!list.length) return;
    const maxDim =
      currentPrefs.imageQuality === 'original'
        ? 4096
        : currentPrefs.imageQuality === 'balanced'
          ? CONFIG.UPLOAD.BALANCED_MAX_DIM
          : CONFIG.UPLOAD.HIGH_QUALITY_MAX_DIM;

    const replySeq = replyTo?.seq || null;
    if (replyTo) {
      replyTo = null;
      updateReplyBanner();
    }

    const runOne = async (file) => {
      const res = await uploadFileToRoom({
        roomId: room.roomId,
        file,
        replyToSeq: replySeq,
        imageMaxDim: maxDim,
        onOptimistic: (tempMsg) => {
          if (onOptimisticMessage) {
            onOptimisticMessage(room.roomId, {
              ...tempMsg,
              senderId: state.me.userId,
              senderName: state.me.displayName,
              senderAvatar: state.me.avatarUrl || state.me.avatarFileId || '',
            });
          }
        },
      });
      if (!res.ok) {
        if (onUploadFailed && res.clientMsgId) onUploadFailed(room.roomId, res.clientMsgId);
        showToast(res.error || `${file.name} 업로드 실패`);
        return;
      }
      if (onFileUploaded && res.message) {
        onFileUploaded(room.roomId, res.message);
      }
    };

    const queue = [...list];
    const workers = Array.from({ length: Math.min(3, queue.length) }, async () => {
      while (queue.length > 0) {
        const next = queue.shift();
        if (next) await runOne(next);
      }
    });
    await Promise.all(workers);
  };

  const openMessageActions = (msg) => {
    if (!msg || !msg.seq || msg.deletedAt) return;
    const isMe = String(msg.senderId) === String(state.me.userId);
    const loc = parseLocationMessage(msg.text);
    const deletable = canDeleteMessage(msg);
    let close = () => {};

    const actionRows = [];
    actionRows.push(
      el(
        'button',
        {
          type: 'button',
          className: 'list-row pressable',
          onClick: () => {
            close();
            replyTo = msg;
            editingMsg = null;
            updateReplyBanner();
            textarea.focus();
          },
        },
        icon('reply', 'icon icon-sm'),
        el('div', { className: 'list-row-main', text: '답장하기' })
      )
    );

    if (msg.text && !loc) {
      actionRows.push(
        el(
          'button',
          {
            type: 'button',
            className: 'list-row pressable',
            onClick: async () => {
              close();
              try {
                await navigator.clipboard.writeText(msg.text);
                showToast('메시지를 복사했어요.');
              } catch {
                showToast('복사에 실패했습니다.');
              }
            },
          },
          icon('copy', 'icon icon-sm'),
          el('div', { className: 'list-row-main', text: '텍스트 복사' })
        )
      );
    }

    if (isMe && msg.type === 'text' && !loc && onEditMessage) {
      actionRows.push(
        el(
          'button',
          {
            type: 'button',
            className: 'list-row pressable',
            onClick: () => {
              close();
              editingMsg = msg;
              replyTo = null;
              textarea.value = msg.text || '';
              lastObservedInputValue = textarea.value;
              syncInput();
              updateReplyBanner();
              textarea.focus();
            },
          },
          icon('edit', 'icon icon-sm'),
          el('div', { className: 'list-row-main', text: '메시지 수정' })
        )
      );
    }

    if (isMe && onDeleteMessage) {
      if (deletable) {
        actionRows.push(
          el(
            'button',
            {
              type: 'button',
              className: 'list-row pressable',
              style: { color: 'var(--danger)' },
              onClick: () => {
                close();
                if (!canDeleteMessage(msg)) {
                  showToast('보낸 지 10분이 지난 메시지는 삭제할 수 없어요.');
                  return;
                }
                onDeleteMessage(room.roomId, msg.seq);
              },
            },
            icon('trash', 'icon icon-sm'),
            el('div', {
              className: 'list-row-main',
              text: `모두에게 삭제 (${remainingDeleteMinutes(msg)}분 남음)`,
            })
          )
        );
      } else {
        actionRows.push(
          el(
            'div',
            { className: 'list-row', style: { opacity: '0.52' } },
            icon('trash', 'icon icon-sm'),
            el('div', { className: 'list-row-main', text: '삭제 가능 시간(10분)이 지났습니다' })
          )
        );
      }
    }

    const content = el(
      'div',
      {},
      el(
        'div',
        { className: 'msg-react-bar' },
        QUICK_REACTIONS.map((emoji) =>
          el('button', {
            type: 'button',
            className: 'msg-react-btn',
            text: emoji,
            onClick: () => {
              close();
              onReact(room.roomId, msg.seq, emoji);
            },
          })
        )
      ),
      el('div', { className: 'list-card' }, ...actionRows)
    );

    close = openSheet({ title: '메시지 메뉴', content });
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
      const isMe = String(msg.senderId) === String(state.me.userId);
      const samePrev = prev && String(prev.senderId) === String(msg.senderId) && msg.createdAt - prev.createdAt < 60000;
      const sameNext = next && String(next.senderId) === String(msg.senderId) && next.createdAt - msg.createdAt < 60000;
      const loc = parseLocationMessage(msg.text);
      const isPendingFile =
        msg._pending && (msg.type === 'image' || msg.type === 'video' || msg.type === 'audio' || msg.type === 'file');

      let bubble;
      if (msg.deletedAt) {
        bubble = el('div', {
          className: 'apple-bubble',
          style: { opacity: '0.6', fontStyle: 'italic' },
          text: '삭제된 메시지입니다',
        });
      } else if (isPendingFile) {
        bubble = createCircularUploadPreview(msg, filetypeIconPath);
      } else if (loc) {
        bubble = renderLocationBubbleCard(loc, () =>
          openLocationViewerModal({ ...loc, senderName: msg.senderName || '친구' })
        );
      } else if (msg.type === 'image' && (msg.fileId || msg.fileUrl || msg._localUrl)) {
        const thumb = resolveImagePreviewUrl(msg);
        bubble = el('img', {
          src: thumb,
          alt: msg.fileName || '사진',
          style: {
            maxWidth: '236px',
            maxHeight: '270px',
            borderRadius: '18px',
            cursor: 'pointer',
            display: 'block',
            objectFit: 'cover',
          },
          onClick: () =>
            openFilePreviewModal({
              msg,
              onSendEditedFile: (editedFile) => sendFilesParallel([editedFile]),
            }),
        });
      } else if ((msg.type === 'video' || msg.type === 'audio' || msg.type === 'file') && (msg.fileId || msg.fileUrl || msg._localUrl)) {
        const isHtml = isHtmlFile(msg.fileName, msg.mimeType);
        bubble = el(
          'button',
          {
            type: 'button',
            className: 'apple-bubble',
            style: { display: 'flex', alignItems: 'center', gap: '9px', textAlign: 'left', cursor: 'pointer' },
            onClick: () =>
              openFilePreviewModal({
                msg,
                onSendEditedFile: (editedFile) => sendFilesParallel([editedFile]),
              }),
          },
          el('img', { src: filetypeIconPath(msg.fileName, msg.mimeType), style: { width: '30px', height: '30px', flexShrink: '0' } }),
          el(
            'div',
            { style: { minWidth: '0' } },
            el('div', {
              style: { fontWeight: '600', fontSize: '14px', overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap', maxWidth: '175px' },
              text: msg.fileName || '첨부파일',
            }),
            el('div', {
              style: { fontSize: '11.5px', opacity: '0.8' },
              text: isHtml ? `${formatBytes(msg.fileSize)} · HTML 실행` : `${formatBytes(msg.fileSize)} · 미리보기`,
            })
          )
        );
      } else {
        const emoji = allowLargeEmoji && isEmojiOnly(msg.text);
        bubble = el('div', { className: `apple-bubble ${emoji ? 'emoji-only' : ''}` });
        renderTextWithLinks(bubble, msg.text || '');
        if (msg.editedAt) {
          bubble.appendChild(
            el('span', { style: { fontSize: '11px', opacity: '0.72', marginLeft: '5px' }, text: '(수정됨)' })
          );
        }
      }

      // 롱프레스 & 우클릭(및 텍스트 말풍선 더블탭)으로 반응·답장·수정·10분 내 삭제 메뉴 열기
      if (msg.seq > 0 && !msg.deletedAt) {
        let lpTimer = null;
        bubble.addEventListener('contextmenu', (e) => {
          e.preventDefault();
          openMessageActions(msg);
        });
        bubble.addEventListener('pointerdown', (e) => {
          if (e.button === 2) return;
          lpTimer = setTimeout(() => {
            lpTimer = null;
            openMessageActions(msg);
          }, 420);
        });
        const cancelLp = () => {
          if (lpTimer) {
            clearTimeout(lpTimer);
            lpTimer = null;
          }
        };
        bubble.addEventListener('pointerup', cancelLp);
        bubble.addEventListener('pointermove', cancelLp);
        bubble.addEventListener('pointercancel', cancelLp);
        if (msg.type === 'text' && !loc) {
          bubble.addEventListener('dblclick', () => openMessageActions(msg));
        }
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

      let replyPreviewEl = null;
      if (msg.replyToSeq) {
        const orig = currentMessages.find((m) => m.seq === msg.replyToSeq);
        if (orig) {
          const origLoc = parseLocationMessage(orig.text);
          replyPreviewEl = el('div', {
            style: {
              fontSize: '11.5px',
              color: 'var(--apple-sub)',
              padding: '2px 8px',
              marginBottom: '2px',
              borderLeft: '2px solid var(--apple-accent)',
              maxWidth: '240px',
              whiteSpace: 'nowrap',
              overflow: 'hidden',
              textOverflow: 'ellipsis',
            },
            text: `${orig.senderName}: ${orig.deletedAt ? '삭제됨' : origLoc ? '위치 공유' : orig.text || orig.fileName || '첨부파일'}`,
          });
        }
      }

      msgList.appendChild(
        el(
          'div',
          {
            className: `apple-msg-row ${isMe ? 'me' : 'other'} ${!samePrev ? 'group-start' : ''} ${!sameNext ? 'group-end' : ''} ${isBrandNew ? 'msg-enter' : ''} ${msg._pending ? 'is-pending' : ''}`,
          },
          !isMe
            ? el(
                'div',
                { style: { width: '32px', flexShrink: '0' } },
                !samePrev
                  ? avatarEl({
                      id: msg.senderId,
                      name: msg.senderName || '?',
                      avatarUrl: lookupAvatar(msg.senderId, msg.senderAvatar),
                      size: 'sm',
                    })
                  : null
              )
            : null,
          el(
            'div',
            { className: 'apple-msg-col' },
            !isMe && !samePrev
              ? el('div', { style: { fontSize: '11.5px', color: 'var(--apple-sub)', margin: '0 0 3px 6px' }, text: msg.senderName || '' })
              : null,
            replyPreviewEl,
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

  // 답장 / 수정 배너
  const replyBanner = el('div', {
    className: 'dc-reply-banner',
    style: { display: 'none', marginBottom: '6px', borderRadius: '12px' },
  });

  const updateReplyBanner = () => {
    replyBanner.innerHTML = '';
    if (!replyTo && !editingMsg) {
      replyBanner.style.display = 'none';
      return;
    }
    replyBanner.style.display = 'flex';
    replyBanner.append(
      el('span', {
        text: editingMsg ? '메시지 수정 중 — 저장하려면 전송' : `${replyTo.senderName}님에게 답장 중`,
      }),
      el(
        'button',
        {
          type: 'button',
          className: 'icon-btn',
          style: { minWidth: '24px', minHeight: '24px' },
          onClick: () => {
            replyTo = null;
            editingMsg = null;
            updateReplyBanner();
          },
        },
        icon('close', 'icon icon-sm')
      )
    );
  };

  // 하단 캡슐 입력창 (+ 버튼 세로 정중앙 정렬)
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

  const setTypingState = (active) => {
    if (!onTypingChange || currentPrefs.sendTypingIndicator === false) return;
    clearTimeout(typTimer);
    if (active) {
      const now = Date.now();
      if (!isTypingActive || now - lastTypSent > 1800) {
        isTypingActive = true;
        lastTypSent = now;
        onTypingChange(room.roomId, true);
      }
      typTimer = setTimeout(() => {
        if (isTypingActive) {
          isTypingActive = false;
          onTypingChange(room.roomId, false);
        }
      }, 1500);
    } else if (isTypingActive) {
      isTypingActive = false;
      onTypingChange(room.roomId, false);
    }
  };

  const doSend = () => {
    const t = textarea.value.trim();
    if (!t) return;
    setTypingState(false);
    if (editingMsg && onEditMessage) {
      onEditMessage(room.roomId, editingMsg.seq, t);
      editingMsg = null;
    } else {
      onSendMessage(room.roomId, t, replyTo?.seq || null);
      if (currentPrefs.sound !== false) playChime(currentPrefs.soundStyle || 'chime');
      replyTo = null;
    }
    textarea.value = '';
    lastObservedInputValue = '';
    if (onDraftChange) onDraftChange(room.roomId, '');
    syncInput();
    updateReplyBanner();
    if (currentPrefs.keepKeyboardOpen !== false && document.activeElement !== textarea) {
      textarea.focus({ preventScroll: true });
    }
  };

  sendBtn.onclick = doSend;

  textarea.addEventListener('focus', () => {
    // 키보드 포커스만으로는 타이핑 중 전송하지 않음
    setTimeout(() => {
      if (isNearBottom()) msgList.scrollTop = msgList.scrollHeight;
    }, 180);
  });

  textarea.addEventListener('blur', () => {
    setTypingState(false);
  });

  textarea.addEventListener('input', () => {
    const val = textarea.value;
    const changed = val !== lastObservedInputValue;
    lastObservedInputValue = val;
    syncInput();
    if (onDraftChange) onDraftChange(room.roomId, val);
    if (!changed) return;
    if (val.trim().length > 0) {
      setTypingState(true);
    } else {
      setTypingState(false);
    }
  });

  textarea.addEventListener('keydown', (e) => {
    const enterToSend = currentPrefs.enterToSend !== false;
    if (enterToSend && e.key === 'Enter' && !e.shiftKey && !e.isComposing && e.keyCode !== 229) {
      e.preventDefault();
      doSend();
      requestAnimationFrame(() => {
        textarea.value = '';
        lastObservedInputValue = '';
        syncInput();
      });
    }
  });

  const composer = el(
    'div',
    { className: 'apple-composer-wrap' },
    replyBanner,
    el(
      'div',
      { className: 'apple-composer' },
      el(
        'button',
        {
          type: 'button',
          className: 'apple-attach-btn',
          onClick: () =>
            openRichShareSheet({
              roomId: room.roomId,
              me: state.me,
              onSendFiles: sendFilesParallel,
              onSendLocationText: (encoded) => {
                onSendMessage(room.roomId, encoded, replyTo?.seq || null);
                if (replyTo) {
                  replyTo = null;
                  updateReplyBanner();
                }
              },
            }),
          'aria-label': '파일 · 위치 · 도구 공유',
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
