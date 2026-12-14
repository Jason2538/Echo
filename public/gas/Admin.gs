/**
 * 관리자 계정 마이그레이션 & 관리자 전용 API (Admin.gs)
 * - 1회 실행 함수: migrateAdminAccount()
 *   -> 기존 스프레드시트의 모든 대화·친구·세션을 그대로 유지한 채
 *      lee0503 (이서준) 계정을 lsj0503 (ㅇㅅㅈ) 관리자 계정으로 전환합니다.
 */

/** Users 시트에 role(11열) 컬럼이 없으면 자동 추가 */
function ensureRoleColumn() {
  var sheet = getSheet('Users');
  if (typeof sheet.getMaxColumns === 'function' && sheet.getMaxColumns() < 11) {
    sheet.insertColumnsAfter(sheet.getMaxColumns(), 11 - sheet.getMaxColumns());
  }
  var lastCol = Math.max(sheet.getLastColumn(), 10);
  if (lastCol < 11) {
    sheet.getRange(1, 11).setValue('role');
  } else if (!sheet.getRange(1, 11).getValue()) {
    sheet.getRange(1, 11).setValue('role');
  }
  return sheet;
}

/** 관리자 여부 판별 (마이그레이션 전 lee0503 계정도 관리자 권한 자동 인식) */
function isAdminUser(userId) {
  var user = getUserById(userId);
  if (!user || user.deleted) return false;
  var lid = String(user.loginId || '').toLowerCase();
  return user.role === 'admin' || lid === 'lsj0503' || lid === 'lee0503';
}

function requireAdmin(userId) {
  if (!isAdminUser(userId)) {
    throw new Error('ADMIN_REQUIRED');
  }
}

/**
 * [1회 실행용] lee0503 (이서준) -> lsj0503 (ㅇㅅㅈ) + 관리자 권한 부여
 * - Apps Script 편집기 상단 함수 선택에서 migrateAdminAccount 선택 후 [실행] 클릭
 * - userId / 비밀번호 / 모든 채팅방·대화 내역·친구 목록·드라이브 파일이 100% 유지됩니다.
 */
function migrateAdminAccount() {
  return withLock(function () {
    var sheet = ensureRoleColumn();
    var rows = sheet.getDataRange().getValues();
    var targetRow = -1;
    var existingLsjRow = -1;

    for (var i = 1; i < rows.length; i++) {
      var lid = String(rows[i][1] || '').trim().toLowerCase();
      var name = String(rows[i][2] || '').trim();
      if (lid === 'lsj0503') existingLsjRow = i + 1;
      if (lid === 'lee0503' || (targetRow === -1 && name === '이서준')) {
        targetRow = i + 1;
      }
    }

    if (targetRow === -1 && existingLsjRow !== -1) {
      targetRow = existingLsjRow;
    }

    if (targetRow === -1) {
      var msg = 'lee0503 (또는 이서준) 계정을 Users 시트에서 찾지 못했습니다.';
      Logger.log(msg);
      return { ok: false, message: msg };
    }

    if (existingLsjRow !== -1 && existingLsjRow !== targetRow) {
      var dupMsg = '이미 다른 행(' + existingLsjRow + '행)에 lsj0503 계정이 존재합니다. 확인 후 진행해 주세요.';
      Logger.log(dupMsg);
      return { ok: false, message: dupMsg };
    }

    var userId = String(sheet.getRange(targetRow, 1).getValue());
    sheet.getRange(targetRow, 2).setValue('lsj0503');
    sheet.getRange(targetRow, 3).setValue('ㅇㅅㅈ');
    sheet.getRange(targetRow, 11).setValue('admin');

    // 기존 로그인 실패 잠금 캐시 초기화 & 동기화 버전 갱신
    var cache = CacheService.getScriptCache();
    cache.remove('login_fail:lee0503');
    cache.remove('login_fail:lsj0503');
    cache.remove('users:map');
    bumpUserVer(userId);

    var result = {
      ok: true,
      row: targetRow,
      userId: userId,
      loginId: 'lsj0503',
      displayName: 'ㅇㅅㅈ',
      role: 'admin',
      note: '기존 비밀번호, 대화 내역, 친구 목록, 드라이브 파일이 모두 그대로 유지되었습니다.',
    };
    Logger.log(JSON.stringify(result, null, 2));
    return result;
  });
}

