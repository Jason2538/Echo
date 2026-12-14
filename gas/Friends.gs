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
