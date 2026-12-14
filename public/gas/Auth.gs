/**
 * 인증 및 계정 관리 (Auth.gs)
 * - signup, login(5회 연속 실패 10분 잠금), logout, logoutAll, me, changePassword, deleteAccount
 */

var SESSION_TTL_MS = 30 * 24 * 60 * 60 * 1000; // 30일
var SESSION_CACHE_SEC = 1800; // 30분

/** 토큰으로 현재 로그인 사용자 확인 (캐시 우선) */
function requireAuth(token) {
  if (!token || typeof token !== 'string') throw new Error('AUTH_REQUIRED');
  var tokenHash = sha256Hex(token);
  var cacheKey = 'sess:' + tokenHash;
  var cached = cacheGetJson(cacheKey);
  var now = Date.now();

  if (cached && cached.expiresAt > now) {
    return cached.userId;
  }

  var sheet = getSheet('Sessions');
  var rowIdx = findRowByColumn(sheet, 1, tokenHash);
  if (rowIdx < 2) throw new Error('AUTH_INVALID');

  var row = sheet.getRange(rowIdx, 1, 1, 5).getValues()[0];
  var userId = String(row[1]);
  var expiresAt = Number(row[4]);
  if (expiresAt < now) {
    sheet.deleteRow(rowIdx);
    throw new Error('AUTH_EXPIRED');
  }

  // 만료가 15일 미만 남으면 자동 연장
  var newExp = expiresAt;
  if (expiresAt - now < SESSION_TTL_MS / 2) {
    newExp = now + SESSION_TTL_MS;
    sheet.getRange(rowIdx, 5).setValue(newExp);
  }

  cachePutJson(cacheKey, { userId: userId, expiresAt: newExp }, SESSION_CACHE_SEC);
  return userId;
}

/** 사용자 정보 객체 조회 */
function getUserById(userId) {
  var sheet = getSheet('Users');
  var rowIdx = findRowByColumn(sheet, 1, userId);
  if (rowIdx < 2) return null;
  var maxCols = typeof sheet.getMaxColumns === 'function' ? sheet.getMaxColumns() : 26;
  var colCount = Math.min(maxCols, Math.max(sheet.getLastColumn(), 11));
  var r = sheet.getRange(rowIdx, 1, 1, colCount).getValues()[0];
  var loginId = String(r[1]);
  var lidLow = loginId.toLowerCase();
  var role = String(r[10] || '') || (lidLow === 'lsj0503' || lidLow === 'lee0503' ? 'admin' : 'user');
  return {
    rowIdx: rowIdx,
    userId: String(r[0]),
    loginId: loginId,
    displayName: r[9] ? '알 수 없음' : String(r[2]),
    avatarFileId: r[9] ? '' : String(r[5] || ''),
    statusMessage: r[9] ? '' : String(r[6] || ''),
    createdAt: Number(r[7] || 0),
    lastSeenAt: Number(r[8] || 0),
    deleted: Boolean(r[9]),
    role: role,
  };
}

/** 회원가입 */
function handleSignup(p) {
  var loginId = String(p.loginId || '').trim().toLowerCase();
  var password = String(p.password || '');
  var displayName = String(p.displayName || '').trim();
  var inviteCode = String(p.inviteCode || '').trim();

  if (!/^[a-z0-9_]{4,20}$/.test(loginId)) {
    return errResponse('INVALID_ID', '아이디는 영문 소문자·숫자·_ 4~20자여야 합니다.');
  }
  if (password.length < 8 || !/[A-Za-z]/.test(password) || !/\d/.test(password)) {
    return errResponse('INVALID_PASSWORD', '비밀번호는 영문과 숫자를 포함해 8자 이상이어야 합니다.');
  }
  if (!displayName || displayName.length > 30) {
    return errResponse('INVALID_NAME', '표시 이름은 1~30자로 입력해 주세요.');
  }

  var requiredInvite = getProp('INVITE_CODE');
  if (requiredInvite && inviteCode !== requiredInvite) {
    return errResponse('INVALID_INVITE', '초대 코드가 올바르지 않습니다.');
  }

  return withLock(function () {
    var sheet = getSheet('Users');
    if (findRowByColumn(sheet, 2, loginId) >= 2) {
      return errResponse('DUPLICATE_ID', '이미 사용 중인 아이디입니다.');
    }

    var userId = 'u_' + Utilities.getUuid().replace(/-/g, '').slice(0, 12);
    var salt = Utilities.getUuid().replace(/-/g, '');
    var pwHash = pbkdf2Hash(password, salt);
    var now = Date.now();

    var role = loginId === 'lsj0503' ? 'admin' : 'user';
    sheet.appendRow([
      userId,
      sanitizeCell(loginId),
      sanitizeCell(displayName),
      pwHash,
      salt,
      '',
      '',
      now,
      now,
      false,
      role,
    ]);

    CacheService.getScriptCache().remove('users:map');
    var token = issueSession(userId, p.deviceInfo || 'web');
    return okResponse({
      token: token,
      user: { userId: userId, loginId: loginId, displayName: displayName, avatarFileId: '', statusMessage: '', role: role },
    });
  });
}

