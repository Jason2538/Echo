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
