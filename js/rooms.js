/**
 * 채팅 목록 화면 및 방 정보 화면
 */
import {
  el,
  icon,
  avatarEl,
  openSheet,
  formatTime,
  formatBytes,
  filetypeIconPath,
  openLightbox,
  showToast,
} from './ui/dom.js';

/** 채팅 목록 탭 렌더링 */
export function renderRoomsTab({
  state,
  connectionStatus,
  onOpenRoom,
  onCreateChat,
  onTogglePin,
  onToggleMute,
  onLeaveRoom,
}) {
  let query = '';
  const screen = el('div', { className: 'screen screen-tabs-pad' });

  const statusPill =
    connectionStatus === 'reconnecting'
      ? el('span', { className: 'status-pill' }, el('span', { className: 'status-dot warn' }), '연결 중…')
      : null;

  const navBar = el(
    'header',
    { className: 'nav-bar' },
    el('div', { className: 'nav-left' }, statusPill),
    el('div', { className: 'nav-title-center', text: '채팅' }),
    el(
      'div',
      { className: 'nav-right' },
      el(
        'button',
        {
          className: 'icon-btn',
          type: 'button',
          'aria-label': '새 채팅',
          onClick: () => openNewChatSheet({ friends: state.friends, onCreateChat }),
        },
        icon('compose')
      )
    )
  );

  const scroller = el('div', { className: 'scroll-y', style: { flex: '1' } });
  scroller.addEventListener('scroll', () => {
    navBar.classList.toggle('scrolled', scroller.scrollTop > 36);
  });

  const listWrap = el('div');

  const renderList = () => {
    listWrap.innerHTML = '';
    const sorted = [...state.rooms]
      .filter((r) => !query || r.title.toLowerCase().includes(query) || (r.lastMessagePreview || '').toLowerCase().includes(query))
      .sort((a, b) => {
        if (a.pinned !== b.pinned) return a.pinned ? -1 : 1;
        return (b.lastMessageAt || 0) - (a.lastMessageAt || 0);
      });

    if (sorted.length === 0) {
      listWrap.appendChild(
        el(
          'div',
          { className: 'empty-state' },
          el('img', { src: 'assets/illustrations/empty-chats.svg', alt: '채팅 없음' }),
          el('h3', { text: query ? '일치하는 대화가 없어요' : '아직 시작한 대화가 없어요' }),
          el('p', { text: '오른쪽 위 연필 버튼을 눌러 친구와 대화를 시작해 보세요.' })
        )
      );
      return;
    }

    for (const room of sorted) {
      const otherMember = room.type === 'dm' ? room.members.find((m) => m.userId !== state.me.userId) : null;
      const roomAvatarId = otherMember ? otherMember.userId : room.roomId;
      const cell = el(
        'div',
        {
          className: 'room-cell pressable',
          role: 'button',
          tabindex: '0',
          onClick: () => onOpenRoom(room.roomId),
          onContextmenu: (e) => {
            e.preventDefault();
            openRoomQuickMenu(room, { onTogglePin, onToggleMute, onLeaveRoom });
          },
        },
        avatarEl({ id: roomAvatarId, name: room.title, size: 'md' }),
        el(
          'div',
          { className: 'room-cell-body' },
          el(
            'div',
            { className: 'room-cell-top' },
            el(
              'div',
              { className: 'room-cell-name-wrap' },
              el('span', { className: 'room-cell-name', text: room.title }),
              room.type === 'group'
                ? el('span', { className: 'room-member-count', text: String(room.members.length) })
                : null,
              room.pinned ? icon('pin', 'icon icon-sm') : null,
              room.muted ? icon('bell-off', 'icon icon-sm') : null
            ),
            el('span', { className: 'room-cell-time', text: formatTime(room.lastMessageAt) })
          ),
          el(
            'div',
            { className: 'room-cell-bottom' },
            el('div', {
              className: 'room-cell-preview',
              text:
                room.typingUsers && room.typingUsers.length > 0
                  ? `${room.typingUsers[0]} 님이 입력 중…`
                  : room.lastMessagePreview || '대화를 시작해 보세요',
              style:
                room.typingUsers && room.typingUsers.length > 0
                  ? { color: 'var(--accent)', fontWeight: '500' }
                  : null,
            }),
            room.unreadCount > 0
              ? el('span', {
                  className: 'badge',
                  text: room.unreadCount > 99 ? '99+' : String(room.unreadCount),
                })
              : null
          )
        )
      );
      listWrap.appendChild(cell);
    }
  };

  const searchInput = el('input', {
    type: 'search',
    placeholder: '채팅방·메시지 검색',
    onInput: (e) => {
      query = e.target.value.trim().toLowerCase();
      renderList();
    },
  });

  scroller.appendChild(
    el('div', { className: 'large-title-wrap' }, el('h1', { className: 'large-title', text: '채팅' }))
  );
  scroller.appendChild(el('div', { className: 'search-box' }, icon('search', 'icon icon-sm'), searchInput));
  scroller.appendChild(listWrap);

  renderList();
  screen.append(navBar, scroller);
  return screen;
}

