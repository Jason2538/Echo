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
