/**
 * 디스코드 스타일 채팅 뷰
 * - 카카오톡 스타일 고속 첨부 시트, 원형 이미지 미리보기 + 테두리 퍼센트 진행 링
 * - 파일 미리보기/이미지 편집/HTML 임시 실행, Google 지도 위치 공유 & UWB 레이더
 * - 실제 키 입력 기반 타이핑 표시, 10분 이내 메시지 삭제 제한, 프로필 사진 반영
 */
import { CONFIG } from '../config.js';
import {
  el,
  icon,
  avatarEl,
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

const DELETE_WINDOW_MS = 10 * 60 * 1000;

/** 디스코드 채팅 메인 영역 렌더링 */
export function renderDiscordChat({
  state,
  prefs,
  channel, // { roomId, kind: 'group'|'dm', name, topic, presence, userId, avatarUrl, typingUsers }
  messages,
  members,
  showMembers,
  initialDraft = '',
  onDraftChange,
  onToggleMembers,
  onOpenMobileNav,
  onSendMessage,
  onOptimisticMessage,
  onUploadFailed,
  onTypingChange,
  onReact,
  onEditMessage,
  onDeleteMessage,
  onFileUploaded,
}) {
  let currentMessages = messages || [];
  let currentMembers = members || [];
  let currentPrefs = prefs || {};
  let replyTo = null;
  let editingMsg = null;
  let searchOpen = false;
  let searchQuery = '';
  let hasInitialRendered = false;
  const seenMsgKeys = new Set();

  // 실제 타이핑 중일 때만 전송되는 정밀 타이핑 상태
  let isTypingActive = false;
  let lastTypingSentAt = 0;
  let typingStopTimer = null;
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

  const stage = el('div', { className: 'main-stage' });

  // 상단 헤더
  const searchInput = el('input', {
    className: 'input-pill',
    type: 'search',
    placeholder: '이 채널에서 검색',
    style: { width: '170px', minHeight: '30px', height: '30px', fontSize: '13px', display: 'none' },
    onInput: (e) => {
      searchQuery = e.target.value.trim().toLowerCase();
      renderMessages(false);
    },
  });

  const topbar = el(
    'header',
    { className: 'chat-topbar' },
    el(
      'button',
      {
        type: 'button',
        className: 'icon-btn mobile-only',
        'aria-label': '채널 목록 열기',
        onClick: onOpenMobileNav,
      },
      icon('back')
    ),
    el(
      'div',
      { className: 'chat-topbar-title' },
      channel.kind === 'group'
        ? el('span', { className: 'channel-hash', text: '#' })
        : avatarEl({
            id: channel.userId || channel.roomId,
            name: channel.name,
            avatarUrl: channel.avatarUrl || lookupAvatar(channel.userId),
            size: 'xs',
            presence: channel.presence || 'online',
          }),
      el('span', { className: 'chat-topbar-name', text: channel.name }),
      channel.topic ? el('span', { className: 'chat-topbar-topic', text: channel.topic }) : null
    ),
    searchInput,
    el(
      'button',
      {
        type: 'button',
        className: 'icon-btn',
        title: '주위 친구 찾기 (UWB 레이더)',
        'aria-label': '주위 친구 찾기',
        onClick: () =>
          openNearbyFinderModal({
            roomId: channel.roomId,
            me: state.me,
            onSendMyLocation: (encoded) => onSendMessage(channel.roomId, encoded, null),
          }),
      },
      icon('radar')
    ),
    el(
      'button',
      {
        type: 'button',
        className: 'icon-btn',
        'aria-label': '메시지 검색',
        onClick: () => {
          searchOpen = !searchOpen;
          searchInput.style.display = searchOpen ? 'block' : 'none';
          if (searchOpen) searchInput.focus();
          else {
            searchQuery = '';
            searchInput.value = '';
            renderMessages(false);
          }
        },
      },
      icon('search')
    ),
    el(
      'button',
      {
        type: 'button',
        className: `icon-btn ${showMembers ? 'active' : ''}`,
        'aria-label': '멤버 목록 표시',
        onClick: onToggleMembers,
      },
      icon('friends')
    )
  );

  // 메시지 스트림 영역
  const msgList = el('div', { className: 'dc-messages scroll-y' });

  const isNearBottom = () => {
    const gap = msgList.scrollHeight - msgList.scrollTop - msgList.clientHeight;
    return gap < 120;
  };

  const calcUnread = (msg) => {
    if (!msg.seq) return 0;
    const readMap = state.memberReadByRoom[channel.roomId] || {};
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
        roomId: channel.roomId,
        file,
        replyToSeq: replySeq,
        imageMaxDim: maxDim,
        onOptimistic: (tempMsg) => {
          if (onOptimisticMessage) {
            onOptimisticMessage(channel.roomId, {
              ...tempMsg,
              senderId: state.me.userId,
              senderName: state.me.displayName,
              senderAvatar: state.me.avatarUrl || state.me.avatarFileId || '',
            });
          }
        },
      });
      if (!res.ok) {
        if (onUploadFailed && res.clientMsgId) onUploadFailed(channel.roomId, res.clientMsgId);
        showToast(res.error || `${file.name} 업로드 실패`);
        return;
      }
      if (onFileUploaded && res.message) {
        onFileUploaded(channel.roomId, res.message);
      }
    };

    // 최대 3개 파일 동시 병렬 업로드로 체감 전송 속도 극대화
    const queue = [...list];
    const workers = Array.from({ length: Math.min(3, queue.length) }, async () => {
      while (queue.length > 0) {
        const next = queue.shift();
        if (next) await runOne(next);
      }
    });
    await Promise.all(workers);
  };

  const renderMessages = (forceScrollBottom = false) => {
    const wasInitialized = hasInitialRendered;
    const shouldStick = forceScrollBottom || isNearBottom();
    const prevScrollTop = msgList.scrollTop;
    const timeFmt = currentPrefs.timeFormat || '12h';
    const allowLargeEmoji = currentPrefs.largeEmoji !== false;
    let hasBrandNew = false;

    msgList.innerHTML = '';

    if (!searchQuery) {
      msgList.appendChild(
        el(
          'div',
          { className: 'dc-welcome' },
          channel.kind === 'group'
            ? el('div', { className: 'dc-welcome-badge', text: '#' })
            : el(
                'div',
                { style: { marginBottom: '10px' } },
                avatarEl({
                  id: channel.userId || channel.roomId,
                  name: channel.name,
                  avatarUrl: channel.avatarUrl || lookupAvatar(channel.userId),
                  size: 'lg',
                  presence: channel.presence,
                })
              ),
          el('h2', { text: channel.kind === 'group' ? `#${channel.name}에 오신 것을 환영해요!` : channel.name }),
          el('p', {
            text:
              channel.kind === 'group'
                ? `#${channel.name} 채널의 시작이에요.`
                : `${channel.name}님과의 다이렉트 메시지입니다.`,
          })
        )
      );
    }

    const filtered = searchQuery
      ? currentMessages.filter((m) => (m.text || m.fileName || '').toLowerCase().includes(searchQuery))
      : currentMessages;

    let lastDateStr = '';

    filtered.forEach((msg, idx) => {
      const dateStr = new Date(msg.createdAt || Date.now()).toLocaleDateString('ko-KR', {
        year: 'numeric',
        month: 'long',
        day: 'numeric',
        weekday: 'short',
      });
      if (dateStr !== lastDateStr) {
        lastDateStr = dateStr;
        msgList.appendChild(el('div', { className: 'dc-date-divider', text: dateStr }));
      }

      const prev = filtered[idx - 1];
      const isMe = String(msg.senderId) === String(state.me.userId);
      const isGrouped =
        prev &&
        String(prev.senderId) === String(msg.senderId) &&
        !msg.replyToSeq &&
        (msg.createdAt || 0) - (prev.createdAt || 0) < 5 * 60 * 1000;

      const unread = calcUnread(msg);
      const senderAvatar = lookupAvatar(msg.senderId, msg.senderAvatar);

      const startReply = () => {
        replyTo = msg;
        editingMsg = null;
        updateReplyBanner();
        textarea.focus();
      };
      const startEdit = () => {
        editingMsg = msg;
        replyTo = null;
        textarea.value = msg.text || '';
        lastObservedInputValue = textarea.value;
        updateComposer();
        updateReplyBanner();
        textarea.focus();
      };
      const doDelete = () => {
        if (!canDeleteMessage(msg)) {
          showToast('보낸 지 10분이 지난 메시지는 삭제할 수 없어요.');
          return;
        }
        onDeleteMessage(channel.roomId, msg.seq);
      };
      const doReact = (emoji) => onReact(channel.roomId, msg.seq, emoji);

      const msgKey = getMsgKey(msg);
      const isBrandNew = hasInitialRendered && !seenMsgKeys.has(msgKey);
      if (isBrandNew) hasBrandNew = true;
      seenMsgKeys.add(msgKey);

      const row = el('div', {
        className: `dc-msg dc-msg-row ${!isGrouped ? 'group-start' : ''} ${isBrandNew ? 'msg-enter' : ''} ${msg._pending ? 'is-pending' : ''}`,
        dataset: { seq: String(msg.seq || '') },
      });

      if (msg.replyToSeq) {
        const orig = currentMessages.find((m) => m.seq === msg.replyToSeq);
        if (orig) {
          const origLoc = parseLocationMessage(orig.text);
          row.appendChild(
            el(
              'div',
              {
                className: 'dc-reply-ref',
                onClick: () => {
                  const target = msgList.querySelector(`.dc-msg[data-seq="${orig.seq}"]`);
                  if (target) {
                    target.scrollIntoView({ behavior: 'smooth', block: 'center' });
                    target.classList.add('msg-highlight');
                    setTimeout(() => target.classList.remove('msg-highlight'), 1000);
                  }
                },
              },
              avatarEl({
                id: orig.senderId,
                name: orig.senderName || '?',
                avatarUrl: lookupAvatar(orig.senderId, orig.senderAvatar),
                size: 'xs',
              }),
              el('strong', { text: `@${orig.senderName || '사용자'}` }),
              el('span', {
                className: 'dc-reply-ref-text',
                text: orig.deletedAt
                  ? '삭제된 메시지입니다'
                  : origLoc
                    ? `위치 공유 · ${origLoc.label}`
                    : orig.text || orig.fileName || '첨부파일',
              })
            )
          );
        }
      }

      if (!isGrouped) {
        row.appendChild(
          el(
            'div',
            { className: 'dc-msg-avatar' },
            avatarEl({
              id: msg.senderId,
              name: msg.senderName || '?',
              avatarUrl: senderAvatar,
              size: 'md',
            })
          )
        );
        row.appendChild(
          el(
            'div',
            { className: 'dc-msg-header' },
            el('span', { className: 'dc-msg-author', text: msg.senderName || '알 수 없음' }),
            el('span', { className: 'dc-msg-time', text: formatTime(msg.createdAt, timeFmt) }),
            msg._failed
              ? el('span', { style: { color: 'var(--danger)', fontSize: '12px', fontWeight: '700' }, text: '! 전송 실패' })
              : !msg._pending && unread > 0
                ? el('span', { className: 'dc-msg-unread', title: `${unread}명 안 읽음`, text: String(unread) })
                : null
          )
        );
      } else {
        row.appendChild(el('span', { className: 'dc-msg-hover-time', text: formatTime(msg.createdAt, timeFmt) }));
      }

      if (msg.deletedAt) {
        row.appendChild(el('div', { className: 'dc-msg-content deleted', text: '삭제된 메시지입니다' }));
      } else {
        const loc = parseLocationMessage(msg.text);
        const isPendingFile =
          msg._pending && (msg.type === 'image' || msg.type === 'video' || msg.type === 'audio' || msg.type === 'file');

        if (loc) {
          row.appendChild(
            renderLocationBubbleCard(loc, () =>
              openLocationViewerModal({ ...loc, senderName: msg.senderName || '친구' })
            )
          );
        } else if (msg.text) {
          const emojiOnly = allowLargeEmoji && !msg.replyToSeq && isEmojiOnly(msg.text);
          const contentEl = el('div', { className: `dc-msg-content ${emojiOnly ? 'emoji-only' : ''}` });
          renderTextWithLinks(contentEl, msg.text);
          if (msg.editedAt) {
            contentEl.appendChild(el('span', { className: 'dc-msg-edited', text: '(수정됨)' }));
          }
          if (isGrouped && unread > 0 && !msg._pending) {
            contentEl.appendChild(
              el('span', {
                className: 'dc-msg-unread',
                style: { marginLeft: '6px' },
                title: `${unread}명 안 읽음`,
                text: String(unread),
              })
            );
          }
          row.appendChild(contentEl);
        }

        if (isPendingFile) {
          row.appendChild(createCircularUploadPreview(msg, filetypeIconPath));
        } else if (msg.type === 'image' && (msg.fileId || msg.fileUrl || msg._localUrl)) {
          const thumb = resolveImagePreviewUrl(msg);
          row.appendChild(
            el('img', {
              className: 'dc-img-embed',
              src: thumb,
              alt: msg.fileName || '사진',
              loading: 'lazy',
              onClick: () =>
                openFilePreviewModal({
                  msg,
                  onSendEditedFile: (editedFile) => sendFilesParallel([editedFile]),
                }),
            })
          );
        } else if ((msg.type === 'video' || msg.type === 'audio' || msg.type === 'file') && (msg.fileId || msg.fileUrl || msg._localUrl)) {
          const isHtml = isHtmlFile(msg.fileName, msg.mimeType);
          const subText = isHtml
            ? `${formatBytes(msg.fileSize)} · 눌러서 임시 실행 및 편집`
            : msg.type === 'video'
              ? `${formatBytes(msg.fileSize)} · 동영상 미리보기`
              : msg.type === 'audio'
                ? `${formatBytes(msg.fileSize)} · 오디오 재생`
                : `${formatBytes(msg.fileSize)} · 미리보기 · 편집`;
          row.appendChild(
            el(
              'button',
              {
                type: 'button',
                className: 'dc-file-embed',
                style: { textAlign: 'left', cursor: 'pointer' },
                onClick: () =>
                  openFilePreviewModal({
                    msg,
                    onSendEditedFile: (editedFile) => sendFilesParallel([editedFile]),
                  }),
              },
              el('img', { src: filetypeIconPath(msg.fileName, msg.mimeType), alt: '파일' }),
              el(
                'div',
                { style: { flex: '1', minWidth: '0' } },
                el('div', { className: 'dc-file-name', text: msg.fileName || '첨부파일' }),
                el('div', { className: 'dc-file-size', text: subText })
              ),
              icon(isHtml ? 'code' : msg.type === 'video' ? 'play' : 'download', 'icon icon-sm')
            )
          );
        }

        if (msg.reactions && msg.reactions.length > 0) {
          row.appendChild(
            el(
              'div',
              { className: 'dc-reactions' },
              msg.reactions.map((r) =>
                el('button', {
                  type: 'button',
                  className: `dc-reaction-chip ${r.users.includes(state.me.userId) ? 'mine' : ''}`,
                  text: `${r.emoji} ${r.users.length}`,
                  onClick: () => doReact(r.emoji),
                })
              )
            )
          );
        }

        // 호버 액션 바 (삭제는 10분 이내에만 표시)
        if (msg.seq > 0) {
          const deletable = canDeleteMessage(msg);
          row.appendChild(
            el(
              'div',
              { className: 'dc-hover-actions' },
              el('button', { type: 'button', title: '좋아요', text: '❤️', onClick: () => doReact('❤️') }),
              el('button', { type: 'button', title: '최고', text: '👍', onClick: () => doReact('👍') }),
              el('button', { type: 'button', title: '답장', onClick: startReply }, icon('reply', 'icon icon-sm')),
              isMe && msg.type === 'text' && !loc
                ? el('button', { type: 'button', title: '수정', onClick: startEdit }, icon('edit', 'icon icon-sm'))
                : null,
              deletable
                ? el(
                    'button',
                    {
                      type: 'button',
                      title: `삭제 (${remainingDeleteMinutes(msg)}분 남음)`,
                      style: { color: 'var(--danger)' },
                      onClick: doDelete,
                    },
                    icon('trash', 'icon icon-sm')
                  )
                : null
            )
          );
        }
      }

      msgList.appendChild(row);
    });

    hasInitialRendered = true;

    if (shouldStick) {
      const useSmooth = wasInitialized && (hasBrandNew || forceScrollBottom) && !currentPrefs.reducedMotion;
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
  const replyBanner = el('div', { className: 'dc-reply-banner', style: { display: 'none' } });
  const composerBox = el('div', { className: 'dc-composer' });

  const updateReplyBanner = () => {
    replyBanner.innerHTML = '';
    if (!replyTo && !editingMsg) {
      replyBanner.style.display = 'none';
      composerBox.classList.remove('has-reply');
      return;
    }
    replyBanner.style.display = 'flex';
    composerBox.classList.add('has-reply');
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

  const textarea = el('textarea', {
    rows: '1',
    enterkeyhint: currentPrefs.enterToSend !== false ? 'send' : 'enter',
    placeholder:
      channel.kind === 'group' ? `#${channel.name}에 메시지 보내기` : `@${channel.name}에게 메시지 보내기`,
  });
  if (initialDraft) {
    textarea.value = initialDraft;
  }

  const preventFocusLoss = (e) => {
    if (currentPrefs.keepKeyboardOpen !== false) {
      e.preventDefault();
    }
  };

  const sendBtn = el(
    'button',
    {
      type: 'button',
      className: 'dc-send-btn',
      'aria-label': '전송',
      onMouseDown: preventFocusLoss,
      onPointerDown: preventFocusLoss,
      onClick: () => handleSend(),
    },
    icon('send', 'icon icon-sm')
  );

  const updateComposer = () => {
    textarea.style.height = 'auto';
    textarea.style.height = textarea.value ? `${Math.min(textarea.scrollHeight, 120)}px` : '';
    sendBtn.classList.toggle('ready', textarea.value.trim().length > 0);
  };

  const setTypingState = (active) => {
    if (!onTypingChange || currentPrefs.sendTypingIndicator === false) return;
    clearTimeout(typingStopTimer);
    if (active) {
      const now = Date.now();
      if (!isTypingActive || now - lastTypingSentAt > 1800) {
        isTypingActive = true;
        lastTypingSentAt = now;
        onTypingChange(channel.roomId, true);
      }
      typingStopTimer = setTimeout(() => {
        if (isTypingActive) {
          isTypingActive = false;
          onTypingChange(channel.roomId, false);
        }
      }, 1500);
    } else if (isTypingActive) {
      isTypingActive = false;
      onTypingChange(channel.roomId, false);
    }
  };

  textarea.addEventListener('focus', () => {
    // 포커스만으로는 타이핑 중을 보내지 않고 스크롤만 유지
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
    updateComposer();
    if (onDraftChange) onDraftChange(channel.roomId, val);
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
      handleSend();
      requestAnimationFrame(() => {
        textarea.value = '';
        lastObservedInputValue = '';
        updateComposer();
      });
    }
  });

  const handleSend = () => {
    const text = textarea.value.trim();
    if (!text) return;
    setTypingState(false);
    if (editingMsg) {
      onEditMessage(channel.roomId, editingMsg.seq, text);
      editingMsg = null;
    } else {
      onSendMessage(channel.roomId, text, replyTo?.seq || null);
      if (currentPrefs.sound !== false) {
        playChime(currentPrefs.soundStyle || 'chime');
      }
      replyTo = null;
    }
    textarea.value = '';
    lastObservedInputValue = '';
    if (onDraftChange) onDraftChange(channel.roomId, '');
    updateComposer();
    updateReplyBanner();
    if (currentPrefs.keepKeyboardOpen !== false && document.activeElement !== textarea) {
      textarea.focus({ preventScroll: true });
    }
  };

  composerBox.append(
    el(
      'button',
      {
        type: 'button',
        className: 'icon-btn',
        'aria-label': '파일 · 위치 · 도구 공유',
        onClick: () =>
          openRichShareSheet({
            roomId: channel.roomId,
            me: state.me,
            onSendFiles: sendFilesParallel,
            onSendLocationText: (encoded) => {
              onSendMessage(channel.roomId, encoded, replyTo?.seq || null);
              if (replyTo) {
                replyTo = null;
                updateReplyBanner();
              }
            },
          }),
      },
      icon('plus')
    ),
    textarea,
    sendBtn
  );

  // 하단 입력 중 표시 바
  const typingBar = el('div', { className: 'dc-typing-bar' });
  const renderTyping = (typingUsers = []) => {
    typingBar.innerHTML = '';
    if (typingUsers && typingUsers.length > 0) {
      typingBar.append(
        el(
          'span',
          { className: 'typing-dots' },
          el('span', { className: 'typing-dot' }),
          el('span', { className: 'typing-dot' }),
          el('span', { className: 'typing-dot' })
        ),
        el('strong', { style: { color: 'var(--text-strong)' }, text: typingUsers.join(', ') }),
        el('span', { text: '님이 입력하고 있어요…' })
      );
    }
  };
  renderTyping(channel.typingUsers || []);

  const chatCol = el(
    'div',
    { className: 'chat-column' },
    msgList,
    el('div', { className: 'dc-composer-wrap' }, replyBanner, composerBox, typingBar)
  );

  // 우측 멤버 목록 사이드바
  const split = el('div', { className: 'chat-body-split' }, chatCol);
  if (showMembers) {
    const memSidebar = el(
      'aside',
      { className: 'members-sidebar scroll-y' },
      el('div', { className: 'members-group-title', text: `멤버 — ${currentMembers.length}` }),
      currentMembers.map((m) =>
        el(
          'div',
          { className: 'member-row' },
          avatarEl({
            id: m.userId,
            name: m.displayName,
            avatarUrl: m.avatarUrl || m.avatarFileId || '',
            size: 'sm',
            presence: 'online',
          }),
          el('div', { style: { fontSize: '14px', fontWeight: '600', color: 'var(--text-strong)' }, text: m.displayName })
        )
      )
    );
    split.appendChild(memSidebar);
  }

  stage.append(topbar, split);
  updateComposer();
  renderMessages(true);

  stage._chatApi = {
    roomId: channel.roomId,
    patchMessages(nextMessages, nextMembers, forceBottom = false) {
      currentMessages = nextMessages || [];
      if (nextMembers) currentMembers = nextMembers;
      renderMessages(forceBottom);
    },
    patchTyping(nextTypingUsers) {
      renderTyping(nextTypingUsers || []);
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

  return stage;
}
