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
