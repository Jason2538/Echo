/**
 * 디스코드 스타일 Echo 프로토타입용 목업 데이터
 * - 서버, 텍스트 채널, DM, 멤버 온라인 상태(presence), 역할 색상 포함
 */

const now = Date.now();
const min = 60 * 1000;

export function createMockState() {
  const me = {
    userId: 'u_me',
    loginId: 'jason',
    displayName: '제이슨',
    statusMessage: 'Echo 개발 중 ⚡',
    presence: 'online',
    roleColor: '#5865F2',
    avatarUrl: '',
  };

  const friends = [
    { userId: 'u_seo', loginId: 'seoyeon', displayName: '박서연', statusMessage: 'UI 시안 작업 중 🎨', presence: 'online', roleColor: '#F47FFF', favorite: true },
    { userId: 'u_minsu', loginId: 'minsu', displayName: '김민수', statusMessage: '커피 한 잔의 여유 ☕', presence: 'online', roleColor: '#57F287', favorite: true },
    { userId: 'u_jihoon', loginId: 'jihoon', displayName: '이지훈', statusMessage: '자리 비움', presence: 'idle', roleColor: '#FEE75C', favorite: false },
    { userId: 'u_hana', loginId: 'hana', displayName: '최하나', statusMessage: '집중 모드', presence: 'dnd', roleColor: '#ED4245', favorite: false },
    { userId: 'u_yujin', loginId: 'yujin', displayName: '정유진', statusMessage: '오프라인', presence: 'offline', roleColor: '#949BA4', favorite: false },
  ];

  const servers = [
    {
      serverId: 'srv_echo',
      name: 'Echo 프로젝트 팀',
      short: 'EC',
      color: '#5865F2',
      channels: [
        { roomId: 'ch_echo_general', name: '일반', category: '텍스트 채널', topic: 'Echo 팀 자유 대화방', unreadCount: 3, muted: false },
        { roomId: 'ch_echo_notice', name: '공지사항', category: '텍스트 채널', topic: '중요 업데이트와 배포 안내', unreadCount: 0, muted: false },
        { roomId: 'ch_echo_design', name: '디자인-피드백', category: '작업 공간', topic: 'UI 시안 공유 및 리뷰', unreadCount: 2, muted: false },
        { roomId: 'ch_echo_files', name: '자료-공유', category: '작업 공간', topic: '대용량 문서·이미지 보관', unreadCount: 0, muted: true },
      ],
    },
    {
      serverId: 'srv_lounge',
      name: '주말 스터디',
      short: '주말',
      color: '#23A55A',
      channels: [
        { roomId: 'ch_study_chat', name: '자유-수다', category: '커뮤니티', topic: '가볍게 이야기 나누는 공간', unreadCount: 1, muted: false },
        { roomId: 'ch_study_ref', name: '링크-모음', category: '커뮤니티', topic: '좋은 글과 참고 자료 공유', unreadCount: 0, muted: false },
      ],
    },
  ];

  const dms = [
    {
      roomId: 'dm_u_me_u_seo',
      userId: 'u_seo',
      title: '박서연',
      presence: 'online',
      statusText: 'UI 시안 작업 중 🎨',
      unreadCount: 2,
      muted: false,
      typingUsers: ['박서연'],
    },
    {
      roomId: 'dm_u_me_u_minsu',
      userId: 'u_minsu',
      title: '김민수',
      presence: 'online',
      statusText: '커피 한 잔의 여유 ☕',
      unreadCount: 0,
      muted: false,
      typingUsers: [],
    },
    {
      roomId: 'dm_u_me_u_hana',
      userId: 'u_hana',
      title: '최하나',
      presence: 'dnd',
      statusText: '집중 모드',
      unreadCount: 0,
      muted: true,
      typingUsers: [],
    },
  ];

  const allMembers = [
    me,
    ...friends,
  ];

  const memberReadByRoom = {
    ch_echo_general: { u_me: 5, u_seo: 5, u_minsu: 4, u_jihoon: 3, u_hana: 3, u_yujin: 2 },
    ch_echo_notice: { u_me: 1, u_seo: 1, u_minsu: 1, u_jihoon: 1, u_hana: 1, u_yujin: 1 },
    ch_echo_design: { u_me: 2, u_seo: 3, u_minsu: 2, u_jihoon: 1, u_hana: 1, u_yujin: 1 },
    ch_echo_files: { u_me: 1, u_seo: 1, u_minsu: 1, u_jihoon: 1, u_hana: 1, u_yujin: 1 },
    ch_study_chat: { u_me: 1, u_seo: 1, u_minsu: 2 },
    ch_study_ref: { u_me: 1, u_seo: 1 },
    dm_u_me_u_seo: { u_me: 4, u_seo: 4 },
    dm_u_me_u_minsu: { u_me: 2, u_minsu: 2 },
    dm_u_me_u_hana: { u_me: 1, u_hana: 1 },
  };

  const messagesByRoom = {
    ch_echo_general: [
      {
        seq: 1,
        senderId: 'u_minsu',
        senderName: '김민수',
        roleColor: '#57F287',
        type: 'text',
        text: '다들 어서 오세요! Echo를 디스코드 형식으로 개편해봤습니다 🎉',
        createdAt: now - 42 * min,
        reactions: [{ emoji: '🔥', users: ['u_me', 'u_seo'] }, { emoji: '👍', users: ['u_jihoon'] }],
      },
      {
        seq: 2,
        senderId: 'u_seo',
        senderName: '박서연',
        roleColor: '#F47FFF',
        type: 'text',
        text: '오 왼쪽 서버 레일이랑 채널 목록 너무 깔끔한데요?!',
        createdAt: now - 35 * min,
        reactions: [],
      },
      {
        seq: 3,
        senderId: 'u_seo',
        senderName: '박서연',
        roleColor: '#F47FFF',
        type: 'text',
        text: '연속으로 보내면 아바타 생략되고 바로 붙는 것도 완전 디스코드 느낌이에요.',
        createdAt: now - 34 * min,
        reactions: [{ emoji: '❤️', users: ['u_me', 'u_minsu'] }],
      },
      {
        seq: 4,
        senderId: 'u_me',
        senderName: '제이슨',
        roleColor: '#5865F2',
        type: 'text',
        text: '맞아요! 답장 연결선, 호버 액션 바, 우측 멤버 목록까지 다 넣었습니다.',
        replyToSeq: 2,
        createdAt: now - 12 * min,
        reactions: [],
      },
      {
        seq: 5,
        senderId: 'u_seo',
        senderName: '박서연',
        roleColor: '#F47FFF',
        type: 'file',
        fileName: 'Echo_Discord_UI_Spec_v2.pdf',
        fileSize: 4820400,
        mimeType: 'application/pdf',
        text: '최신 디자인 정리본 공유합니다!',
        createdAt: now - 4 * min,
        reactions: [{ emoji: '🙏', users: ['u_me'] }],
      },
    ],
    ch_echo_notice: [
      {
        seq: 1,
        senderId: 'u_me',
        senderName: '제이슨',
        roleColor: '#5865F2',
        type: 'text',
        text: '📢 Echo는 GitHub Pages + Google Apps Script + Drive + FCM으로 서버 비용 0원에 동작합니다.',
        createdAt: now - 180 * min,
        reactions: [{ emoji: '🎉', users: ['u_seo', 'u_minsu'] }],
      },
    ],
    ch_echo_design: [
      {
        seq: 1,
        senderId: 'u_seo',
        senderName: '박서연',
        roleColor: '#F47FFF',
        type: 'image',
        imageUrl: 'assets/illustrations/onboarding-files.svg',
        fileName: 'file_share_preview.svg',
        fileSize: 124000,
        text: '파일 공유 일러스트 다크 배경에서 잘 어울리나요?',
        createdAt: now - 50 * min,
        reactions: [{ emoji: '❤️', users: ['u_me'] }],
      },
    ],
    ch_echo_files: [
      {
        seq: 1,
        senderId: 'u_minsu',
        senderName: '김민수',
        roleColor: '#57F287',
        type: 'file',
        fileName: 'API_Architecture_Notes.docx',
        fileSize: 1840200,
        mimeType: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
        text: '백엔드 구조 정리 문서 올려둡니다.',
        createdAt: now - 240 * min,
        reactions: [],
      },
    ],
    ch_study_chat: [
      {
        seq: 1,
        senderId: 'u_minsu',
        senderName: '김민수',
        roleColor: '#57F287',
        type: 'text',
        text: '이번 주 토요일 오전 10시 스터디 잊지 마세요!',
        createdAt: now - 25 * min,
        reactions: [{ emoji: '👍', users: ['u_seo'] }],
      },
    ],
    ch_study_ref: [
      {
        seq: 1,
        senderId: 'u_seo',
        senderName: '박서연',
        roleColor: '#F47FFF',
        type: 'text',
        text: '참고 링크: https://github.com/Jason2538/echo-messenger',
        createdAt: now - 120 * min,
        reactions: [],
      },
    ],
    dm_u_me_u_seo: [
      {
        seq: 1,
        senderId: 'u_seo',
        senderName: '박서연',
        roleColor: '#F47FFF',
        type: 'text',
        text: '안녕! 1:1 DM에서도 디스코드 형식으로 깔끔하게 보이네 ✨',
        createdAt: now - 28 * min,
        reactions: [{ emoji: '❤️', users: ['u_me'] }],
      },
      {
        seq: 2,
        senderId: 'u_me',
        senderName: '제이슨',
        roleColor: '#5865F2',
        type: 'text',
        text: '응! 왼쪽 홈 아이콘 누르면 DM이랑 친구 목록으로 바로 전환돼.',
        createdAt: now - 24 * min,
        reactions: [],
      },
      {
        seq: 3,
        senderId: 'u_seo',
        senderName: '박서연',
        roleColor: '#F47FFF',
        type: 'text',
        text: '모바일에서도 상단 메뉴 버튼 누르면 서버·채널 목록이 바로 열려서 편하다!',
        replyToSeq: 2,
        createdAt: now - 5 * min,
        reactions: [{ emoji: '👍', users: ['u_me'] }],
      },
      {
        seq: 4,
        senderId: 'u_me',
        senderName: '제이슨',
        roleColor: '#5865F2',
        type: 'text',
        text: '오른쪽 위 사람 아이콘으로 멤버 목록도 켜고 끌 수 있어!',
        createdAt: now - 2 * min,
        reactions: [],
      },
    ],
    dm_u_me_u_minsu: [
      {
        seq: 1,
        senderId: 'u_me',
        senderName: '제이슨',
        roleColor: '#5865F2',
        type: 'text',
        text: '민수님 오늘 저녁 괜찮으세요?',
        createdAt: now - 90 * min,
        reactions: [],
      },
      {
        seq: 2,
        senderId: 'u_minsu',
        senderName: '김민수',
        roleColor: '#57F287',
        type: 'text',
        text: '좋아요! 이따 7시에 봬요',
        createdAt: now - 85 * min,
        reactions: [],
      },
    ],
    dm_u_me_u_hana: [
      {
        seq: 1,
        senderId: 'u_hana',
        senderName: '최하나',
        roleColor: '#ED4245',
        type: 'text',
        text: '자료 확인했습니다 감사합니다!',
        createdAt: now - 300 * min,
        reactions: [],
      },
    ],
  };

  return {
    me,
    friends,
    servers,
    dms,
    allMembers,
    memberReadByRoom,
    messagesByRoom,
    storage: { usedBytes: 1.42 * 1024 * 1024 * 1024, limitBytes: 15 * 1024 * 1024 * 1024 },
  };
}
