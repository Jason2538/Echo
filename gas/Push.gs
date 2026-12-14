/**
 * Firebase Cloud Messaging (FCM HTTP v1) 푸시 알림 (Push.gs)
 * - 서비스 계정 JSON(Script Properties: FCM_SA_JSON)으로 RS256 JWT 생성 -> 액세스 토큰 50분 캐시
 * - 앱 종료·잠금화면에서도 즉시 깨어나도록 High Priority / Urgency: high / time-sensitive 설정
 */

var FCM_SCOPE = 'https://www.googleapis.com/auth/firebase.messaging';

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
      sheet.getRange(i + 1, 1, 1, 5).setValues([[userId, fcmToken, platform, sanitizeCell(ua), now]]);
      return okResponse({ registered: true, updated: true });
    }
  }
  sheet.appendRow([userId, fcmToken, platform, sanitizeCell(ua), now]);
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
  return okResponse({ unregistered: true });
}

/** 테스트 알림 발송 */
function handleTestPush(userId) {
  var tokens = getTokensForUsers([userId]);
  if (tokens.length === 0) {
    return errResponse('NO_PUSH_TOKEN', '등록된 푸시 알림 기기가 없습니다. 먼저 알림을 켜 주세요.');
  }
  var sent = dispatchFcmBatch(tokens, {
    title: 'Echo 테스트 알림',
    body: '앱이 꺼져 있어도 이렇게 즉시 알림이 도착합니다!',
    roomId: '',
  });
  return okResponse({ sent: sent });
}

/** 방 메시지 저장 후 수신 대상자에게 병렬 푸시 발송 */
function sendRoomMessagePush(roomId, senderId, preview, memberIds) {
  if (!getProp('FCM_SA_JSON')) return; // Firebase 미설정 시 조용히 스킵

  var cache = CacheService.getScriptCache();
  var sender = getUserById(senderId) || { displayName: 'Echo' };

  // 방 정보 & 뮤트 멤버 필터
  var roomsSheet = getSheet('Rooms');
  var rIdx = findRowByColumn(roomsSheet, 1, roomId);
  var roomType = rIdx >= 2 ? String(roomsSheet.getRange(rIdx, 2).getValue()) : 'dm';
  var roomTitle = rIdx >= 2 ? String(roomsSheet.getRange(rIdx, 3).getValue()) : '';

  var rmRows = getSheet('RoomMembers').getDataRange().getValues();
  var mutedSet = {};
  for (var i = 1; i < rmRows.length; i++) {
    if (String(rmRows[i][0]) === roomId && rmRows[i][4]) {
      mutedSet[String(rmRows[i][1])] = true;
    }
  }

  var targetUserIds = [];
  for (var j = 0; j < memberIds.length; j++) {
    var uid = memberIds[j];
    if (uid === senderId) continue;
    if (mutedSet[uid]) continue;
    // 지금 이 방을 보고 있는 사람은 푸시 생략
    if (cache.get('viewing:' + uid) === roomId) continue;
    targetUserIds.push(uid);
  }
  if (targetUserIds.length === 0) return;

  var tokens = getTokensForUsers(targetUserIds);
  if (tokens.length === 0) return;

  var title = roomType === 'group' && roomTitle ? roomTitle + ' · ' + sender.displayName : sender.displayName;
  dispatchFcmBatch(tokens, { title: title, body: preview || '새 메시지가 도착했습니다', roomId: roomId });
}

function getTokensForUsers(userIds) {
  var set = {};
  for (var i = 0; i < userIds.length; i++) set[userIds[i]] = true;
  var rows = getSheet('PushTokens').getDataRange().getValues();
  var out = [];
  for (var r = 1; r < rows.length; r++) {
    if (set[String(rows[r][0])] && rows[r][1]) {
      out.push(String(rows[r][1]));
    }
  }
  return out;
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

/** FCM HTTP v1 병렬 발송 (High Priority / 잠금화면 깨우기 최적화) */
function dispatchFcmBatch(tokens, msg) {
  var auth = getFcmAccessToken();
  var url = 'https://fcm.googleapis.com/v1/projects/' + auth.projectId + '/messages:send';

  var requests = tokens.map(function (tk) {
    return {
      url: url,
      method: 'post',
      contentType: 'application/json',
      headers: { Authorization: 'Bearer ' + auth.token },
      payload: JSON.stringify({
        message: {
          token: tk,
          data: {
            title: String(msg.title || 'Echo'),
            body: String(msg.body || ''),
            roomId: String(msg.roomId || ''),
            tag: String(msg.roomId || 'echo'),
            sentAt: String(Date.now()),
          },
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

  // 만료/무효 토큰 정리
  if (deadTokens.length > 0) {
    var sheet = getSheet('PushTokens');
    var rows = sheet.getDataRange().getValues();
    for (var r = rows.length - 1; r >= 1; r--) {
      if (deadTokens.indexOf(String(rows[r][1])) !== -1) {
        sheet.deleteRow(r + 1);
      }
    }
  }
  return okCount;
}
