/**
 * ============================================================================
 * Echo Messenger — Google Apps Script 통합 백엔드 (ALL_IN_ONE_Code.gs v2.0)
 * ============================================================================
 * [초간단 설치 방법 — 1분 완료]
 * 1. Apps Script 편집기 왼쪽 [파일] 목록에서 기존 .gs 파일들을 모두 삭제하고
 *    Code.gs 파일 1개만 남기세요. (예전 Main.gs가 남아있으면 충돌합니다!)
 * 2. Code.gs 기존 내용을 모두 지우고 이 파일 전체를 붙여넣은 뒤 저장(Ctrl+S)하세요.
 * 3. 상단 함수 드롭다운에서 migrateAdminAccount 를 선택하고 [실행]을 1회 누르세요.
 * 4. 오른쪽 위 [배포] -> [배포 관리] -> 연필(수정) -> 버전 [새 버전] -> [배포] 클릭!
 *    (기존 웹앱 URL과 스프레드시트 대화·친구·드라이브 파일이 100% 그대로 유지됩니다)
 * ============================================================================
 */


// ==================== Util.gs ====================
/**
 * 공통 유틸리티 — 응답 포맷, 락, 캐시, 해시(PBKDF2), 속도 제한, 수식 주입 방지, 일일 정리
 */

var CACHE_TTL_VER = 21600; // 6시간
var DEFAULT_PBKDF2_ITERS = 2000;

/** 성공 JSON 응답 */
function okResponse(data) {
  return ContentService.createTextOutput(JSON.stringify({ ok: true, data: data || {} }))
    .setMimeType(ContentService.MimeType.JSON);
}

/** 실패 JSON 응답 */
function errResponse(code, message) {
  return ContentService.createTextOutput(
    JSON.stringify({ ok: false, error: { code: code || 'ERROR', message: message || '오류가 발생했습니다.' } })
  ).setMimeType(ContentService.MimeType.JSON);
}

/** Script Properties 읽기/쓰기 */
function getProp(key) {
  return PropertiesService.getScriptProperties().getProperty(key);
}

function setProp(key, val) {
  PropertiesService.getScriptProperties().setProperty(key, String(val));
}

/** 메인 스프레드시트 반환 */
function getSpreadsheet() {
  var id = getProp('SPREADSHEET_ID');
  if (!id) throw new Error('SETUP_REQUIRED');
  return SpreadsheetApp.openById(id);
}

/** 특정 탭 반환 */
function getSheet(name) {
  var sh = getSpreadsheet().getSheetByName(name);
  if (!sh) throw new Error('SHEET_NOT_FOUND:' + name);
  return sh;
}

/** 시트 수식 주입 방지 (=, +, -, @ 로 시작하면 앞에 작은따옴표) */
function sanitizeCell(val) {
  if (val === null || val === undefined) return '';
  var s = String(val);
  if (/^[=+\-@]/.test(s)) return "'" + s;
  return s;
}

/** ScriptLock으로 임계 구역 보호 */
function withLock(fn, timeoutMs) {
  var lock = LockService.getScriptLock();
  var got = lock.tryLock(timeoutMs || 10000);
  if (!got) throw new Error('LOCK_TIMEOUT');
  try {
    return fn();
  } finally {
    lock.releaseLock();
  }
}

/** ScriptCache JSON 헬퍼 */
function cacheGetJson(key) {
  var raw = CacheService.getScriptCache().get(key);
  if (!raw) return null;
  try { return JSON.parse(raw); } catch (e) { return null; }
}

function cachePutJson(key, obj, ttlSec) {
  CacheService.getScriptCache().put(key, JSON.stringify(obj), ttlSec || 600);
}

/** 실시간 동기화 버전 카운터 조회/증가 */
function getVer(key) {
  var raw = CacheService.getScriptCache().get(key);
  return raw ? Number(raw) : 1;
}

function bumpVer(key) {
  var next = getVer(key) + 1;
  CacheService.getScriptCache().put(key, String(next), CACHE_TTL_VER);
  return next;
}

function bumpUserVer(userId) {
  return bumpVer('ver:user:' + userId);
}

function bumpRoomVer(roomId) {
  return bumpVer('ver:room:' + roomId);
}

/** 사용자별 요청 속도 제한 (전체 초당 5회, send 분당 60회) */
function checkRateLimit(userId, bucket, maxCount, windowSec) {
  var cache = CacheService.getScriptCache();
  var slot = Math.floor(Date.now() / (windowSec * 1000));
  var key = 'rl:' + bucket + ':' + userId + ':' + slot;
  var cur = Number(cache.get(key) || '0') + 1;
  if (cur > maxCount) return false;
  cache.put(key, String(cur), windowSec + 2);
  return true;
}

/** 바이트 배열 -> 16진수 문자열 */
function bytesToHex(bytes) {
  var out = [];
  for (var i = 0; i < bytes.length; i++) {
    var v = (bytes[i] + 256) % 256;
    out.push((v < 16 ? '0' : '') + v.toString(16));
  }
  return out.join('');
}

/** SHA-256 해시 (토큰 저장용) */
function sha256Hex(str) {
  return bytesToHex(Utilities.computeDigest(Utilities.DigestAlgorithm.SHA_256, String(str), Utilities.Charset.UTF_8));
}

/** PBKDF2 스타일 HMAC-SHA256 반복 해시 */
function pbkdf2Hash(password, salt, iterations) {
  var iters = iterations || Number(getProp('PBKDF2_ITERATIONS') || DEFAULT_PBKDF2_ITERS);
  var key = String(password);
  var data = String(salt) + ':1';
  var u = Utilities.computeHmacSha256Signature(data, key);
  var result = u.slice();
  for (var i = 1; i < iters; i++) {
    u = Utilities.computeHmacSha256Signature(bytesToHex(u), key);
    for (var j = 0; j < result.length; j++) {
      result[j] = result[j] ^ u[j];
    }
  }
  return iters + ':' + bytesToHex(result);
}

/** 저장된 해시와 비밀번호 검증 */
function verifyPassword(password, salt, storedHash) {
  var parts = String(storedHash).split(':');
  var iters = parts.length === 2 ? Number(parts[0]) : DEFAULT_PBKDF2_ITERS;
  return pbkdf2Hash(password, salt, iters) === storedHash;
}

/** 1회 로그인 해시가 1초 이하(목표 ~350ms)가 되도록 반복 횟수 실측 */
function benchmarkHash() {
  var t0 = Date.now();
  pbkdf2Hash('Benchmark123', 'salt_test', 500);
  var elapsed = Math.max(Date.now() - t0, 10);
  var targetIters = Math.max(500, Math.min(5000, Math.round((350 / elapsed) * 500)));
  setProp('PBKDF2_ITERATIONS', targetIters);
  return { sample500Ms: elapsed, chosenIterations: targetIters };
}

/** 랜덤 세션 토큰 발급 (UUID 3개 결합) */
function generateToken() {
  return (
    Utilities.getUuid().replace(/-/g, '') +
    Utilities.getUuid().replace(/-/g, '') +
    Utilities.getUuid().replace(/-/g, '')
  );
}

/** TextFinder로 특정 열에서 정확히 일치하는 행 번호(1-based) 찾기 */
function findRowByColumn(sheet, colIndex, value) {
  var lastRow = sheet.getLastRow();
  if (lastRow < 2) return -1;
  var range = sheet.getRange(2, colIndex, lastRow - 1, 1);
  var found = range.createTextFinder(String(value)).matchEntireCell(true).findNext();
  return found ? found.getRow() : -1;
}

/** 매일 새벽 자동 유지보수 트리거 */
function dailyMaintenance() {
  var now = Date.now();
  // 1. 만료 세션 정리
  try {
    var sessSheet = getSheet('Sessions');
    var rows = sessSheet.getDataRange().getValues();
    for (var i = rows.length - 1; i >= 1; i--) {
      if (Number(rows[i][4] || 0) < now) {
        sessSheet.deleteRow(i + 1);
      }
    }
  } catch (e) {}

  // 2. Messages 시트 20만 행 초과 시 회전 검사
  try {
    var msgSheet = getSheet('Messages');
    if (msgSheet.getLastRow() > 200000) {
      var ym = Utilities.formatDate(new Date(), 'Asia/Seoul', 'yyyyMM');
      var archiveSs = SpreadsheetApp.create('Echo_Messages_' + ym);
      var archSheet = archiveSs.getSheets()[0];
      archSheet.setName('Messages');
      var data = msgSheet.getDataRange().getValues();
      archSheet.getRange(1, 1, data.length, data[0].length).setValues(data);
      var list = JSON.parse(getProp('MESSAGE_ARCHIVE_IDS') || '[]');
      list.push({ ym: ym, id: archiveSs.getId(), rotatedAt: now });
      setProp('MESSAGE_ARCHIVE_IDS', JSON.stringify(list));
      // 헤더만 남기고 비우기
      if (msgSheet.getLastRow() > 1) {
        msgSheet.deleteRows(2, msgSheet.getLastRow() - 1);
      }
    }
  } catch (e) {}
}

