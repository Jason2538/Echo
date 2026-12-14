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
