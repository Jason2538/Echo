/**
 * 친구 탭 화면 — 큰 제목, 검색, 내 프로필 카드, 즐겨찾기, 초성 섹션 인덱스, 친구 추가/프로필 시트
 */
import {
  el,
  icon,
  avatarEl,
  openSheet,
  showToast,
  getInitialConsonant,
} from './ui/dom.js';

/** 친구 화면 렌더링 */
export function renderFriendsTab({ state, onStartDm, onAddFriend, onToggleFavorite }) {
  let query = '';
  const screen = el('div', { className: 'screen screen-tabs-pad' });

  const navBar = el(
    'header',
    { className: 'nav-bar' },
    el('div', { className: 'nav-left' }),
    el('div', { className: 'nav-title-center', text: '친구' }),
    el(
      'div',
      { className: 'nav-right' },
      el(
        'button',
        {
          className: 'icon-btn',
          type: 'button',
          'aria-label': '친구 추가',
          onClick: () => openAddFriendSheet({ onAddFriend }),
        },
        icon('user-add')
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

    // 내 프로필 카드
    const myCard = el(
      'div',
      { className: 'list-section', style: { marginTop: '4px' } },
      el(
        'div',
        { className: 'list-card', style: { background: 'var(--bg-grouped)' } },
        el(
          'div',
          { className: 'list-row' },
          avatarEl({ id: state.me.userId, name: state.me.displayName, size: 'md' }),
          el(
            'div',
            { className: 'list-row-main' },
            el('div', { className: 'list-row-title', style: { fontWeight: '700' }, text: state.me.displayName }),
            el('div', { className: 'list-row-sub', text: state.me.statusMessage || `@${state.me.loginId}` })
          ),
          el('span', { className: 'status-pill', text: `@${state.me.loginId}` })
        )
      )
    );
    listWrap.appendChild(myCard);

    const filtered = state.friends
      .filter((f) =>
        !query ||
        f.displayName.toLowerCase().includes(query) ||
        f.loginId.toLowerCase().includes(query)
      )
      .sort((a, b) => a.displayName.localeCompare(b.displayName, 'ko'));

    if (filtered.length === 0) {
      listWrap.appendChild(
        el(
          'div',
          { className: 'empty-state' },
          el('img', { src: 'assets/illustrations/empty-friends.svg', alt: '친구 없음' }),
          el('h3', { text: query ? '검색 결과가 없어요' : '아직 추가한 친구가 없어요' }),
          el('p', { text: '오른쪽 위 사람 추가 버튼으로 아이디를 검색해 친구를 추가해 보세요.' })
        )
      );
      return;
    }

    // 즐겨찾기 섹션
    const favorites = filtered.filter((f) => f.favorite);
    if (favorites.length > 0 && !query) {
      listWrap.appendChild(el('div', { className: 'friend-section-header', text: `즐겨찾기 · ${favorites.length}` }));
      for (const f of favorites) {
        listWrap.appendChild(friendRow(f, { onStartDm, onToggleFavorite }));
      }
    }

    // 초성별 그룹핑
    const groups = new Map();
    for (const f of filtered) {
      const ch = getInitialConsonant(f.displayName);
      if (!groups.has(ch)) groups.set(ch, []);
      groups.get(ch).push(f);
    }

    for (const [ch, items] of groups.entries()) {
      const secHeader = el('div', {
        className: 'friend-section-header',
        dataset: { initial: ch },
        text: ch,
      });
      listWrap.appendChild(secHeader);
      for (const f of items) {
        listWrap.appendChild(friendRow(f, { onStartDm, onToggleFavorite }));
      }
    }
  };

  const searchInput = el('input', {
    type: 'search',
    placeholder: '이름 또는 아이디 검색',
    onInput: (e) => {
      query = e.target.value.trim().toLowerCase();
      renderList();
    },
  });

  scroller.appendChild(
    el('div', { className: 'large-title-wrap' }, el('h1', { className: 'large-title', text: '친구' }))
  );
  scroller.appendChild(el('div', { className: 'search-box' }, icon('search', 'icon icon-sm'), searchInput));
  scroller.appendChild(listWrap);

  renderList();

  // 우측 초성 인덱스 레일
  const initials = [...new Set(state.friends.map((f) => getInitialConsonant(f.displayName)))].sort((a, b) =>
    a.localeCompare(b, 'ko')
  );
  const rail = el(
    'div',
    { className: 'index-rail', 'aria-hidden': 'true' },
    initials.map((ch) =>
      el('button', {
        type: 'button',
        text: ch,
        onClick: () => {
          const target = listWrap.querySelector(`[data-initial="${ch}"]`);
          target?.scrollIntoView({ behavior: 'smooth', block: 'start' });
        },
      })
    )
  );

  screen.append(navBar, scroller, rail);
  return screen;
}

/** 친구 1행 렌더링 */
function friendRow(friend, { onStartDm, onToggleFavorite }) {
  return el(
    'button',
    {
      type: 'button',
      className: 'list-row pressable',
      onClick: () => openFriendProfileSheet(friend, { onStartDm, onToggleFavorite }),
    },
    avatarEl({ id: friend.userId, name: friend.displayName, size: 'md' }),
    el(
      'div',
      { className: 'list-row-main' },
      el('div', { className: 'list-row-title', text: friend.displayName }),
      el('div', { className: 'list-row-sub', text: friend.statusMessage || `@${friend.loginId}` })
    ),
    friend.favorite
      ? icon('star-fill', 'icon icon-sm')
      : null
  );
}

/** 친구 프로필 바텀 시트 */
function openFriendProfileSheet(friend, { onStartDm, onToggleFavorite }) {
  let closeSheet;
  const content = el(
    'div',
    { style: { display: 'flex', flexDirection: 'column', alignItems: 'center', gap: '12px', padding: '12px 0 8px' } },
    avatarEl({ id: friend.userId, name: friend.displayName, size: 'xl' }),
    el('div', { style: { fontSize: '22px', fontWeight: '700' }, text: friend.displayName }),
    el('div', { style: { fontSize: '14px', color: 'var(--text-secondary)' }, text: `@${friend.loginId}` }),
    friend.statusMessage
      ? el('div', {
          style: {
            padding: '8px 14px',
            borderRadius: '12px',
            background: 'var(--bg-card)',
            fontSize: '14px',
            color: 'var(--text-primary)',
          },
          text: friend.statusMessage,
        })
      : null,
    el(
      'div',
      { style: { display: 'flex', gap: '10px', width: '100%', marginTop: '10px' } },
      el(
        'button',
        {
          type: 'button',
          className: 'btn btn-secondary',
          style: { flex: '1' },
          onClick: () => {
            onToggleFavorite(friend.userId);
            closeSheet();
          },
        },
        icon(friend.favorite ? 'star-fill' : 'star', 'icon icon-sm'),
        friend.favorite ? '즐겨찾기 해제' : '즐겨찾기'
      ),
      el(
        'button',
        {
          type: 'button',
          className: 'btn btn-primary',
          style: { flex: '1.3' },
          onClick: () => {
            closeSheet();
            onStartDm(friend);
          },
        },
        icon('chat', 'icon icon-sm'),
        '1:1 채팅'
      )
    )
  );
  closeSheet = openSheet({ title: '프로필', content });
}

/** 아이디로 친구 추가 시트 */
function openAddFriendSheet({ onAddFriend }) {
  let closeSheet;
  const input = el('input', {
    className: 'input-pill',
    type: 'text',
    placeholder: '정확한 친구 아이디 입력 (예: minsu)',
  });
  const form = el(
    'form',
    {
      style: { display: 'flex', flexDirection: 'column', gap: '12px', padding: '8px 0' },
      onSubmit: (e) => {
        e.preventDefault();
        const id = input.value.trim().toLowerCase();
        if (!id) {
          showToast('아이디를 입력해 주세요');
          return;
        }
        onAddFriend(id);
        closeSheet();
      },
    },
    input,
    el('p', {
      style: { margin: '0', fontSize: '13px', color: 'var(--text-secondary)' },
      text: '개인정보 보호를 위해 아이디가 정확히 일치할 때만 검색됩니다.',
    }),
    el('button', { type: 'submit', className: 'btn btn-primary btn-block', text: '친구 추가' })
  );
  closeSheet = openSheet({ title: '아이디로 친구 추가', content: form });
  setTimeout(() => input.focus(), 200);
}