// ==================== Setup.gs ====================
/**
 * 최초 1회 초기 설정 함수 setup()
 * - 스프레드시트(8개 탭) + Google Drive 폴더(Echo Messenger Files / files / avatars) 자동 생성
 * - Script Properties 저장 + PBKDF2 반복 횟수 실측 + 일일 정리 트리거 등록
 */

var SHEET_SCHEMAS = {
  Users: ['userId', 'loginId', 'displayName', 'passwordHash', 'salt', 'avatarFileId', 'statusMessage', 'createdAt', 'lastSeenAt', 'deleted', 'role'],
  Sessions: ['tokenHash', 'userId', 'deviceInfo', 'createdAt', 'expiresAt'],
  Friends: ['userId', 'friendId', 'createdAt', 'favorite', 'blocked'],
  Rooms: ['roomId', 'type', 'title', 'avatarFileId', 'createdBy', 'createdAt', 'lastSeq', 'lastMessagePreview', 'lastMessageAt'],
  RoomMembers: ['roomId', 'userId', 'joinedAt', 'lastReadSeq', 'muted', 'pinned', 'leftAt'],
  Messages: ['roomId', 'seq', 'messageId', 'clientMsgId', 'senderId', 'type', 'text', 'fileId', 'fileName', 'fileSize', 'mimeType', 'replyToSeq', 'createdAt', 'editedAt', 'deletedAt'],
  Reactions: ['roomId', 'seq', 'userId', 'emoji', 'createdAt'],
  PushTokens: ['userId', 'fcmToken', 'platform', 'userAgent', 'updatedAt'],
};

/**
 * Echo 백엔드 환경 자동 초기화
 */
function setup() {
  var props = PropertiesService.getScriptProperties();

  // 1. 스프레드시트 생성 또는 재사용
  var ssId = props.getProperty('SPREADSHEET_ID');
  var ss;
  if (ssId) {
    try { ss = SpreadsheetApp.openById(ssId); } catch (e) { ss = null; }
  }
  if (!ss) {
    ss = SpreadsheetApp.create('Echo Messenger DB');
    ssId = ss.getId();
    props.setProperty('SPREADSHEET_ID', ssId);
  }

  var names = Object.keys(SHEET_SCHEMAS);
  for (var i = 0; i < names.length; i++) {
    var name = names[i];
    var sh = ss.getSheetByName(name);
    if (!sh) {
      sh = ss.insertSheet(name);
    }
    if (sh.getLastRow() === 0) {
      sh.appendRow(SHEET_SCHEMAS[name]);
      sh.setFrozenRows(1);
    }
  }
  // 기본 빈 시트(Sheet1/시트1) 제거
  var defaultSh = ss.getSheetByName('Sheet1') || ss.getSheetByName('시트1');
  if (defaultSh && ss.getSheets().length > names.length) {
    ss.deleteSheet(defaultSh);
  }

  // 2. Google Drive 폴더 생성 또는 재사용
  var rootId = props.getProperty('DRIVE_ROOT_FOLDER_ID');
  var rootFolder = null;
  if (rootId) {
    try { rootFolder = DriveApp.getFolderById(rootId); } catch (e) { rootFolder = null; }
  }
  if (!rootFolder) {
    var iter = DriveApp.getFoldersByName('Echo Messenger Files');
    rootFolder = iter.hasNext() ? iter.next() : DriveApp.createFolder('Echo Messenger Files');
    props.setProperty('DRIVE_ROOT_FOLDER_ID', rootFolder.getId());
  }

  var filesFolder = getOrCreateSubfolder(rootFolder, 'files');
  var avatarsFolder = getOrCreateSubfolder(rootFolder, 'avatars');
  props.setProperty('DRIVE_FILES_FOLDER_ID', filesFolder.getId());
  props.setProperty('DRIVE_AVATARS_FOLDER_ID', avatarsFolder.getId());

  // 3. PBKDF2 최적 반복 횟수 실측
  var bench = benchmarkHash();

  // 4. 매일 새벽 4시 유지보수 트리거 등록 (중복 방지)
  var triggers = ScriptApp.getProjectTriggers();
  var hasDaily = false;
  for (var t = 0; t < triggers.length; t++) {
    if (triggers[t].getHandlerFunction() === 'dailyMaintenance') hasDaily = true;
  }
  if (!hasDaily) {
    ScriptApp.newTrigger('dailyMaintenance').timeBased().everyDays(1).atHour(4).create();
  }

  var summary = {
    spreadsheetId: ssId,
    spreadsheetUrl: ss.getUrl(),
    rootFolderId: rootFolder.getId(),
    filesFolderId: filesFolder.getId(),
    avatarsFolderId: avatarsFolder.getId(),
    hashBenchmark: bench,
  };
  Logger.log(JSON.stringify(summary, null, 2));
  return summary;
}

function getOrCreateSubfolder(parent, name) {
  var it = parent.getFoldersByName(name);
  return it.hasNext() ? it.next() : parent.createFolder(name);
}

// ==================== Auth.gs ====================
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

// ==================== Friends.gs ====================
/**
 * 프로필 및 친구 관리 (Friends.gs)
 * - updateProfile, getUser, searchUser(정확 일치), addFriend, removeFriend, listFriends, setFavorite, blockUser
 */

function handleUpdateProfile(userId, p) {
  var sheet = getSheet('Users');
  var rowIdx = findRowByColumn(sheet, 1, userId);
  if (rowIdx < 2) return errResponse('USER_NOT_FOUND', '사용자를 찾을 수 없습니다.');
  if (p.displayName !== undefined) {
    var name = String(p.displayName).trim();
    if (!name || name.length > 30) return errResponse('INVALID_NAME', '이름은 1~30자로 입력해 주세요.');
    sheet.getRange(rowIdx, 3).setValue(sanitizeCell(name));
  }
  if (p.statusMessage !== undefined) {
    sheet.getRange(rowIdx, 7).setValue(sanitizeCell(String(p.statusMessage).trim().slice(0, 80)));
  }
  if (p.avatarFileId !== undefined) {
    sheet.getRange(rowIdx, 6).setValue(sanitizeCell(String(p.avatarFileId)));
  }
  CacheService.getScriptCache().remove('users:map');
  return okResponse({ user: getUserById(userId) });
}

function handleGetUser(p) {
  var u = getUserById(String(p.userId || ''));
  if (!u) return errResponse('USER_NOT_FOUND', '사용자를 찾을 수 없습니다.');
  return okResponse({ user: u });
}

function handleSearchUser(p) {
  var loginId = String(p.loginId || '').trim().toLowerCase();
  if (!loginId) return errResponse('INVALID_INPUT', '아이디를 입력해 주세요.');
  var sheet = getSheet('Users');
  var rowIdx = findRowByColumn(sheet, 2, loginId);
  if (rowIdx < 2) return okResponse({ user: null });
  var r = sheet.getRange(rowIdx, 1, 1, 10).getValues()[0];
  if (r[9]) return okResponse({ user: null });
  return okResponse({
    user: {
      userId: String(r[0]),
      loginId: String(r[1]),
      displayName: String(r[2]),
      avatarFileId: String(r[5] || ''),
      statusMessage: String(r[6] || ''),
    },
  });
}

function handleAddFriend(userId, p) {
  var friendId = String(p.friendId || '');
  if (!friendId && p.loginId) {
    var sheetU = getSheet('Users');
    var idxU = findRowByColumn(sheetU, 2, String(p.loginId).trim().toLowerCase());
    if (idxU >= 2) friendId = String(sheetU.getRange(idxU, 1).getValue());
  }
  if (!friendId || friendId === userId) {
    return errResponse('INVALID_FRIEND', '추가할 수 없는 사용자입니다.');
  }
  var target = getUserById(friendId);
  if (!target || target.deleted) return errResponse('USER_NOT_FOUND', '존재하지 않는 아이디입니다.');

  var sheet = getSheet('Friends');
  var rows = sheet.getDataRange().getValues();
  for (var i = 1; i < rows.length; i++) {
    if (String(rows[i][0]) === userId && String(rows[i][1]) === friendId) {
      return okResponse({ friend: target, already: true });
    }
  }
  sheet.appendRow([userId, friendId, Date.now(), false, false]);
  return okResponse({ friend: target });
}

function handleRemoveFriend(userId, p) {
  var friendId = String(p.friendId || '');
  var sheet = getSheet('Friends');
  var rows = sheet.getDataRange().getValues();
  for (var i = rows.length - 1; i >= 1; i--) {
    if (String(rows[i][0]) === userId && String(rows[i][1]) === friendId) {
      sheet.deleteRow(i + 1);
    }
  }
  return okResponse({ removed: true });
}