/** 채팅방 롱프레스/우클릭 빠른 액션 시트 */
function openRoomQuickMenu(room, { onTogglePin, onToggleMute, onLeaveRoom }) {
  let closeSheet;
  const content = el(
    'div',
    { className: 'list-card' },
    el(
      'button',
      {
        type: 'button',
        className: 'list-row pressable',
        onClick: () => {
          onTogglePin(room.roomId);
          closeSheet();
        },
      },
      icon('pin'),
      el('span', { className: 'list-row-main', text: room.pinned ? '상단 고정 해제' : '채팅방 상단 고정' })
    ),
    el(
      'button',
      {
        type: 'button',
        className: 'list-row pressable',
        onClick: () => {
          onToggleMute(room.roomId);
          closeSheet();
        },
      },
      icon(room.muted ? 'bell' : 'bell-off'),
      el('span', { className: 'list-row-main', text: room.muted ? '알림 켜기' : '알림 끄기' })
    ),
    el(
      'button',
      {
        type: 'button',
        className: 'list-row pressable',
        style: { color: 'var(--danger)' },
        onClick: () => {
          onLeaveRoom(room.roomId);
          closeSheet();
        },
      },
      icon('trash'),
      el('span', { className: 'list-row-main', text: '채팅방 나가기' })
    )
  );
  closeSheet = openSheet({ title: room.title, content });
}

/** 새 채팅(1:1 또는 그룹) 만들기 시트 */
function openNewChatSheet({ friends, onCreateChat }) {
  let closeSheet;
  const selected = new Set();
  const titleInput = el('input', {
    className: 'input-pill',
    type: 'text',
    placeholder: '그룹방 이름 (2명 이상 선택 시)',
    style: { marginBottom: '12px', display: 'none' },
  });
  const startBtn = el('button', {
    type: 'button',
    className: 'btn btn-primary btn-block',
    text: '대화 시작',
    disabled: true,
    onClick: () => {
      onCreateChat([...selected], titleInput.value.trim());
      closeSheet();
    },
  });

  const list = el('div', { className: 'list-card', style: { marginBottom: '14px' } });
  for (const f of friends) {
    const check = el('span', {
      style: {
        width: '22px',
        height: '22px',
        borderRadius: '50%',
        border: '1.8px solid var(--separator)',
        display: 'inline-flex',
        alignItems: 'center',
        justifyContent: 'center',
        color: '#fff',
      },
    });
    const row = el(
      'button',
      {
        type: 'button',
        className: 'list-row pressable',
        onClick: () => {
          if (selected.has(f.userId)) {
            selected.delete(f.userId);
            check.style.background = 'transparent';
            check.style.borderColor = 'var(--separator)';
            check.innerHTML = '';
          } else {
            selected.add(f.userId);
            check.style.background = 'var(--accent)';
            check.style.borderColor = 'var(--accent)';
            check.appendChild(icon('check', 'icon icon-sm'));
          }
          titleInput.style.display = selected.size >= 2 ? 'block' : 'none';
          startBtn.disabled = selected.size === 0;
          startBtn.textContent = selected.size >= 2 ? `그룹 채팅 시작 (${selected.size}명)` : '1:1 채팅 시작';
        },
      },
      avatarEl({ id: f.userId, name: f.displayName, size: 'sm' }),
      el(
        'div',
        { className: 'list-row-main' },
        el('div', { className: 'list-row-title', text: f.displayName }),
        el('div', { className: 'list-row-sub', text: `@${f.loginId}` })
      ),
      check
    );
    list.appendChild(row);
  }

  closeSheet = openSheet({
    title: '새 채팅',
    content: el('div', {}, titleInput, list, startBtn),
  });
}

