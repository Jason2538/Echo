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