/** 관리자 대시보드 통계 & 회원 목록 조회 */
function handleAdminOverview(userId) {
  requireAdmin(userId);
  var usersSheet = ensureRoleColumn();
  var uRows = usersSheet.getDataRange().getValues();
  var users = [];
  for (var i = 1; i < uRows.length; i++) {
    users.push({
      userId: String(uRows[i][0] || ''),
      loginId: String(uRows[i][1] || ''),
      displayName: String(uRows[i][2] || ''),
      statusMessage: String(uRows[i][6] || ''),
      createdAt: Number(uRows[i][7] || 0),
      lastSeenAt: Number(uRows[i][8] || 0),
      deleted: Boolean(uRows[i][9]),
      role: String(uRows[i][10] || 'user') || 'user',
    });
  }

  var roomsCount = Math.max(0, getSheet('Rooms').getLastRow() - 1);
  var messagesCount = Math.max(0, getSheet('Messages').getLastRow() - 1);
  var pushCount = Math.max(0, getSheet('PushTokens').getLastRow() - 1);

  return okResponse({
    stats: {
      totalUsers: users.length,
      activeUsers: users.filter(function (u) { return !u.deleted; }).length,
      roomsCount: roomsCount,
      messagesCount: messagesCount,
      pushDevicesCount: pushCount,
    },
    inviteCode: getProp('INVITE_CODE') || '',
    users: users,
  });
}

/** 관리자: 특정 회원 아이디 / 이름 / 권한 / 정지 상태 수정 */
function handleAdminUpdateUser(userId, p) {
  requireAdmin(userId);
  var targetUserId = String(p.targetUserId || '').trim();
  if (!targetUserId) return errResponse('INVALID_INPUT', 'targetUserId가 필요합니다.');

  return withLock(function () {
    var sheet = ensureRoleColumn();
    var rowIdx = findRowByColumn(sheet, 1, targetUserId);
    if (rowIdx < 2) return errResponse('USER_NOT_FOUND', '대상 회원을 찾을 수 없습니다.');

    if (p.loginId !== undefined) {
      var nextId = String(p.loginId || '').trim().toLowerCase();
      if (!/^[a-z0-9_]{4,20}$/.test(nextId)) {
        return errResponse('INVALID_ID', '아이디는 영문 소문자·숫자·_ 4~20자여야 합니다.');
      }
      var dupRow = findRowByColumn(sheet, 2, nextId);
      if (dupRow >= 2 && dupRow !== rowIdx) {
        return errResponse('DUPLICATE_ID', '이미 사용 중인 아이디입니다.');
      }
      sheet.getRange(rowIdx, 2).setValue(sanitizeCell(nextId));
    }

    if (p.displayName !== undefined) {
      var nextName = String(p.displayName || '').trim();
      if (!nextName || nextName.length > 30) {
        return errResponse('INVALID_NAME', '이름은 1~30자로 입력해 주세요.');
      }
      sheet.getRange(rowIdx, 3).setValue(sanitizeCell(nextName));
    }

    if (p.role !== undefined) {
      var nextRole = p.role === 'admin' ? 'admin' : 'user';
      sheet.getRange(rowIdx, 11).setValue(nextRole);
    }

    if (typeof p.deleted === 'boolean') {
      sheet.getRange(rowIdx, 10).setValue(p.deleted);
      if (p.deleted) handleLogoutAll(targetUserId);
    }

    CacheService.getScriptCache().remove('users:map');
    bumpUserVer(targetUserId);
    return okResponse({ user: getUserById(targetUserId) });
  });
}

/** 관리자: 회원가입 초대 코드 설정 / 해제 */
function handleAdminSetInviteCode(userId, p) {
  requireAdmin(userId);
  var code = String(p.inviteCode || '').trim();
  if (code) {
    setProp('INVITE_CODE', code);
  } else {
    PropertiesService.getScriptProperties().deleteProperty('INVITE_CODE');
  }
  return okResponse({ inviteCode: code });
}

/** 관리자: 전체 등록 기기 공지 푸시 발송 */
function handleAdminBroadcastPush(userId, p) {
  requireAdmin(userId);
  var title = String(p.title || 'Echo 공지사항').trim().slice(0, 60);
  var body = String(p.body || '').trim().slice(0, 200);
  if (!body) return errResponse('INVALID_INPUT', '공지 내용을 입력해 주세요.');

  var rows = getSheet('PushTokens').getDataRange().getValues();
  var tokens = [];
  for (var r = 1; r < rows.length; r++) {
    if (rows[r][1]) tokens.push(String(rows[r][1]));
  }
  if (tokens.length === 0) {
    return errResponse('NO_PUSH_TOKEN', '등록된 푸시 기기가 없습니다.');
  }
  var sent = dispatchFcmBatch(tokens, { title: title, body: body, roomId: '' });
  return okResponse({ sent: sent, total: tokens.length });
}

/** 관리자: 앱 UI에서 원클릭으로 lee0503 -> lsj0503 영구 마이그레이션 실행 */
function handleAdminMigrateAccount(userId) {
  requireAdmin(userId);
  var res = migrateAdminAccount();
  if (!res || !res.ok) {
    return errResponse('MIGRATE_FAILED', (res && res.message) || '마이그레이션에 실패했습니다.');
  }
  return okResponse(res);
}
