/**
 * Echo Google Apps Script 단일 진입점 (Main.gs)
 * - 항상 POST + text/plain;charset=utf-8 + JSON { action, token, ...params }
 */

function doPost(e) {
  try {
    if (!e || !e.postData || !e.postData.contents) {
      return errResponse('EMPTY_BODY', '요청 본문이 비어 있습니다.');
    }
    var req;
    try {
      req = JSON.parse(e.postData.contents);
    } catch (parseErr) {
      return errResponse('INVALID_JSON', 'JSON 형식이 올바르지 않습니다.');
    }

    var action = String(req.action || '').trim();
    if (!action) return errResponse('MISSING_ACTION', 'action이 필요합니다.');

    // 인증 불필요 공개 액션
    if (action === 'ping') {
      return okResponse({
        status: 'ok',
        version: '2.0',
        adminSupported: true,
        pushDelaySupported: true,
        serverTime: Date.now(),
        configured: Boolean(getProp('SPREADSHEET_ID')),
        pushConfigured: Boolean(getProp('FCM_SA_JSON')),
      });
    }
    if (action === 'signup') return handleSignup(req);
    if (action === 'login') return handleLogin(req);

    // 이하 모든 액션은 토큰 인증 필수
    var userId;
    try {
      userId = requireAuth(req.token);
    } catch (authErr) {
      return errResponse(authErr.message || 'AUTH_REQUIRED', '로그인이 필요합니다.');
    }

    // 사용자별 전체 요청 속도 제한 (초당 15회 — 실시간 동기화·전송·읽음 동시 요청 충돌 방지)
    if (!checkRateLimit(userId, 'all', 15, 1)) {
      return errResponse('RATE_LIMITED', '요청이 너무 많습니다. 잠시 후 다시 시도해 주세요.');
    }

    switch (action) {
      // 인증
      case 'logout': return handleLogout(req.token);
      case 'logoutAll': return handleLogoutAll(userId);
      case 'me': return handleMe(userId);
      case 'changePassword': return handleChangePassword(userId, req);
      case 'deleteAccount': return handleDeleteAccount(userId);

      // 프로필 & 친구
      case 'updateProfile': return handleUpdateProfile(userId, req);
      case 'getUser': return handleGetUser(req);
      case 'searchUser': return handleSearchUser(req);
      case 'addFriend': return handleAddFriend(userId, req);
      case 'removeFriend': return handleRemoveFriend(userId, req);
      case 'listFriends': return handleListFriends(userId);
      case 'setFavorite': return handleSetFavorite(userId, req);
      case 'blockUser': return handleBlockUser(userId, req);

      // 방
      case 'openDm': return handleOpenDm(userId, req);
      case 'createGroup': return handleCreateGroup(userId, req);
      case 'listRooms': return handleListRooms(userId);
      case 'roomInfo': return handleRoomInfo(userId, req);
      case 'invite': return handleInvite(userId, req);
      case 'leaveRoom': return handleLeaveRoom(userId, req);
      case 'renameRoom': return handleRenameRoom(userId, req);
      case 'setRoomAvatar': return handleSetRoomAvatar(userId, req);
      case 'setMute': return handleSetMute(userId, req);
      case 'setPin': return handleSetPin(userId, req);

      // 메시지
      case 'send': return handleSend(userId, req);
      case 'history': return handleHistory(userId, req);
      case 'editMessage': return handleEditMessage(userId, req);
      case 'deleteMessage': return handleDeleteMessage(userId, req);
      case 'react': return handleReact(userId, req);
      case 'searchMessages': return handleSearchMessages(userId, req);

      // 실시간 동기화
      case 'sync': return handleSync(userId, req);
      case 'typing': return handleTyping(userId, req);
      case 'markRead': return handleMarkRead(userId, req);

      // 파일
      case 'createUpload': return handleCreateUpload(userId, req);
      case 'uploadChunkRelay': return handleUploadChunkRelay(userId, req);
      case 'finalizeUpload': return handleFinalizeUpload(userId, req);
      case 'storageInfo': return handleStorageInfo();

      // 푸시
      case 'registerPushToken': return handleRegisterPushToken(userId, req);
      case 'unregisterPushToken': return handleUnregisterPushToken(userId, req);
      case 'testPush': return handleTestPush(userId, req);

      // 관리자 전용
      case 'adminOverview': return handleAdminOverview(userId);
      case 'adminUpdateUser': return handleAdminUpdateUser(userId, req);
      case 'adminSetInviteCode': return handleAdminSetInviteCode(userId, req);
      case 'adminBroadcastPush': return handleAdminBroadcastPush(userId, req);
      case 'adminMigrateAccount': return handleAdminMigrateAccount(userId);

      default:
        return errResponse('UNKNOWN_ACTION', '알 수 없는 action입니다: ' + action);
    }
  } catch (err) {
    if (err && err.message === 'ADMIN_REQUIRED') {
      return errResponse('ADMIN_REQUIRED', '관리자 권한이 필요합니다.');
    }
    return errResponse('SERVER_ERROR', err && err.message ? err.message : String(err));
  }
}

/** 브라우저에서 직접 URL을 열었을 때 상태 확인용 */
function doGet() {
  return okResponse({
    app: 'Echo Messenger API',
    version: '2.0',
    adminSupported: true,
    pushDelaySupported: true,
    status: 'online',
    serverTime: Date.now(),
  });
}
