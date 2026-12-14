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
