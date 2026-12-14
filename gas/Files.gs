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