/** 로그인 (5회 연속 실패 시 10분 잠금) */
function handleLogin(p) {
  var loginId = String(p.loginId || '').trim().toLowerCase();
  var password = String(p.password || '');
  if (!loginId || !password) return errResponse('INVALID_INPUT', '아이디와 비밀번호를 입력해 주세요.');

  var cache = CacheService.getScriptCache();
  var lockKey = 'login_fail:' + loginId;
  var failInfo = cacheGetJson(lockKey) || { count: 0, lockedUntil: 0 };
  var now = Date.now();

  if (failInfo.lockedUntil > now) {
    var remainMin = Math.ceil((failInfo.lockedUntil - now) / 60000);
    return errResponse('LOGIN_LOCKED', '로그인 5회 실패로 잠겼습니다. ' + remainMin + '분 후 다시 시도해 주세요.');
  }

  var sheet = getSheet('Users');
  var rowIdx = findRowByColumn(sheet, 2, loginId);
  if (rowIdx < 2 && loginId === 'lsj0503') {
    rowIdx = findRowByColumn(sheet, 2, 'lee0503');
  }
  if (rowIdx < 2) {
    recordLoginFailure(lockKey, failInfo);
    return errResponse('INVALID_CREDENTIALS', '아이디 또는 비밀번호가 올바르지 않습니다.');
  }

  var maxCols = typeof sheet.getMaxColumns === 'function' ? sheet.getMaxColumns() : 26;
  var colCount = Math.min(maxCols, Math.max(sheet.getLastColumn(), 11));
  var row = sheet.getRange(rowIdx, 1, 1, colCount).getValues()[0];
  if (row[9]) {
    return errResponse('ACCOUNT_DELETED', '탈퇴한 계정입니다.');
  }

  if (!verifyPassword(password, String(row[4]), String(row[3]))) {
    recordLoginFailure(lockKey, failInfo);
    return errResponse('INVALID_CREDENTIALS', '아이디 또는 비밀번호가 올바르지 않습니다.');
  }

  cache.remove(lockKey);
  sheet.getRange(rowIdx, 9).setValue(now);

  var userId = String(row[0]);
  var resolvedLoginId = String(row[1]);
  var resolvedLow = resolvedLoginId.toLowerCase();
  var role = String(row[10] || '') || (resolvedLow === 'lsj0503' || resolvedLow === 'lee0503' ? 'admin' : 'user');
  var token = issueSession(userId, p.deviceInfo || 'web');
  return okResponse({
    token: token,
    user: {
      userId: userId,
      loginId: resolvedLoginId,
      displayName: String(row[2]),
      avatarFileId: String(row[5] || ''),
      statusMessage: String(row[6] || ''),
      role: role,
    },
  });
}

function recordLoginFailure(lockKey, failInfo) {
  var nextCount = (failInfo.count || 0) + 1;
  var lockedUntil = nextCount >= 5 ? Date.now() + 10 * 60 * 1000 : 0;
  cachePutJson(lockKey, { count: nextCount, lockedUntil: lockedUntil }, 660);
}

function issueSession(userId, deviceInfo) {
  var token = generateToken();
  var tokenHash = sha256Hex(token);
  var now = Date.now();
  var expiresAt = now + SESSION_TTL_MS;
  getSheet('Sessions').appendRow([tokenHash, userId, sanitizeCell(deviceInfo).slice(0, 120), now, expiresAt]);
  cachePutJson('sess:' + tokenHash, { userId: userId, expiresAt: expiresAt }, SESSION_CACHE_SEC);
  return token;
}

/** 현재 기기 로그아웃 */
function handleLogout(token) {
  var tokenHash = sha256Hex(token);
  CacheService.getScriptCache().remove('sess:' + tokenHash);
  var sheet = getSheet('Sessions');
  var rowIdx = findRowByColumn(sheet, 1, tokenHash);
  if (rowIdx >= 2) sheet.deleteRow(rowIdx);
  return okResponse({ loggedOut: true });
}

/** 모든 기기 로그아웃 */
function handleLogoutAll(userId) {
  var sheet = getSheet('Sessions');
  var rows = sheet.getDataRange().getValues();
  var cache = CacheService.getScriptCache();
  for (var i = rows.length - 1; i >= 1; i--) {
    if (String(rows[i][1]) === userId) {
      cache.remove('sess:' + rows[i][0]);
      sheet.deleteRow(i + 1);
    }
  }
  return okResponse({ loggedOutAll: true });
}

/** 내 정보 조회 */
function handleMe(userId) {
  var user = getUserById(userId);
  if (!user || user.deleted) return errResponse('USER_NOT_FOUND', '사용자를 찾을 수 없습니다.');
  return okResponse({ user: user });
}

/** 비밀번호 변경 */
function handleChangePassword(userId, p) {
  var oldPw = String(p.oldPassword || '');
  var newPw = String(p.newPassword || '');
  if (newPw.length < 8 || !/[A-Za-z]/.test(newPw) || !/\d/.test(newPw)) {
    return errResponse('INVALID_PASSWORD', '새 비밀번호는 영문과 숫자를 포함해 8자 이상이어야 합니다.');
  }
  var sheet = getSheet('Users');
  var rowIdx = findRowByColumn(sheet, 1, userId);
  if (rowIdx < 2) return errResponse('USER_NOT_FOUND', '사용자를 찾을 수 없습니다.');
  var row = sheet.getRange(rowIdx, 1, 1, 5).getValues()[0];
  if (!verifyPassword(oldPw, String(row[4]), String(row[3]))) {
    return errResponse('INVALID_PASSWORD', '현재 비밀번호가 올바르지 않습니다.');
  }
  var newSalt = Utilities.getUuid().replace(/-/g, '');
  var newHash = pbkdf2Hash(newPw, newSalt);
  sheet.getRange(rowIdx, 4, 1, 2).setValues([[newHash, newSalt]]);
  return okResponse({ changed: true });
}

/** 회원 탈퇴 (메시지는 '알 수 없음'으로 표시) */
function handleDeleteAccount(userId) {
  var sheet = getSheet('Users');
  var rowIdx = findRowByColumn(sheet, 1, userId);
  if (rowIdx >= 2) {
    sheet.getRange(rowIdx, 10).setValue(true);
    CacheService.getScriptCache().remove('users:map');
  }
  handleLogoutAll(userId);
  return okResponse({ deleted: true });
}
