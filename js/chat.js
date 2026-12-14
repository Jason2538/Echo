/**
 * 디스코드 스타일 채팅 뷰 (실제 GAS 백엔드 연동)
 * - 인플레이스 DOM 패치(patchMessages / patchTyping)로 모바일·태블릿 키보드 깜빡임/사라짐 완전 해결
 * - 낙관적 UI, 입력 중 스로틀, 읽음 처리, Drive 대용량 파일 업로드, 확장 설정 반영
 */
import { CONFIG } from '../config.js';
import {
  el,
  icon,
  avatarEl,
  openSheet,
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

const REACTIONS = ['❤️', '👍', '😂', '😮', '😢', '🙏'];

function driveThumbUrl(fileId) {
  return `https://drive.google.com/thumbnail?id=${encodeURIComponent(fileId)}&sz=w1000`;
}

function driveDownloadUrl(fileId) {
  return `https://drive.google.com/uc?export=download&id=${encodeURIComponent(fileId)}`;
}

function drivePreviewUrl(fileId) {
  return `https://drive.google.com/file/d/${encodeURIComponent(fileId)}/preview`;
}

/** 디스코드 채팅 메인 영역 렌더링 */
export function renderDiscordChat({
  state,
  prefs,
  channel, // { roomId, kind: 'group'|'dm', name, topic, presence, userId, typingUsers }
  messages,
  members,
  showMembers,
  initialDraft = '',
  onDraftChange,
  onToggleMembers,
  onOpenMobileNav,
  onSendMessage,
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
  let lastTypingSent = 0;
  let typingStopTimer = null;
  let hasInitialRendered = false;
  const seenMsgKeys = new Set();

  const getMsgKey = (m) => (m.clientMsgId ? `c:${m.clientMsgId}` : m.seq ? `s:${m.seq}` : `t:${m.createdAt}:${m.senderId}`);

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
    const others = currentMembers.filter((m) => m.userId !== msg.senderId);
    return others.filter((m) => (readMap[m.userId] ?? m.lastReadSeq ?? 0) < msg.seq).length;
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
      const isMe = msg.senderId === state.me.userId;
      const isGrouped =
        prev &&
        prev.senderId === msg.senderId &&
        !msg.replyToSeq &&
        (msg.createdAt || 0) - (prev.createdAt || 0) < 5 * 60 * 1000;

      const unread = calcUnread(msg);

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
        updateComposer();
        updateReplyBanner();
        textarea.focus();
      };
      const doDelete = () => onDeleteMessage(channel.roomId, msg.seq);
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
              avatarEl({ id: orig.senderId, name: orig.senderName || '?', size: 'xs' }),
              el('strong', { text: `@${orig.senderName || '사용자'}` }),
              el('span', {
                className: 'dc-reply-ref-text',
                text: orig.deletedAt ? '삭제된 메시지입니다' : orig.text || orig.fileName || '첨부파일',
              })
            )
          );
        }
      }

      if (!isGrouped) {
        row.appendChild(
          el('div', { className: 'dc-msg-avatar' }, avatarEl({ id: msg.senderId, name: msg.senderName || '?', size: 'md' }))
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
        if (msg.text) {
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

        if (msg.type === 'image' && msg.fileId) {
          const thumb = driveThumbUrl(msg.fileId);
          row.appendChild(
            el('img', {
              className: 'dc-img-embed',
              src: thumb,
              alt: msg.fileName || '사진',
              loading: 'lazy',
              onClick: () => openLightbox({ src: thumb, caption: msg.fileName }),
            })
          );
        } else if (msg.type === 'video' && msg.fileId) {
          row.appendChild(
            el(
              'a',
              {
                className: 'dc-file-embed',
                href: drivePreviewUrl(msg.fileId),
                target: '_blank',
                rel: 'noopener noreferrer',
              },
              el('img', { src: 'assets/filetypes/video.svg', alt: '동영상' }),
              el(
                'div',
                { style: { flex: '1', minWidth: '0' } },
                el('div', { className: 'dc-file-name', text: msg.fileName || '동영상' }),
                el('div', { className: 'dc-file-size', text: `${formatBytes(msg.fileSize)} · 미리보기 열기` })
              ),
              icon('play', 'icon icon-sm')
            )
          );
        } else if (msg.type === 'file' && msg.fileId) {
          row.appendChild(
            el(
              'a',
              {
                className: 'dc-file-embed',
                href: driveDownloadUrl(msg.fileId),
                target: '_blank',
                rel: 'noopener noreferrer',
              },
              el('img', { src: filetypeIconPath(msg.fileName, msg.mimeType), alt: '파일' }),
              el(
                'div',
                { style: { flex: '1', minWidth: '0' } },
                el('div', { className: 'dc-file-name', text: msg.fileName }),
                el('div', { className: 'dc-file-size', text: formatBytes(msg.fileSize) })
              ),
              icon('download', 'icon icon-sm')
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

        // 호버 액션 바
        if (msg.seq > 0) {
          row.appendChild(
            el(
              'div',
              { className: 'dc-hover-actions' },
              el('button', { type: 'button', title: '좋아요', text: '❤️', onClick: () => doReact('❤️') }),
              el('button', { type: 'button', title: '최고', text: '👍', onClick: () => doReact('👍') }),
              el('button', { type: 'button', title: '답장', onClick: startReply }, icon('reply', 'icon icon-sm')),
              isMe && msg.type === 'text'
                ? el('button', { type: 'button', title: '수정', onClick: startEdit }, icon('edit', 'icon icon-sm'))
                : null,
              isMe
                ? el(
                    'button',
                    { type: 'button', title: '삭제', style: { color: 'var(--danger)' }, onClick: doDelete },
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

  // 업로드 진행률 바
  const uploadBar = el('div', {
    className: 'dc-reply-banner',
    style: { display: 'none', color: 'var(--text-strong)' },
  });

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

  // 모바일/태블릿에서 전송 버튼 터치 시 textarea 포커스를 빼앗아 키보드가 내려가는 현상 방지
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

  textarea.addEventListener('focus', () => {
    // 키보드가 올라올 때 메시지 목록 하단 유지 (DOM 재생성 없이 스크롤만 맞춤)
    setTimeout(() => {
      if (isNearBottom()) msgList.scrollTop = msgList.scrollHeight;
    }, 180);
  });

  textarea.addEventListener('input', () => {
    updateComposer();
    if (onDraftChange) onDraftChange(channel.roomId, textarea.value);
    if (!onTypingChange || currentPrefs.sendTypingIndicator === false) return;
    const hasText = textarea.value.trim().length > 0;
    if (hasText) {
      if (Date.now() - lastTypingSent > 2500) {
        lastTypingSent = Date.now();
        onTypingChange(channel.roomId, true);
      }
      clearTimeout(typingStopTimer);
      typingStopTimer = setTimeout(() => onTypingChange(channel.roomId, false), 4000);
    } else {
      clearTimeout(typingStopTimer);
      onTypingChange(channel.roomId, false);
    }
  });

  textarea.addEventListener('keydown', (e) => {
    const enterToSend = currentPrefs.enterToSend !== false;
    if (enterToSend && e.key === 'Enter' && !e.shiftKey && !e.isComposing && e.keyCode !== 229) {
      e.preventDefault();
      handleSend();
      requestAnimationFrame(() => {
        textarea.value = '';
        updateComposer();
      });
    }
  });

  const handleSend = () => {
    const text = textarea.value.trim();
    if (!text) return;
    clearTimeout(typingStopTimer);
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
    if (onDraftChange) onDraftChange(channel.roomId, '');
    updateComposer();
    updateReplyBanner();
    if (currentPrefs.keepKeyboardOpen !== false && document.activeElement !== textarea) {
      textarea.focus({ preventScroll: true });
    }
  };

  // 숨겨진 파일 선택기 + 대용량 Drive 업로드 실행
  const fileInput = el('input', {
    type: 'file',
    multiple: true,
    style: { display: 'none' },
    onChange: async (e) => {
      const files = Array.from(e.target.files || []);
      fileInput.value = '';
      for (const rawFile of files) {
        await runUpload(rawFile, false);
      }
    },
  });

  const photoInput = el('input', {
    type: 'file',
    accept: 'image/*,video/*',
    multiple: true,
    style: { display: 'none' },
    onChange: async (e) => {
      const files = Array.from(e.target.files || []);
      photoInput.value = '';
      for (const rawFile of files) {
        await runUpload(rawFile, rawFile.type.startsWith('image/'));
      }
    },
  });

  async function runUpload(rawFile, compressImage) {
    let fileToSend = rawFile;
    if (compressImage && currentPrefs.imageQuality !== 'original') {
      const maxDim =
        currentPrefs.imageQuality === 'balanced'
          ? CONFIG.UPLOAD.BALANCED_MAX_DIM
          : CONFIG.UPLOAD.HIGH_QUALITY_MAX_DIM;
      try {
        fileToSend = await resizeImageFile(rawFile, maxDim);
      } catch {}
    }
    const ctrl = new AbortController();
    uploadBar.style.display = 'flex';
    uploadBar.innerHTML = '';
    const statusText = el('span', { text: `${fileToSend.name} 업로드 준비 중…` });
    const cancelBtn = el('button', {
      type: 'button',
      className: 'btn btn-secondary',
      style: { minHeight: '26px', padding: '0 10px', fontSize: '12px' },
      text: '취소',
      onClick: () => ctrl.abort(),
    });
    uploadBar.append(statusText, cancelBtn);
    const res = await uploadFileToRoom({
      roomId: channel.roomId,
      file: fileToSend,
      replyToSeq: replyTo?.seq || null,
      signal: ctrl.signal,
      onProgress: ({ pct, speed, mode }) => {
        statusText.textContent = `${fileToSend.name} · ${pct}% (${formatBytes(speed)}/s · ${mode === 'direct' ? '직접' : '릴레이'})`;
      },
    });
    uploadBar.style.display = 'none';
    if (!res.ok) {
      showToast(res.error || '업로드 실패');
      return;
    }
    showToast(`업로드 완료 (${res.mode === 'direct' ? 'Drive 직접 전송' : '릴레이 전송'})`);
    if (onFileUploaded && res.message) onFileUploaded(channel.roomId, res.message);
  }

  composerBox.append(
    fileInput,
    photoInput,
    el(
      'button',
      {
        type: 'button',
        className: 'icon-btn',
        'aria-label': '파일 업로드',
        onClick: () => openAttachModal({ onPickPhoto: () => photoInput.click(), onPickFile: () => fileInput.click() }),
      },
      icon('plus')
    ),
    textarea,
    sendBtn
  );

  // 하단 입력 중 표시 바 (인플레이스 갱신 지원)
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
    el('div', { className: 'dc-composer-wrap' }, uploadBar, replyBanner, composerBox, typingBar)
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
          avatarEl({ id: m.userId, name: m.displayName, size: 'sm', presence: 'online' }),
          el('div', { style: { fontSize: '14px', fontWeight: '600', color: 'var(--text-strong)' }, text: m.displayName })
        )
      )
    );
    split.appendChild(memSidebar);
  }

  stage.append(topbar, split);
  updateComposer();
  renderMessages(true);

  // 키보드/입력창을 파괴하지 않고 메시지·타이핑·설정만 인플레이스 패치하는 API 노출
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

function openAttachModal({ onPickPhoto, onPickFile }) {
  let close;
  const content = el(
    'div',
    { className: 'list-card' },
    el(
      'button',
      {
        type: 'button',
        className: 'list-row pressable',
        onClick: () => {
          close();
          onPickPhoto();
        },
      },
      icon('photo'),
      el('div', { className: 'list-row-main', text: '사진 · 동영상 (설정 화질로 자동 최적화)' })
    ),
    el(
      'button',
      {
        type: 'button',
        className: 'list-row pressable',
        onClick: () => {
          close();
          onPickFile();
        },
      },
      icon('file'),
      el('div', { className: 'list-row-main', text: '원본 파일 / 대용량 파일 (Google Drive)' })
    )
  );
  close = openSheet({ title: '파일 첨부', content });
}