function handleListFriends(userId) {
  var sheet = getSheet('Friends');
  var rows = sheet.getDataRange().getValues();
  var usersMap = buildUsersMap();
  var list = [];
  for (var i = 1; i < rows.length; i++) {
    if (String(rows[i][0]) === userId && !rows[i][4]) {
      var u = usersMap[String(rows[i][1])];
      if (u && !u.deleted) {
        list.push({
          userId: u.userId,
          loginId: u.loginId,
          displayName: u.displayName,
          avatarFileId: u.avatarFileId,
          statusMessage: u.statusMessage,
          lastSeenAt: u.lastSeenAt,
          favorite: Boolean(rows[i][3]),
        });
      }
    }
  }
  return okResponse({ friends: list });
}

function handleSetFavorite(userId, p) {
  var friendId = String(p.friendId || '');
  var fav = Boolean(p.favorite);
  var sheet = getSheet('Friends');
  var rows = sheet.getDataRange().getValues();
  for (var i = 1; i < rows.length; i++) {
    if (String(rows[i][0]) === userId && String(rows[i][1]) === friendId) {
      sheet.getRange(i + 1, 4).setValue(fav);
      return okResponse({ favorite: fav });
    }
  }
  return errResponse('NOT_FOUND', '친구를 찾을 수 없습니다.');
}

function handleBlockUser(userId, p) {
  var targetId = String(p.friendId || p.targetUserId || '');
  var blocked = p.blocked !== false;
  var sheet = getSheet('Friends');
  var rows = sheet.getDataRange().getValues();
  for (var i = 1; i < rows.length; i++) {
    if (String(rows[i][0]) === userId && String(rows[i][1]) === targetId) {
      sheet.getRange(i + 1, 5).setValue(blocked);
      return okResponse({ blocked: blocked });
    }
  }
  sheet.appendRow([userId, targetId, Date.now(), false, blocked]);
  return okResponse({ blocked: blocked });
}

/** 전체 사용자 맵 (내부 조인용, 60초 캐싱) */
function buildUsersMap() {
  var cached = cacheGetJson('users:map');
  if (cached) return cached;
  var rows = getSheet('Users').getDataRange().getValues();
  var map = {};
  for (var i = 1; i < rows.length; i++) {
    var del = Boolean(rows[i][9]);
    map[String(rows[i][0])] = {
      userId: String(rows[i][0]),
      loginId: String(rows[i][1]),
      displayName: del ? '알 수 없음' : String(rows[i][2]),
      avatarFileId: del ? '' : String(rows[i][5] || ''),
      statusMessage: del ? '' : String(rows[i][6] || ''),
      lastSeenAt: Number(rows[i][8] || 0),
      deleted: del,
    };
  }
  cachePutJson('users:map', map, 60);
  return map;
}

// ==================== Rooms.gs ====================
/**
 * 채팅방 관리 (Rooms.gs)
 * - openDm(고정 dm_A_B), createGroup, listRooms, roomInfo, invite, leaveRoom, renameRoom, setRoomAvatar, setMute, setPin
 */

/** 방 멤버 목록 캐시 (180초 — handleSend/handleSync/handlePush 시트 풀스캔 제거) */
function getRoomMembersCached(roomId) {
  var key = 'rm:' + roomId;
  var cached = cacheGetJson(key);
  if (cached && Array.isArray(cached.members)) return cached.members;

  var rows = getSheet('RoomMembers').getDataRange().getValues();
  var members = [];
  for (var i = 1; i < rows.length; i++) {
    if (String(rows[i][0]) === roomId && !rows[i][6]) {
      members.push({
        userId: String(rows[i][1]),
        rowIdx: i + 1,
        lastReadSeq: Number(rows[i][3] || 0),
        muted: Boolean(rows[i][4]),
        pinned: Boolean(rows[i][5]),
      });
    }
  }
  cachePutJson(key, { members: members }, 180);
  return members;
}

function invalidateRoomMembersCache(roomId) {
  CacheService.getScriptCache().remove('rm:' + roomId);
}

function updateRoomMemberReadCache(roomId, userId, seq) {
  var key = 'rm:' + roomId;
  var cached = cacheGetJson(key);
  if (!cached || !Array.isArray(cached.members)) return;
  for (var i = 0; i < cached.members.length; i++) {
    if (cached.members[i].userId === userId) {
      cached.members[i].lastReadSeq = Math.max(Number(cached.members[i].lastReadSeq || 0), Number(seq || 0));
      break;
    }
  }
  cachePutJson(key, cached, 180);
}

function getRoomMetaCached(roomId) {
  var key = 'roommeta:' + roomId;
  var cached = cacheGetJson(key);
  if (cached && cached.rowIdx) return cached;
  var sh = getSheet('Rooms');
  var idx = findRowByColumn(sh, 1, roomId);
  if (idx < 2) return null;
  var r = sh.getRange(idx, 1, 1, 4).getValues()[0];
  var meta = { rowIdx: idx, type: String(r[1] || 'dm'), title: String(r[2] || ''), avatarFileId: String(r[3] || '') };
  cachePutJson(key, meta, 300);
  return meta;
}

function invalidateRoomMetaCache(roomId) {
  CacheService.getScriptCache().remove('roommeta:' + roomId);
}

/** 방 멤버 여부 확인 (캐시 우선 — 빠른 검증용) */
function isRoomMemberFast(roomId, userId) {
  var members = getRoomMembersCached(roomId);
  for (var i = 0; i < members.length; i++) {
    if (members[i].userId === userId) return members[i];
  }
  return null;
}

/** 방 멤버 여부 확인 (시트 행 정보 포함) */
function getRoomMemberRow(roomId, userId) {
  var fast = isRoomMemberFast(roomId, userId);
  if (fast) {
    return {
      rowIdx: fast.rowIdx,
      data: [roomId, fast.userId, 0, fast.lastReadSeq, fast.muted, fast.pinned, ''],
    };
  }
  var sheet = getSheet('RoomMembers');
  var rows = sheet.getDataRange().getValues();
  for (var i = 1; i < rows.length; i++) {
    if (String(rows[i][0]) === roomId && String(rows[i][1]) === userId && !rows[i][6]) {
      invalidateRoomMembersCache(roomId);
      return { rowIdx: i + 1, data: rows[i] };
    }
  }
  return null;
}

function getActiveRoomMemberIds(roomId) {
  var members = getRoomMembersCached(roomId);
  var ids = [];
  for (var i = 0; i < members.length; i++) ids.push(members[i].userId);
  return ids;
}

/** 1:1 DM 열기 또는 생성 (두 userId 정렬 고정 ID) */
function handleOpenDm(userId, p) {
  var otherId = String(p.targetUserId || '');
  if (!otherId || otherId === userId) return errResponse('INVALID_TARGET', '대화 상대를 확인해 주세요.');
  var other = getUserById(otherId);
  if (!other || other.deleted) return errResponse('USER_NOT_FOUND', '상대방을 찾을 수 없습니다.');

  var pair = [userId, otherId].sort();
  var roomId = 'dm_' + pair[0] + '_' + pair[1];

  return withLock(function () {
    var roomsSheet = getSheet('Rooms');
    var rowIdx = findRowByColumn(roomsSheet, 1, roomId);
    var now = Date.now();
    if (rowIdx < 2) {
      roomsSheet.appendRow([roomId, 'dm', '', '', userId, now, 0, '', now]);
      var rmSheet = getSheet('RoomMembers');
      rmSheet.appendRow([roomId, pair[0], now, 0, false, false, '']);
      rmSheet.appendRow([roomId, pair[1], now, 0, false, false, '']);
      invalidateRoomMembersCache(roomId);
      invalidateRoomMetaCache(roomId);
      bumpUserVer(pair[0]);
      bumpUserVer(pair[1]);
    } else {
      // 나갔던 방이면 복귀
      var rm = getSheet('RoomMembers');
      var rows = rm.getDataRange().getValues();
      for (var i = 1; i < rows.length; i++) {
        if (String(rows[i][0]) === roomId && String(rows[i][1]) === userId && rows[i][6]) {
          rm.getRange(i + 1, 7).setValue('');
          invalidateRoomMembersCache(roomId);
          bumpUserVer(userId);
        }
      }
    }
    return okResponse({ roomId: roomId });
  });
}