/** 방 정보 화면 (멤버 목록, 사진·동영상/파일 모아보기, 알림 끄기, 나가기) */
export function renderRoomInfoScreen({ room, messages, onBack, onToggleMute, onLeaveRoom }) {
  let mediaTab = 'media'; // media | files
  const screen = el('div', { className: 'screen screen-grouped screen-push' });

  const navBar = el(
    'header',
    { className: 'nav-bar always-title scrolled' },
    el(
      'div',
      { className: 'nav-left' },
      el('button', { className: 'icon-btn', type: 'button', 'aria-label': '뒤로', onClick: onBack }, icon('back'))
    ),
    el('div', { className: 'nav-title-center', text: '채팅방 정보' }),
    el('div', { className: 'nav-right' })
  );

  const mediaWrap = el('div');
  const renderMediaTab = () => {
    mediaWrap.innerHTML = '';
    if (mediaTab === 'media') {
      const photos = messages.filter((m) => m.type === 'image' || m.type === 'video');
      if (photos.length === 0) {
        mediaWrap.appendChild(
          el('div', { style: { padding: '20px', textAlign: 'center', color: 'var(--text-secondary)', fontSize: '14px' }, text: '공유된 사진·동영상이 없어요' })
        );
      } else {
        const grid = el('div', {
          style: { display: 'grid', gridTemplateColumns: 'repeat(3, 1fr)', gap: '6px', padding: '10px' },
        });
        for (const p of photos) {
          grid.appendChild(
            el('img', {
              src: p.imageUrl,
              alt: p.fileName || '사진',
              style: { width: '100%', aspectRatio: '1', objectFit: 'cover', borderRadius: '10px', cursor: 'pointer' },
              onClick: () => openLightbox({ src: p.imageUrl, caption: p.fileName }),
            })
          );
        }
        mediaWrap.appendChild(grid);
      }
    } else {
      const files = messages.filter((m) => m.type === 'file');
      if (files.length === 0) {
        mediaWrap.appendChild(
          el('div', { style: { padding: '20px', textAlign: 'center', color: 'var(--text-secondary)', fontSize: '14px' }, text: '공유된 파일이 없어요' })
        );
      } else {
        for (const f of files) {
          mediaWrap.appendChild(
            el(
              'button',
              {
                type: 'button',
                className: 'list-row pressable',
                onClick: () => showToast(`${f.fileName} 다운로드 준비`),
              },
              el('img', { src: filetypeIconPath(f.fileName, f.mimeType), style: { width: '36px', height: '36px' } }),
              el(
                'div',
                { className: 'list-row-main' },
                el('div', { className: 'list-row-title', text: f.fileName }),
                el('div', { className: 'list-row-sub', text: formatBytes(f.fileSize) })
              ),
              icon('download', 'icon icon-sm')
            )
          );
        }
      }
    }
  };

  const segMedia = el('button', { type: 'button', className: 'active', text: '사진·동영상' });
  const segFiles = el('button', { type: 'button', text: '파일' });
  segMedia.onclick = () => {
    mediaTab = 'media';
    segMedia.classList.add('active');
    segFiles.classList.remove('active');
    renderMediaTab();
  };
  segFiles.onclick = () => {
    mediaTab = 'files';
    segFiles.classList.add('active');
    segMedia.classList.remove('active');
    renderMediaTab();
  };

  renderMediaTab();

  const muteSwitch = el('button', {
    type: 'button',
    className: 'ios-switch',
    role: 'switch',
    'aria-checked': String(Boolean(room.muted)),
    onClick: () => {
      onToggleMute(room.roomId);
      muteSwitch.setAttribute('aria-checked', String(Boolean(room.muted)));
    },
  });

  const body = el(
    'div',
    { className: 'scroll-y', style: { flex: '1', padding: '20px 0 32px' } },
    el(
      'div',
      { style: { display: 'flex', flexDirection: 'column', alignItems: 'center', gap: '8px', marginBottom: '22px' } },
      avatarEl({ id: room.roomId, name: room.title, size: 'xl' }),
      el('div', { style: { fontSize: '22px', fontWeight: '700' }, text: room.title }),
      el('div', { style: { fontSize: '13px', color: 'var(--text-secondary)' }, text: `멤버 ${room.members.length}명` })
    ),
    el(
      'div',
      { className: 'list-section' },
      el('div', { className: 'list-section-title', text: '멤버' }),
      el(
        'div',
        { className: 'list-card' },
        room.members.map((m) =>
          el(
            'div',
            { className: 'list-row' },
            avatarEl({ id: m.userId, name: m.displayName, size: 'sm' }),
            el('div', { className: 'list-row-main', text: m.displayName })
          )
        )
      )
    ),
    el(
      'div',
      { className: 'list-section' },
      el('div', { className: 'list-section-title', text: '공유 보관함' }),
      el(
        'div',
        { className: 'list-card', style: { padding: '10px' } },
        el('div', { className: 'segmented', style: { marginBottom: '6px' } }, segMedia, segFiles),
        mediaWrap
      )
    ),
    el(
      'div',
      { className: 'list-section' },
      el(
        'div',
        { className: 'list-card' },
        el(
          'div',
          { className: 'list-row' },
          icon('bell-off'),
          el('div', { className: 'list-row-main', text: '이 방 알림 끄기' }),
          muteSwitch
        ),
        el(
          'button',
          {
            type: 'button',
            className: 'list-row pressable',
            style: { color: 'var(--danger)' },
            onClick: () => {
              onLeaveRoom(room.roomId);
              onBack();
            },
          },
          icon('logout'),
          el('div', { className: 'list-row-main', text: '채팅방 나가기' })
        )
      )
    )
  );

  screen.append(navBar, body);
  requestAnimationFrame(() => screen.classList.add('visible'));
  return screen;
}