/** 그룹방 생성 */
function handleCreateGroup(userId, p) {
  var title = String(p.title || '').trim();
  var memberIds = Array.isArray(p.memberIds) ? p.memberIds.map(String) : [];
  if (memberIds.indexOf(userId) === -1) memberIds.unshift(userId);
  var unique = [];
  for (var i = 0; i < memberIds.length; i++) {
    if (unique.indexOf(memberIds[i]) === -1) unique.push(memberIds[i]);
  }
  if (unique.length < 2) return errResponse('INVALID_MEMBERS', '최소 2명 이상 필요합니다.');
  if (!title) title = '새 그룹방';

  return withLock(function () {
    var roomId = 'grp_' + Utilities.getUuid().replace(/-/g, '').slice(0, 12);
    var now = Date.now();
    getSheet('Rooms').appendRow([roomId, 'group', sanitizeCell(title.slice(0, 40)), '', userId, now, 0, '그룹 채팅방이 생성되었습니다.', now]);
    var rm = getSheet('RoomMembers');
    for (var j = 0; j < unique.length; j++) {
      rm.appendRow([roomId, unique[j], now, 0, false, false, '']);
      bumpUserVer(unique[j]);
    }
    invalidateRoomMembersCache(roomId);
    invalidateRoomMetaCache(roomId);
    return okResponse({ roomId: roomId, title: title });
  });
}

/** 내 채팅방 목록 조회 */
function handleListRooms(userId) {
  var rmRows = getSheet('RoomMembers').getDataRange().getValues();
  var roomRows = getSheet('Rooms').getDataRange().getValues();
  var usersMap = buildUsersMap();

  var myMemberships = {};
  var membersByRoom = {};
  for (var i = 1; i < rmRows.length; i++) {
    if (rmRows[i][6]) continue;
    var rid = String(rmRows[i][0]);
    var uid = String(rmRows[i][1]);
    if (!membersByRoom[rid]) membersByRoom[rid] = [];
    var u = usersMap[uid] || { userId: uid, displayName: '알 수 없음', avatarFileId: '', statusMessage: '' };
    membersByRoom[rid].push({
      userId: uid,
      displayName: u.displayName,
      avatarFileId: u.avatarFileId,
      lastReadSeq: Number(rmRows[i][3] || 0),
    });
    if (uid === userId) {
      myMemberships[rid] = {
        lastReadSeq: Number(rmRows[i][3] || 0),
        muted: Boolean(rmRows[i][4]),
        pinned: Boolean(rmRows[i][5]),
      };
    }
  }

  var rooms = [];
  for (var r = 1; r < roomRows.length; r++) {
    var id = String(roomRows[r][0]);
    var mine = myMemberships[id];
    if (!mine) continue;
    var type = String(roomRows[r][1]);
    var members = membersByRoom[id] || [];
    var title = String(roomRows[r][2] || '');
    var avatarFileId = String(roomRows[r][3] || '');
    if (type === 'dm') {
      for (var m = 0; m < members.length; m++) {
        if (members[m].userId !== userId) {
          title = members[m].displayName;
          avatarFileId = members[m].avatarFileId;
          break;
        }
      }
    }
    var lastSeq = Number(roomRows[r][6] || 0);
    rooms.push({
      roomId: id,
      type: type,
      title: title || '대화방',
      avatarFileId: avatarFileId,
      lastSeq: lastSeq,
      unreadCount: Math.max(0, lastSeq - mine.lastReadSeq),
      lastMessagePreview: String(roomRows[r][7] || ''),
      lastMessageAt: Number(roomRows[r][8] || 0),
      muted: mine.muted,
      pinned: mine.pinned,
      members: members,
    });
  }

  rooms.sort(function (a, b) {
    if (a.pinned !== b.pinned) return a.pinned ? -1 : 1;
    return b.lastMessageAt - a.lastMessageAt;
  });

  return okResponse({ rooms: rooms, userVer: getVer('ver:user:' + userId) });
}

function handleRoomInfo(userId, p) {
  var roomId = String(p.roomId || '');
  if (!getRoomMemberRow(roomId, userId)) return errResponse('FORBIDDEN', '채팅방 멤버가 아닙니다.');
  var list = JSON.parse(handleListRooms(userId).getContent()).data.rooms;
  for (var i = 0; i < list.length; i++) {
    if (list[i].roomId === roomId) return okResponse({ room: list[i] });
  }
  return errResponse('NOT_FOUND', '채팅방을 찾을 수 없습니다.');
}

function handleInvite(userId, p) {
  var roomId = String(p.roomId || '');
  if (!getRoomMemberRow(roomId, userId)) return errResponse('FORBIDDEN', '권한이 없습니다.');
  var ids = Array.isArray(p.memberIds) ? p.memberIds.map(String) : [];
  var rm = getSheet('RoomMembers');
  var now = Date.now();
  for (var i = 0; i < ids.length; i++) {
    if (!getRoomMemberRow(roomId, ids[i])) {
      rm.appendRow([roomId, ids[i], now, 0, false, false, '']);
      bumpUserVer(ids[i]);
    }
  }
  invalidateRoomMembersCache(roomId);
  bumpRoomVer(roomId);
  return okResponse({ invited: ids.length });
}

function handleLeaveRoom(userId, p) {
  var roomId = String(p.roomId || '');
  var mem = getRoomMemberRow(roomId, userId);
  if (!mem) return errResponse('NOT_FOUND', '이미 나간 방입니다.');
  getSheet('RoomMembers').getRange(mem.rowIdx, 7).setValue(Date.now());
  invalidateRoomMembersCache(roomId);
  bumpUserVer(userId);
  bumpRoomVer(roomId);
  return okResponse({ left: true });
}

function handleRenameRoom(userId, p) {
  var roomId = String(p.roomId || '');
  var title = String(p.title || '').trim().slice(0, 40);
  if (!title) return errResponse('INVALID_TITLE', '방 이름을 입력해 주세요.');
  if (!getRoomMemberRow(roomId, userId)) return errResponse('FORBIDDEN', '권한이 없습니다.');
  var sh = getSheet('Rooms');
  var idx = findRowByColumn(sh, 1, roomId);
  if (idx < 2) return errResponse('NOT_FOUND', '방을 찾을 수 없습니다.');
  sh.getRange(idx, 3).setValue(sanitizeCell(title));
  invalidateRoomMetaCache(roomId);
  var ids = getActiveRoomMemberIds(roomId);
  for (var i = 0; i < ids.length; i++) bumpUserVer(ids[i]);
  bumpRoomVer(roomId);
  return okResponse({ title: title });
}

function handleSetRoomAvatar(userId, p) {
  var roomId = String(p.roomId || '');
  if (!getRoomMemberRow(roomId, userId)) return errResponse('FORBIDDEN', '권한이 없습니다.');
  var sh = getSheet('Rooms');
  var idx = findRowByColumn(sh, 1, roomId);
  if (idx >= 2) sh.getRange(idx, 4).setValue(sanitizeCell(String(p.avatarFileId || '')));
  invalidateRoomMetaCache(roomId);
  bumpRoomVer(roomId);
  return okResponse({ ok: true });
}

function handleSetMute(userId, p) {
  var roomId = String(p.roomId || '');
  var mem = getRoomMemberRow(roomId, userId);
  if (!mem) return errResponse('FORBIDDEN', '권한이 없습니다.');
  getSheet('RoomMembers').getRange(mem.rowIdx, 5).setValue(Boolean(p.muted));
  invalidateRoomMembersCache(roomId);
  bumpUserVer(userId);
  return okResponse({ muted: Boolean(p.muted) });
}

function handleSetPin(userId, p) {
  var roomId = String(p.roomId || '');
  var mem = getRoomMemberRow(roomId, userId);
  if (!mem) return errResponse('FORBIDDEN', '권한이 없습니다.');
  getSheet('RoomMembers').getRange(mem.rowIdx, 6).setValue(Boolean(p.pinned));
  invalidateRoomMembersCache(roomId);
  bumpUserVer(userId);
  return okResponse({ pinned: Boolean(p.pinned) });
}

// ==================== Messages.gs ====================
/**
 * 메시지 송수신·히스토리·수정·삭제·반응·검색 (Messages.gs)
 * - LockService 안에서 seq 발급, clientMsgId 10분 중복 방지, 방별 최근 100개 캐싱
 */

var MAX_TEXT_LEN = 5000;
var EDIT_LIMIT_MS = 15 * 60 * 1000; // 15분
var DELETE_LIMIT_MS = 5 * 60 * 1000; // 5분

/** 메시지 전송 */
function handleSend(userId, p) {
  if (!checkRateLimit(userId, 'send', 60, 60)) {
    return errResponse('RATE_LIMITED', '메시지를 너무 빠르게 보내고 있습니다. 잠시 후 다시 시도해 주세요.');
  }
  var roomId = String(p.roomId || '');
  var type = String(p.type || 'text');
  var text = String(p.text || '');
  var clientMsgId = String(p.clientMsgId || '');
  var replyToSeq = p.replyToSeq ? Number(p.replyToSeq) : '';

  if (!roomId) return errResponse('INVALID_ROOM', '채팅방이 지정되지 않았습니다.');
  if (type === 'text' && (!text.trim() || text.length > MAX_TEXT_LEN)) {
    return errResponse('INVALID_TEXT', '메시지는 1~5,000자여야 합니다.');
  }
  var memFast = isRoomMemberFast(roomId, userId);
  if (!memFast) {
    return errResponse('FORBIDDEN', '이 채팅방의 멤버가 아닙니다.');
  }

  // clientMsgId 중복 방지 (10분 캐시)
  if (clientMsgId) {
    var dup = cacheGetJson('dedup:' + roomId + ':' + clientMsgId);
    if (dup) return okResponse({ message: dup, deduplicated: true });
  }

  var usersMap = buildUsersMap();
  var senderName = (usersMap[userId] && usersMap[userId].displayName) || '사용자';

  var saved = withLock(function () {
    var roomsSheet = getSheet('Rooms');
    var roomMeta = getRoomMetaCached(roomId);
    var roomIdx = roomMeta ? roomMeta.rowIdx : findRowByColumn(roomsSheet, 1, roomId);
    if (roomIdx < 2) throw new Error('ROOM_NOT_FOUND');

    var lastSeq = Number(roomsSheet.getRange(roomIdx, 7).getValue() || 0);
    var nextSeq = lastSeq + 1;
    var now = Date.now();
    var messageId = 'm_' + Utilities.getUuid().replace(/-/g, '').slice(0, 14);

    var preview = type === 'image' ? '사진' : type === 'video' ? '동영상' : type === 'file' ? '파일: ' + (p.fileName || '') : text.slice(0, 80);

    getSheet('Messages').appendRow([
      roomId,
      nextSeq,
      messageId,
      sanitizeCell(clientMsgId),
      userId,
      type,
      sanitizeCell(text),
      sanitizeCell(p.fileId || ''),
      sanitizeCell(p.fileName || ''),
      Number(p.fileSize || 0),
      sanitizeCell(p.mimeType || ''),
      replyToSeq,
      now,
      '',
      '',
    ]);

    roomsSheet.getRange(roomIdx, 7, 1, 3).setValues([[nextSeq, sanitizeCell(preview), now]]);

    // 보낸 사람 lastReadSeq 갱신 (캐시된 rowIdx 사용 — 시트 풀스캔 제거)
    if (memFast.rowIdx >= 2) {
      getSheet('RoomMembers').getRange(memFast.rowIdx, 4).setValue(nextSeq);
      updateRoomMemberReadCache(roomId, userId, nextSeq);
    }

    var msgObj = {
      roomId: roomId,
      seq: nextSeq,
      messageId: messageId,
      clientMsgId: clientMsgId,
      senderId: userId,
      senderName: senderName,
      type: type,
      text: text,
      fileId: String(p.fileId || ''),
      fileName: String(p.fileName || ''),
      fileSize: Number(p.fileSize || 0),
      mimeType: String(p.mimeType || ''),
      replyToSeq: replyToSeq ? Number(replyToSeq) : null,
      createdAt: now,
      editedAt: null,
      deletedAt: null,
      reactions: [],
    };

    if (clientMsgId) cachePutJson('dedup:' + roomId + ':' + clientMsgId, msgObj, 600);
    appendRecentMessageCache(roomId, msgObj);

    // 전송 즉시 입력 중 상태 자동 해제 (클라이언트 별도 typing=false 호출 불필요)
    try {
      var tKey = 'typing:' + roomId;
      var tMap = cacheGetJson(tKey);
      if (tMap && tMap[userId]) {
        delete tMap[userId];
        cachePutJson(tKey, tMap, 15);
      }
    } catch (te) {}

    var memberIds = getActiveRoomMemberIds(roomId);
    for (var i = 0; i < memberIds.length; i++) bumpUserVer(memberIds[i]);
    bumpRoomVer(roomId);

    return { msgObj: msgObj, preview: preview, memberIds: memberIds };
  });

  // 푸시 알림 발송 (실시간 메시지 페이로드 포함 → 수신 기기 즉시 표시 + 백그라운드 알림)
  try {
    sendRoomMessagePush(roomId, userId, saved.preview, saved.memberIds, saved.msgObj);
  } catch (e) {}

  return okResponse({ message: saved.msgObj, roomVer: getVer('ver:room:' + roomId) });
}

/** 최근 메시지 100개 캐시 (100KB 제한 고려해 50개씩 2청크 저장) */
function appendRecentMessageCache(roomId, msgObj) {
  var list = getRecentMessagesFromCache(roomId) || [];
  list.push(msgObj);
  if (list.length > 100) list = list.slice(list.length - 100);
  saveRecentMessagesCache(roomId, list);
}

function saveRecentMessagesCache(roomId, list) {
  var cache = CacheService.getScriptCache();
  var part1 = list.slice(0, 50);
  var part2 = list.slice(50, 100);
  cache.put('msgs:' + roomId + ':0', JSON.stringify(part1), 3600);
  cache.put('msgs:' + roomId + ':1', JSON.stringify(part2), 3600);
}

function getRecentMessagesFromCache(roomId) {
  var cache = CacheService.getScriptCache();
  var r0 = cache.get('msgs:' + roomId + ':0');
  if (!r0) return null;
  var r1 = cache.get('msgs:' + roomId + ':1');
  try {
    return JSON.parse(r0).concat(r1 ? JSON.parse(r1) : []);
  } catch (e) {
    return null;
  }
}

/** 메시지 히스토리 조회 */
function handleHistory(userId, p) {
  var roomId = String(p.roomId || '');
  var beforeSeq = p.beforeSeq ? Number(p.beforeSeq) : 999999999;
  var limit = Math.min(50, Math.max(1, Number(p.limit || 50)));
  if (!getRoomMemberRow(roomId, userId)) return errResponse('FORBIDDEN', '권한이 없습니다.');

  var rows = getSheet('Messages').getDataRange().getValues();
  var usersMap = buildUsersMap();
  var reactionsMap = buildReactionsMap(roomId);
  var out = [];

  for (var i = rows.length - 1; i >= 1 && out.length < limit; i--) {
    if (String(rows[i][0]) !== roomId) continue;
    var seq = Number(rows[i][1]);
    if (seq >= beforeSeq) continue;
    out.push(rowToMessage(rows[i], usersMap, reactionsMap));
  }
  out.reverse();
  return okResponse({ messages: out, roomVer: getVer('ver:room:' + roomId) });
}

function rowToMessage(r, usersMap, reactionsMap) {
  var senderId = String(r[4]);
  var u = usersMap[senderId] || { displayName: '알 수 없음' };
  var seq = Number(r[1]);
  var deletedAt = r[14] ? Number(r[14]) : null;
  return {
    roomId: String(r[0]),
    seq: seq,
    messageId: String(r[2]),
    clientMsgId: String(r[3] || ''),
    senderId: senderId,
    senderName: u.displayName,
    type: String(r[5]),
    text: deletedAt ? '' : String(r[6] || ''),
    fileId: deletedAt ? '' : String(r[7] || ''),
    fileName: deletedAt ? '' : String(r[8] || ''),
    fileSize: Number(r[9] || 0),
    mimeType: String(r[10] || ''),
    replyToSeq: r[11] ? Number(r[11]) : null,
    createdAt: Number(r[12] || 0),
    editedAt: r[13] ? Number(r[13]) : null,
    deletedAt: deletedAt,
    reactions: reactionsMap[seq] || [],
  };
}

function buildReactionsMap(roomId) {
  var cacheKey = 'react:' + roomId;
  var cached = cacheGetJson(cacheKey);
  if (cached) return cached;

  var rows = getSheet('Reactions').getDataRange().getValues();
  var bySeq = {};
  for (var i = 1; i < rows.length; i++) {
    if (String(rows[i][0]) !== roomId) continue;
    var seq = Number(rows[i][1]);
    var uid = String(rows[i][2]);
    var emoji = String(rows[i][3]);
    if (!bySeq[seq]) bySeq[seq] = {};
    if (!bySeq[seq][emoji]) bySeq[seq][emoji] = [];
    if (bySeq[seq][emoji].indexOf(uid) === -1) bySeq[seq][emoji].push(uid);
  }
  var result = {};
  var seqs = Object.keys(bySeq);
  for (var s = 0; s < seqs.length; s++) {
    var k = seqs[s];
    result[k] = Object.keys(bySeq[k]).map(function (em) {
      return { emoji: em, users: bySeq[k][em] };
    });
  }
  cachePutJson(cacheKey, result, 180);
  return result;
}

/** 메시지 수정 (15분 이내, 본인만) */
function handleEditMessage(userId, p) {
  var roomId = String(p.roomId || '');
  var seq = Number(p.seq || 0);
  var newText = String(p.text || '').trim();
  if (!newText || newText.length > MAX_TEXT_LEN) return errResponse('INVALID_TEXT', '내용을 확인해 주세요.');

  var sheet = getSheet('Messages');
  var rows = sheet.getDataRange().getValues();
  for (var i = rows.length - 1; i >= 1; i--) {
    if (String(rows[i][0]) === roomId && Number(rows[i][1]) === seq) {
      if (String(rows[i][4]) !== userId) return errResponse('FORBIDDEN', '본인 메시지만 수정할 수 있습니다.');
      if (Date.now() - Number(rows[i][12]) > EDIT_LIMIT_MS) return errResponse('EDIT_EXPIRED', '전송 후 15분 이내에만 수정할 수 있습니다.');
      var now = Date.now();
      sheet.getRange(i + 1, 7).setValue(sanitizeCell(newText));
      sheet.getRange(i + 1, 14).setValue(now);
      CacheService.getScriptCache().remove('msgs:' + roomId + ':0');
      bumpRoomVer(roomId);
      return okResponse({ editedAt: now });
    }
  }
  return errResponse('NOT_FOUND', '메시지를 찾을 수 없습니다.');
}

/** 메시지 모두에게 삭제 (5분 이내, 파일 메시지는 Drive 휴지통 이동) */
function handleDeleteMessage(userId, p) {
  var roomId = String(p.roomId || '');
  var seq = Number(p.seq || 0);
  var sheet = getSheet('Messages');
  var rows = sheet.getDataRange().getValues();
  for (var i = rows.length - 1; i >= 1; i--) {
    if (String(rows[i][0]) === roomId && Number(rows[i][1]) === seq) {
      if (String(rows[i][4]) !== userId) return errResponse('FORBIDDEN', '본인 메시지만 삭제할 수 있습니다.');
      if (Date.now() - Number(rows[i][12]) > DELETE_LIMIT_MS) return errResponse('DELETE_EXPIRED', '전송 후 5분 이내에만 삭제할 수 있습니다.');
      var fileId = String(rows[i][7] || '');
      if (fileId) {
        try { DriveApp.getFileById(fileId).setTrashed(true); } catch (e) {}
      }
      var now = Date.now();
      sheet.getRange(i + 1, 7).setValue('');
      sheet.getRange(i + 1, 15).setValue(now);
      CacheService.getScriptCache().remove('msgs:' + roomId + ':0');
      bumpRoomVer(roomId);
      return okResponse({ deletedAt: now });
    }
  }
  return errResponse('NOT_FOUND', '메시지를 찾을 수 없습니다.');
}

/** 이모지 반응 토글 */
function handleReact(userId, p) {
  var roomId = String(p.roomId || '');
  var seq = Number(p.seq || 0);
  var emoji = String(p.emoji || '').trim();
  if (!emoji || !getRoomMemberRow(roomId, userId)) return errResponse('INVALID_INPUT', '잘못된 요청입니다.');

  var sheet = getSheet('Reactions');
  var rows = sheet.getDataRange().getValues();
  for (var i = rows.length - 1; i >= 1; i--) {
    if (String(rows[i][0]) === roomId && Number(rows[i][1]) === seq && String(rows[i][2]) === userId && String(rows[i][3]) === emoji) {
      sheet.deleteRow(i + 1);
      CacheService.getScriptCache().remove('react:' + roomId);
      bumpRoomVer(roomId);
      return okResponse({ toggled: 'removed' });
    }
  }
  sheet.appendRow([roomId, seq, userId, sanitizeCell(emoji), Date.now()]);
  CacheService.getScriptCache().remove('react:' + roomId);
  bumpRoomVer(roomId);
  return okResponse({ toggled: 'added' });
}

/** 방 안 메시지 검색 */
function handleSearchMessages(userId, p) {
  var roomId = String(p.roomId || '');
  var q = String(p.query || '').trim().toLowerCase();
  if (!q || !getRoomMemberRow(roomId, userId)) return okResponse({ messages: [] });
  var rows = getSheet('Messages').getDataRange().getValues();
  var usersMap = buildUsersMap();
  var out = [];
  for (var i = rows.length - 1; i >= 1 && out.length < 50; i--) {
    if (String(rows[i][0]) !== roomId || rows[i][14]) continue;
    var text = String(rows[i][6] || '') + ' ' + String(rows[i][8] || '');
    if (text.toLowerCase().indexOf(q) !== -1) {
      out.push(rowToMessage(rows[i], usersMap, {}));
    }
  }
  return okResponse({ messages: out });
}

// ==================== Sync.gs ====================
/**
 * 실시간 동기화·입력 중·읽음 처리 (Sync.gs)
 * - 변화 없을 때 시트를 건드리지 않고 캐시 버전만 비교해 즉시 {unchanged:true} 반환 (목표 700ms 이하)
 */

function handleSync(userId, p) {
  var cache = CacheService.getScriptCache();
  var knownUserVer = Number(p.knownUserVer || 0);
  var openRoomId = p.openRoomId ? String(p.openRoomId) : '';
  var knownRoomVer = Number(p.knownRoomVer || 0);
  var lastSeq = Number(p.lastSeq || 0);

  // 현재 보고 있는 방 TTL 8초 갱신 (푸시 억제용 — 백그라운드 전환 시 sendBeacon으로 즉시 삭제됨)
  if (openRoomId) {
    cache.put('viewing:' + userId, openRoomId, 8);
  } else {
    cache.remove('viewing:' + userId);
  }

  var curUserVer = getVer('ver:user:' + userId);
  var curRoomVer = openRoomId ? getVer('ver:room:' + openRoomId) : 0;

  // 입력 중 목록 읽기 (캐시 전용)
  var typingUsers = [];
  if (openRoomId) {
    var tMap = cacheGetJson('typing:' + openRoomId) || {};
    var now = Date.now();
    var uids = Object.keys(tMap);
    for (var i = 0; i < uids.length; i++) {
      if (uids[i] !== userId && Number(tMap[uids[i]]) > now) {
        typingUsers.push(uids[i]);
      }
    }
  }

  var userChanged = curUserVer !== knownUserVer;
  var roomChanged = Boolean(openRoomId) && (curRoomVer !== knownRoomVer || knownRoomVer === 0);

  // 변화 없으면 시트 I/O 없이 즉시 반환!
  if (!userChanged && !roomChanged) {
    return okResponse({
      unchanged: true,
      userVer: curUserVer,
      roomVer: curRoomVer,
      typing: typingUsers,
    });
  }

  var payload = {
    unchanged: false,
    userVer: curUserVer,
    roomVer: curRoomVer,
    typing: typingUsers,
  };

  if (userChanged) {
    payload.rooms = JSON.parse(handleListRooms(userId).getContent()).data.rooms;
  }

  if (roomChanged && isRoomMemberFast(openRoomId, userId)) {
    var recent = getRecentMessagesFromCache(openRoomId);
    var newMessages = [];
    var cacheCoversGap = Boolean(recent && recent.length > 0 && (lastSeq === 0 || recent[0].seq <= lastSeq + 1));

    if (cacheCoversGap) {
      var usersMap = buildUsersMap();
      var reactMap = buildReactionsMap(openRoomId);
      for (var m = 0; m < recent.length; m++) {
        if (recent[m].seq > lastSeq) {
          recent[m].senderName = (usersMap[recent[m].senderId] || {}).displayName || recent[m].senderName || '알 수 없음';
          recent[m].reactions = reactMap[recent[m].seq] || [];
          newMessages.push(recent[m]);
        }
      }
    } else {
      var hist = JSON.parse(handleHistory(userId, { roomId: openRoomId, limit: 50 }).getContent()).data.messages;
      newMessages = hist.filter(function (x) { return x.seq > lastSeq; });
    }
    payload.newMessages = newMessages;

    // 캐시된 멤버별 lastReadSeq 반환 (RoomMembers 시트 풀스캔 제거)
    var cachedMembers = getRoomMembersCached(openRoomId);
    var reads = {};
    for (var r = 0; r < cachedMembers.length; r++) {
      reads[cachedMembers[r].userId] = Number(cachedMembers[r].lastReadSeq || 0);
    }
    payload.memberReads = reads;
  }

  return okResponse(payload);
}

/** 입력 중 신호 (속도 우선, 락 없음, TTL 6초) */
function handleTyping(userId, p) {
  var roomId = String(p.roomId || '');
  var isTyping = Boolean(p.isTyping);
  if (!roomId) return okResponse({ ok: true });
  var key = 'typing:' + roomId;
  var map = cacheGetJson(key) || {};
  if (isTyping) {
    map[userId] = Date.now() + 6000;
  } else {
    delete map[userId];
  }
  cachePutJson(key, map, 15);
  return okResponse({ ok: true });
}

/** 읽음 처리 (커지는 방향으로만 갱신) */
function handleMarkRead(userId, p) {
  var roomId = String(p.roomId || '');
  var seq = Number(p.seq || 0);
  if (!roomId || seq <= 0) return okResponse({ ok: true });
  var mem = getRoomMemberRow(roomId, userId);
  if (!mem) return errResponse('FORBIDDEN', '권한이 없습니다.');

  var current = Number(mem.data[3] || 0);
  if (seq > current) {
    getSheet('RoomMembers').getRange(mem.rowIdx, 4).setValue(seq);
    updateRoomMemberReadCache(roomId, userId, seq);
    bumpRoomVer(roomId);
    bumpUserVer(userId);
  }
  return okResponse({ lastReadSeq: Math.max(current, seq) });
}

// ==================== Files.gs ====================
/**
 * 대용량 파일 업로드 (Files.gs)
 * - Drive API v3 Resumable Upload 세션 생성 (Origin CORS 헤더 포함)
 * - CORS 폴백용 uploadChunkRelay, finalizeUpload, storageInfo
 */

var ALLOWED_ORIGIN = 'https://jason2538.github.io';

/** Drive v3 재개 가능 업로드 세션 생성 */
function handleCreateUpload(userId, p) {
  var roomId = String(p.roomId || '');
  var fileName = String(p.fileName || 'file').trim();
  var size = Number(p.size || 0);
  var mimeType = String(p.mimeType || 'application/octet-stream');
  var target = p.target === 'avatar' ? 'avatar' : 'file';

  if (target === 'file' && !getRoomMemberRow(roomId, userId)) {
    return errResponse('FORBIDDEN', '채팅방 멤버만 파일을 올릴 수 있습니다.');
  }
  if (size <= 0) return errResponse('INVALID_SIZE', '파일 크기가 올바르지 않습니다.');

  // 남은 Drive 용량 확인
  var used = DriveApp.getStorageUsed();
  var limit = DriveApp.getStorageLimit();
  if (limit > 0 && used + size > limit) {
    return errResponse('QUOTA_EXCEEDED', 'Google Drive 저장 공간이 부족합니다.');
  }

  var folderId = target === 'avatar' ? getProp('DRIVE_AVATARS_FOLDER_ID') : getProp('DRIVE_FILES_FOLDER_ID');
  var origin = p.origin && /^https?:\/\//.test(String(p.origin)) ? String(p.origin) : ALLOWED_ORIGIN;

  var res = UrlFetchApp.fetch('https://www.googleapis.com/upload/drive/v3/files?uploadType=resumable', {
    method: 'post',
    contentType: 'application/json; charset=UTF-8',
    headers: {
      Authorization: 'Bearer ' + ScriptApp.getOAuthToken(),
      'X-Upload-Content-Type': mimeType,
      'X-Upload-Content-Length': String(size),
      Origin: origin,
    },
    payload: JSON.stringify({
      name: fileName,
      parents: [folderId],
    }),
    muteHttpExceptions: true,
  });

  if (res.getResponseCode() !== 200) {
    return errResponse('UPLOAD_INIT_FAILED', '업로드 세션을 생성하지 못했습니다: ' + res.getContentText());
  }

  var headers = res.getAllHeaders();
  var location = headers.Location || headers.location;
  if (!location) return errResponse('NO_UPLOAD_URL', '세션 URL을 받지 못했습니다.');

  return okResponse({ uploadUrl: location, folderId: folderId });
}

/** CORS 차단 시 대체 경로: base64 조각을 Apps Script가 대신 PUT */
function handleUploadChunkRelay(userId, p) {
  var uploadUrl = String(p.uploadUrl || '');
  var contentRange = String(p.contentRange || '');
  var base64Data = String(p.base64Data || '');
  var mimeType = String(p.mimeType || 'application/octet-stream');

  if (uploadUrl.indexOf('https://www.googleapis.com/upload/drive/v3/files') !== 0) {
    return errResponse('INVALID_URL', '허용되지 않은 업로드 URL입니다.');
  }

  var bytes = Utilities.base64Decode(base64Data);
  var res = UrlFetchApp.fetch(uploadUrl, {
    method: 'put',
    contentType: mimeType,
    headers: {
      'Content-Range': contentRange,
    },
    payload: bytes,
    muteHttpExceptions: true,
  });

  var code = res.getResponseCode();
  var headers = res.getAllHeaders();
  if (code === 308) {
    return okResponse({ status: 308, range: headers.Range || headers.range || '' });
  }
  if (code === 200 || code === 201) {
    var body = JSON.parse(res.getContentText());
    return okResponse({ status: code, fileId: body.id });
  }
  return errResponse('RELAY_FAILED', '조각 업로드 실패 (' + code + '): ' + res.getContentText());
}

/** 업로드 완료 검증 + 공유 권한 부여 + 파일 메시지 등록 */
function handleFinalizeUpload(userId, p) {
  var fileId = String(p.fileId || '');
  var roomId = String(p.roomId || '');
  var target = p.target === 'avatar' ? 'avatar' : 'file';

  if (!fileId) return errResponse('INVALID_FILE', '파일 ID가 없습니다.');

  var file;
  try {
    file = DriveApp.getFileById(fileId);
  } catch (e) {
    return errResponse('FILE_NOT_FOUND', '업로드된 파일을 찾을 수 없습니다.');
  }

  // 링크가 있는 모든 사용자 보기 권한 설정
  file.setSharing(DriveApp.Access.ANYONE_WITH_LINK, DriveApp.Permission.VIEW);

  if (target === 'avatar') {
    handleUpdateProfile(userId, { avatarFileId: fileId });
    return okResponse({ fileId: fileId });
  }

  var mime = file.getMimeType() || String(p.mimeType || 'application/octet-stream');
  var msgType = mime.indexOf('image/') === 0 ? 'image' : mime.indexOf('video/') === 0 ? 'video' : 'file';

  return handleSend(userId, {
    roomId: roomId,
    type: msgType,
    text: String(p.caption || ''),
    fileId: fileId,
    fileName: file.getName(),
    fileSize: file.getSize(),
    mimeType: mime,
    clientMsgId: p.clientMsgId || '',
    replyToSeq: p.replyToSeq || '',
  });
}

/** Google Drive 저장 공간 조회 */
function handleStorageInfo() {
  return okResponse({
    usedBytes: DriveApp.getStorageUsed(),
    limitBytes: DriveApp.getStorageLimit(),
  });
}

// ==================== Push.gs ====================
/**
 * Firebase Cloud Messaging (FCM HTTP v1) 푸시 알림 & 실시간 메시지 전달 (Push.gs)
 * - PushTokens 캐싱으로 시트 풀스캔 제거
 * - 서버측 viewing:uid 차단 제거 → 각 기기의 서비스워커가 포그라운드/백그라운드를 정확히 판별
 *   (멀티기기, 화면 잠금 직후 누락 문제 완전 해결 + 포그라운드에서는 FCM 데이터로 메시지 즉시 표시!)
 */

var FCM_SCOPE = 'https://www.googleapis.com/auth/firebase.messaging';

function invalidatePushTokensCache(userId) {
  if (userId) CacheService.getScriptCache().remove('pt:' + userId);
}

function handleRegisterPushToken(userId, p) {
  var fcmToken = String(p.fcmToken || '').trim();
  if (!fcmToken) return errResponse('INVALID_TOKEN', '푸시 토큰이 비어 있습니다.');
  var platform = String(p.platform || 'desktop');
  var ua = String(p.userAgent || '').slice(0, 180);

  var sheet = getSheet('PushTokens');
  var rows = sheet.getDataRange().getValues();
  var now = Date.now();
  for (var i = 1; i < rows.length; i++) {
    if (String(rows[i][1]) === fcmToken) {
      var prevUid = String(rows[i][0] || '');
      sheet.getRange(i + 1, 1, 1, 5).setValues([[userId, fcmToken, platform, sanitizeCell(ua), now]]);
      invalidatePushTokensCache(prevUid);
      invalidatePushTokensCache(userId);
      return okResponse({ registered: true, updated: true });
    }
  }
  sheet.appendRow([userId, fcmToken, platform, sanitizeCell(ua), now]);
  invalidatePushTokensCache(userId);
  return okResponse({ registered: true });
}

function handleUnregisterPushToken(userId, p) {
  var fcmToken = String(p.fcmToken || '').trim();
  var sheet = getSheet('PushTokens');
  var rows = sheet.getDataRange().getValues();
  for (var i = rows.length - 1; i >= 1; i--) {
    if (String(rows[i][0]) === userId && (!fcmToken || String(rows[i][1]) === fcmToken)) {
      sheet.deleteRow(i + 1);
    }
  }
  invalidatePushTokensCache(userId);
  return okResponse({ unregistered: true });
}

/** 테스트 알림 발송 (delaySec: 0~10초 지연 후 발송 → 앱 완전히 닫고 실제 서버 FCM 도착 확인용) */
function handleTestPush(userId, p) {
  if (!getProp('FCM_SA_JSON')) {
    return errResponse('FCM_NOT_CONFIGURED', 'Apps Script 속성에 FCM_SA_JSON이 설정되지 않았습니다.');
  }
  var tokens = getTokensForUsers([userId]);
  if (tokens.length === 0) {
    return errResponse('NO_PUSH_TOKEN', '등록된 푸시 알림 기기가 없습니다. 먼저 알림을 켜 주세요.');
  }
  var delaySec = Math.max(0, Math.min(10, Number((p && p.delaySec) || 0)));
  if (delaySec > 0) {
    Utilities.sleep(Math.round(delaySec * 1000));
  }
  var sent = dispatchFcmBatch(tokens, {
    title: delaySec > 0 ? 'Echo 종료 상태 푸시 테스트' : 'Echo 테스트 알림',
    body:
      delaySec > 0
        ? '앱을 완전히 닫은 상태에서도 서버 FCM 알림이 정상 도착했습니다!'
        : '앱이 꺼져 있어도 이렇게 즉시 알림이 도착합니다!',
    roomId: '',
  });
  return okResponse({ sent: sent, total: tokens.length, delaySec: delaySec });
}

/** 방 메시지 저장 후 수신 대상자에게 병렬 푸시 + 실시간 메시지 데이터 발송 */
function sendRoomMessagePush(roomId, senderId, preview, memberIds, msgObj) {
  if (!getProp('FCM_SA_JSON')) return;

  var usersMap = buildUsersMap();
  var sender = usersMap[senderId] || getUserById(senderId) || { displayName: 'Echo' };

  // 캐시된 방 메타 & 멤버 뮤트 정보 사용 (시트 재읽기 제거)
  var roomMeta = getRoomMetaCached(roomId) || { type: 'dm', title: '' };
  var members = getRoomMembersCached(roomId);
  var mutedSet = {};
  for (var i = 0; i < members.length; i++) {
    if (members[i].muted) mutedSet[members[i].userId] = true;
  }

  // 중요: 서버에서 viewing:uid로 푸시를 막지 않음!
  // -> 멀티기기(폰+태블릿) 및 화면 잠금 직후 알림 누락 완전 방지
  // -> 포그라운드에서 같은 방을 보고 있는 기기는 서비스워커가 알림만 숨기고 메시지를 즉시 화면에 반영!
  var targetUserIds = [];
  for (var j = 0; j < memberIds.length; j++) {
    var uid = memberIds[j];
    if (uid === senderId) continue;
    if (mutedSet[uid]) continue;
    targetUserIds.push(uid);
  }
  if (targetUserIds.length === 0) return;

  var tokens = getTokensForUsers(targetUserIds);
  if (tokens.length === 0) return;

  var title =
    roomMeta.type === 'group' && roomMeta.title
      ? roomMeta.title + ' · ' + sender.displayName
      : sender.displayName;
  dispatchFcmBatch(tokens, {
    title: title,
    body: preview || '새 메시지가 도착했습니다',
    roomId: roomId,
    msgObj: msgObj || null,
  });
}

function getTokensForUsers(userIds) {
  var cache = CacheService.getScriptCache();
  var missing = [];
  var out = [];

  for (var i = 0; i < userIds.length; i++) {
    var uid = userIds[i];
    var cached = cacheGetJson('pt:' + uid);
    if (cached && Array.isArray(cached.tokens)) {
      for (var c = 0; c < cached.tokens.length; c++) out.push(cached.tokens[c]);
    } else {
      missing.push(uid);
    }
  }

  if (missing.length > 0) {
    var missSet = {};
    var byUser = {};
    for (var m = 0; m < missing.length; m++) {
      missSet[missing[m]] = true;
      byUser[missing[m]] = [];
    }
    var rows = getSheet('PushTokens').getDataRange().getValues();
    for (var r = 1; r < rows.length; r++) {
      var rUid = String(rows[r][0] || '');
      if (missSet[rUid] && rows[r][1]) {
        var tk = String(rows[r][1]);
        byUser[rUid].push(tk);
        out.push(tk);
      }
    }
    for (var k = 0; k < missing.length; k++) {
      cachePutJson('pt:' + missing[k], { tokens: byUser[missing[k]] }, 300);
    }
  }

  // 중복 토큰 제거
  var seen = {};
  var dedup = [];
  for (var d = 0; d < out.length; d++) {
    if (!seen[out[d]]) {
      seen[out[d]] = true;
      dedup.push(out[d]);
    }
  }
  return dedup;
}

/** 서비스 계정 JSON으로 OAuth2 액세스 토큰 발급 (50분 캐시) */
function getFcmAccessToken() {
  var cache = CacheService.getScriptCache();
  var cached = cache.get('fcm:access_token');
  var saRaw = getProp('FCM_SA_JSON');
  if (!saRaw) throw new Error('FCM_NOT_CONFIGURED');
  var sa = JSON.parse(saRaw);

  if (cached) return { token: cached, projectId: sa.project_id };

  var now = Math.floor(Date.now() / 1000);
  var header = Utilities.base64EncodeWebSafe(JSON.stringify({ alg: 'RS256', typ: 'JWT' })).replace(/=+$/, '');
  var claim = Utilities.base64EncodeWebSafe(
    JSON.stringify({
      iss: sa.client_email,
      scope: FCM_SCOPE,
      aud: 'https://oauth2.googleapis.com/token',
      iat: now,
      exp: now + 3600,
    })
  ).replace(/=+$/, '');

  var sigBytes = Utilities.computeRsaSha256Signature(header + '.' + claim, sa.private_key);
  var sig = Utilities.base64EncodeWebSafe(sigBytes).replace(/=+$/, '');
  var jwt = header + '.' + claim + '.' + sig;

  var res = UrlFetchApp.fetch('https://oauth2.googleapis.com/token', {
    method: 'post',
    payload: {
      grant_type: 'urn:ietf:params:oauth:grant-type:jwt-bearer',
      assertion: jwt,
    },
    muteHttpExceptions: true,
  });

  var json = JSON.parse(res.getContentText());
  if (!json.access_token) throw new Error('FCM_TOKEN_FAILED: ' + res.getContentText());
  cache.put('fcm:access_token', json.access_token, 3000); // 50분
  return { token: json.access_token, projectId: sa.project_id };
}

/** FCM HTTP v1 병렬 발송 (High Priority + 실시간 메시지 데이터 포함) */
function dispatchFcmBatch(tokens, msg) {
  var auth = getFcmAccessToken();
  var url = 'https://fcm.googleapis.com/v1/projects/' + auth.projectId + '/messages:send';
  var m = msg.msgObj || null;

  var dataPayload = {
    title: String(msg.title || 'Echo'),
    body: String(msg.body || ''),
    roomId: String(msg.roomId || ''),
    tag: String(msg.roomId || 'echo'),
    sentAt: String(Date.now()),
  };

  if (m) {
    dataPayload.seq = String(m.seq || 0);
    dataPayload.messageId = String(m.messageId || '');
    dataPayload.clientMsgId = String(m.clientMsgId || '');
    dataPayload.senderId = String(m.senderId || '');
    dataPayload.senderName = String(m.senderName || '');
    dataPayload.msgType = String(m.type || 'text');
    dataPayload.text = String(m.text || '').slice(0, 1200);
    dataPayload.createdAt = String(m.createdAt || Date.now());
  }

  var requests = tokens.map(function (tk) {
    return {
      url: url,
      method: 'post',
      contentType: 'application/json',
      headers: { Authorization: 'Bearer ' + auth.token },
      payload: JSON.stringify({
        message: {
          token: tk,
          data: dataPayload,
          android: {
            priority: 'HIGH',
            ttl: '86400s',
          },
          webpush: {
            headers: {
              Urgency: 'high',
              TTL: '86400',
            },
          },
          apns: {
            headers: {
              'apns-priority': '10',
            },
            payload: {
              aps: {
                sound: 'default',
                'interruption-level': 'time-sensitive',
              },
            },
          },
        },
      }),
      muteHttpExceptions: true,
    };
  });

  var responses = UrlFetchApp.fetchAll(requests);
  var deadTokens = [];
  var okCount = 0;

  for (var i = 0; i < responses.length; i++) {
    var code = responses[i].getResponseCode();
    if (code >= 200 && code < 300) {
      okCount++;
    } else if (code === 404 || responses[i].getContentText().indexOf('UNREGISTERED') !== -1) {
      deadTokens.push(tokens[i]);
    }
  }

  // 만료/무효 토큰 정리 + 캐시 무효화
  if (deadTokens.length > 0) {
    var sheet = getSheet('PushTokens');
    var rows = sheet.getDataRange().getValues();
    for (var r = rows.length - 1; r >= 1; r--) {
      if (deadTokens.indexOf(String(rows[r][1])) !== -1) {
        invalidatePushTokensCache(String(rows[r][0] || ''));
        sheet.deleteRow(r + 1);
      }
    }
  }
  return okCount;
}

// ==================== Admin.gs ====================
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

// ==================== Main.gs ====================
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
