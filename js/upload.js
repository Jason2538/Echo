/**
 * Echo 초고속 파일/이미지/프로필 업로드 엔진
 * - Cloud SQL 모드: /api/upload 단일 왕복 초고속 업로드 + 0ms 낙관적 로컬 미리보기
 * - 정적(GAS) 모드: WebP/JPEG 고속 압축 + Google Drive 이어 올리기(Resumable Upload)
 * - 최근 공유한 사진 히스토리(메모리) 제공 -> 카카오톡 스타일 첨부 시트 연동
 */
import { callApi, detectBackendMode, getBackendModeSync } from './api.js';
import { getFreshIdToken } from './firebase-client.js';
import { kvSet, kvDel } from './store.js';

const CHUNK_SIZE = 2 * 1024 * 1024; // 2MB 청크 (기존 1MB 대비 GAS 업로드 2배 고속화)
const recentMediaItems = [];
const localBlobByFileKey = new Map();

export function rememberRecentMedia(file, previewUrl) {
  if (!file || !previewUrl) return;
  const id = `rm_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`;
  recentMediaItems.unshift({
    id,
    file,
    previewUrl,
    name: file.name || 'photo.jpg',
    type: file.type || 'image/jpeg',
    addedAt: Date.now(),
  });
  if (recentMediaItems.length > 16) {
    recentMediaItems.pop();
  }
}

export function getRecentMedia() {
  return [...recentMediaItems];
}

export function registerLocalBlobUrl(key, url) {
  if (!key || !url) return;
  localBlobByFileKey.set(String(key), url);
  if (localBlobByFileKey.size > 120) {
    const firstKey = localBlobByFileKey.keys().next().value;
    localBlobByFileKey.delete(firstKey);
  }
}

export function getLocalBlobUrl(key) {
  return key ? localBlobByFileKey.get(String(key)) || '' : '';
}

/** 파일/메시지 객체에서 안전하고 빠른 접근 URL 해석 */
export function resolveFileUrl(msgOrId, { rawText = false } = {}) {
  if (!msgOrId) return '';
  if (typeof msgOrId === 'object') {
    if (msgOrId._localUrl) return msgOrId._localUrl;
    const cached = getLocalBlobUrl(msgOrId.fileId || msgOrId.clientMsgId);
    if (cached && !msgOrId.fileUrl && !msgOrId.fileId) return cached;
    const direct = String(msgOrId.fileUrl || '').trim();
    if (direct) {
      if (rawText && direct.startsWith('/api/files/')) {
        return `${direct}${direct.includes('?') ? '&' : '?'}raw=1`;
      }
      return direct;
    }
    return resolveFileUrl(msgOrId.fileId, { rawText });
  }
  const s = String(msgOrId || '').trim();
  if (!s) return '';
  if (s.startsWith('/api/files/')) {
    return rawText ? `${s}${s.includes('?') ? '&' : '?'}raw=1` : s;
  }
  if (s.startsWith('data:') || s.startsWith('blob:') || s.startsWith('https://') || s.startsWith('http://')) {
    return s;
  }
  // Google Drive 파일 ID 폴백
  return `https://drive.google.com/uc?export=download&id=${encodeURIComponent(s)}`;
}

/** 이미지 썸네일/미리보기 URL 해석 */
export function resolveImagePreviewUrl(msg) {
  if (!msg) return '';
  if (msg._localUrl) return msg._localUrl;
  const direct = String(msg.fileUrl || '').trim();
  if (direct) return direct;
  const fid = String(msg.fileId || '').trim();
  if (!fid) return '';
  if (fid.startsWith('/api/files/') || fid.startsWith('data:') || fid.startsWith('blob:') || fid.startsWith('http')) {
    return fid;
  }
  return `https://drive.google.com/thumbnail?id=${encodeURIComponent(fid)}&sz=w1000`;
}

/** 이미지 리사이즈/압축 (WebP 우선 + JPEG 폴백으로 전송 속도 대폭 향상) */
export async function compressImageIfNeeded(file, maxDim = 1600, quality = 0.82) {
  if (!file.type?.startsWith('image/') || file.type === 'image/gif' || file.type === 'image/svg+xml') {
    return file;
  }
  if (file.size <= 160 * 1024) return file;
  try {
    const bmp = await createImageBitmap(file);
    const scale = Math.min(1, maxDim / Math.max(bmp.width, bmp.height));
    const w = Math.max(1, Math.round(bmp.width * scale));
    const h = Math.max(1, Math.round(bmp.height * scale));
    const canvas = document.createElement('canvas');
    canvas.width = w;
    canvas.height = h;
    const ctx = canvas.getContext('2d');
    ctx.drawImage(bmp, 0, 0, w, h);
    bmp.close?.();

    const tryFormat = (mime, q) =>
      new Promise((resolve) => canvas.toBlob((b) => resolve(b), mime, q));

    let blob = await tryFormat('image/webp', quality);
    let outMime = 'image/webp';
    let outExt = '.webp';
    if (!blob || blob.type !== 'image/webp') {
      blob = await tryFormat('image/jpeg', quality);
      outMime = 'image/jpeg';
      outExt = '.jpg';
    }
    if (!blob || blob.size >= file.size * 0.96) return file;
    const nextName = (file.name || 'image').replace(/\.[^.]+$/, outExt);
    return new File([blob], nextName, { type: outMime });
  } catch {
    return file;
  }
}

/** 프로필 사진용 정사각형 256x256 초경량 압축 Data URL 생성 */
export async function compressAvatarImage(fileOrCanvas, size = 256) {
  const canvas = document.createElement('canvas');
  canvas.width = size;
  canvas.height = size;
  const ctx = canvas.getContext('2d');

  if (fileOrCanvas instanceof HTMLCanvasElement) {
    const sw = fileOrCanvas.width;
    const sh = fileOrCanvas.height;
    const side = Math.min(sw, sh);
    const sx = Math.round((sw - side) / 2);
    const sy = Math.round((sh - side) / 2);
    ctx.drawImage(fileOrCanvas, sx, sy, side, side, 0, 0, size, size);
  } else {
    const bmp = await createImageBitmap(fileOrCanvas);
    const side = Math.min(bmp.width, bmp.height);
    const sx = Math.round((bmp.width - side) / 2);
    const sy = Math.round((bmp.height - side) / 2);
    ctx.drawImage(bmp, sx, sy, side, side, 0, 0, size, size);
    bmp.close?.();
  }

  let dataUrl = '';
  try {
    dataUrl = canvas.toDataURL('image/webp', 0.82);
    if (!dataUrl.startsWith('data:image/webp')) {
      dataUrl = canvas.toDataURL('image/jpeg', 0.84);
    }
  } catch {
    dataUrl = canvas.toDataURL('image/jpeg', 0.84);
  }
  return dataUrl;
}

export { compressImageIfNeeded as resizeImageFile };

const RING_RADIUS = 60;
const RING_CIRCUMFERENCE = 2 * Math.PI * RING_RADIUS;

/**
 * 원형 이미지/파일 미리보기 + 원 테두리 퍼센트 진행 링 DOM 생성
 */
export function createCircularUploadPreview(msg, filetypeIconFn = null) {
  const pct = Math.max(0, Math.min(100, Math.round(Number(msg._uploadPct || 0))));
  const offset = RING_CIRCUMFERENCE * (1 - pct / 100);
  const svgNS = 'http://www.w3.org/2000/svg';

  const svg = document.createElementNS(svgNS, 'svg');
  svg.setAttribute('class', 'upload-ring-svg');
  svg.setAttribute('viewBox', '0 0 128 128');
  svg.setAttribute('aria-hidden', 'true');

  const track = document.createElementNS(svgNS, 'circle');
  track.setAttribute('class', 'upload-ring-track');
  track.setAttribute('cx', '64');
  track.setAttribute('cy', '64');
  track.setAttribute('r', String(RING_RADIUS));

  const fill = document.createElementNS(svgNS, 'circle');
  fill.setAttribute('class', 'upload-ring-fill');
  fill.setAttribute('cx', '64');
  fill.setAttribute('cy', '64');
  fill.setAttribute('r', String(RING_RADIUS));
  fill.setAttribute('stroke-dasharray', RING_CIRCUMFERENCE.toFixed(2));
  fill.setAttribute('stroke-dashoffset', offset.toFixed(2));

  svg.appendChild(track);
  svg.appendChild(fill);

  const box = document.createElement('div');
  box.className = 'upload-ring-box';
  if (msg.clientMsgId) box.dataset.uploadRing = String(msg.clientMsgId);

  const wrap = document.createElement('div');
  wrap.className = 'upload-ring-wrap';

  const inner = document.createElement('div');
  inner.className = 'upload-ring-inner';

  const previewSrc = msg._localUrl || resolveImagePreviewUrl(msg);
  if ((msg.type === 'image' || msg.mimeType?.startsWith('image/')) && previewSrc) {
    const img = document.createElement('img');
    img.className = 'upload-ring-thumb';
    img.src = previewSrc;
    img.alt = msg.fileName || '업로드 중';
    inner.appendChild(img);
  } else {
    const disc = document.createElement('div');
    disc.className = 'upload-ring-file-disc';
    if (typeof filetypeIconFn === 'function') {
      const icoImg = document.createElement('img');
      icoImg.src = filetypeIconFn(msg.fileName || '', msg.mimeType || '');
      icoImg.alt = '파일';
      disc.appendChild(icoImg);
    }
    inner.appendChild(disc);
  }

  const scrim = document.createElement('div');
  scrim.className = 'upload-ring-scrim';
  const pctEl = document.createElement('span');
  pctEl.className = 'upload-ring-pct';
  pctEl.textContent = `${pct}%`;
  const subEl = document.createElement('span');
  subEl.className = 'upload-ring-sub';
  subEl.textContent = pct >= 99 ? '마무리 중' : '전송 중';
  scrim.appendChild(pctEl);
  scrim.appendChild(subEl);
  inner.appendChild(scrim);

  wrap.appendChild(inner);
  wrap.appendChild(svg);
  box.appendChild(wrap);

  if (msg.fileName) {
    const cap = document.createElement('div');
    cap.className = 'upload-ring-caption';
    cap.textContent = msg.fileName;
    box.appendChild(cap);
  }
  return box;
}

/** DOM 재생성 없이 원형 테두리 퍼센트 링만 60fps 인플레이스 업데이트 */
export function updateCircularUploadProgress(clientMsgId, fraction) {
  if (!clientMsgId || typeof document === 'undefined') return;
  const pct = Math.max(0, Math.min(100, Math.round(Number(fraction || 0) * 100)));
  const nodes = document.querySelectorAll(`[data-upload-ring="${CSS.escape(String(clientMsgId))}"]`);
  nodes.forEach((box) => {
    const fill = box.querySelector('.upload-ring-fill');
    const pctEl = box.querySelector('.upload-ring-pct');
    const subEl = box.querySelector('.upload-ring-sub');
    if (fill) {
      const offset = RING_CIRCUMFERENCE * (1 - pct / 100);
      fill.setAttribute('stroke-dashoffset', offset.toFixed(2));
    }
    if (pctEl) pctEl.textContent = `${pct}%`;
    if (subEl) subEl.textContent = pct >= 99 ? '마무리 중' : '전송 중';
  });
}

function fileToBase64(file) {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(String(reader.result || ''));
    reader.onerror = () => reject(new Error('파일을 읽지 못했습니다.'));
    reader.readAsDataURL(file);
  });
}

/** XHR 기반 실시간 바이트 진행률 업로드 */
function xhrJsonUpload(url, payload, idToken, { onUploadRatio, signal } = {}) {
  return new Promise((resolve, reject) => {
    const xhr = new XMLHttpRequest();
    xhr.open('POST', url, true);
    xhr.setRequestHeader('Content-Type', 'application/json');
    xhr.setRequestHeader('Authorization', `Bearer ${idToken}`);
    xhr.responseType = 'text';

    if (signal) {
      if (signal.aborted) {
        xhr.abort();
        reject(new Error('업로드가 취소되었습니다.'));
        return;
      }
      signal.addEventListener(
        'abort',
        () => {
          xhr.abort();
          reject(new Error('업로드가 취소되었습니다.'));
        },
        { once: true }
      );
    }

    xhr.upload.onprogress = (ev) => {
      if (ev.lengthComputable && ev.total > 0 && typeof onUploadRatio === 'function') {
        onUploadRatio(Math.min(1, ev.loaded / ev.total));
      }
    };

    xhr.onload = () => {
      try {
        const json = JSON.parse(xhr.responseText || '{}');
        resolve({ ok: xhr.status >= 200 && xhr.status < 300, status: xhr.status, json });
      } catch {
        reject(new Error(`서버 응답 오류 (HTTP ${xhr.status})`));
      }
    };
    xhr.onerror = () => reject(new Error('네트워크 오류로 업로드에 실패했습니다.'));
    xhr.ontimeout = () => reject(new Error('업로드 시간이 초과되었습니다.'));
    xhr.timeout = 120000;
    xhr.send(JSON.stringify(payload));
  });
}

/**
 * 초고속 파일 업로드 (Cloud SQL: /api/upload 단일 왕복 XHR 진행률 / GAS: Drive 이어 올리기)
 */
export async function uploadFileToRoom({
  roomId,
  file,
  caption = '',
  replyToSeq = null,
  onProgress = () => {},
  onOptimistic = null,
  signal = null,
  imageMaxDim = 1600,
}) {
  const clientMsgId = crypto.randomUUID ? crypto.randomUUID() : `cid_${Date.now()}_${Math.random()}`;
  const isImg = file.type?.startsWith('image/');
  const rawPreviewUrl = isImg ? URL.createObjectURL(file) : '';
  if (isImg && rawPreviewUrl) {
    rememberRecentMedia(file, rawPreviewUrl);
    registerLocalBlobUrl(clientMsgId, rawPreviewUrl);
  }

  let optimisticRef = null;
  const emitProgress = (ratio) => {
    const clamped = Math.max(0, Math.min(1, Number(ratio || 0)));
    if (optimisticRef) optimisticRef._uploadPct = Math.round(clamped * 100);
    updateCircularUploadProgress(clientMsgId, clamped);
    try {
      onProgress(clamped);
    } catch {}
  };

  // 0ms 낙관적 원형 미리보기 버블 즉시 표시
  if (typeof onOptimistic === 'function') {
    const msgType = file.type?.startsWith('image/')
      ? 'image'
      : file.type?.startsWith('video/')
        ? 'video'
        : file.type?.startsWith('audio/')
          ? 'audio'
          : 'file';
    optimisticRef = {
      seq: 0,
      clientMsgId,
      type: msgType,
      text: caption,
      fileName: file.name || 'file',
      fileSize: file.size || 0,
      mimeType: file.type || 'application/octet-stream',
      _localUrl: rawPreviewUrl,
      _pending: true,
      _uploadPct: 6,
      createdAt: Date.now(),
      reactions: [],
    };
    onOptimistic(optimisticRef);
  }

  emitProgress(0.08);
  const prepared = await compressImageIfNeeded(file, imageMaxDim, 0.82);
  emitProgress(0.18);

  const mode = (await detectBackendMode()) || getBackendModeSync();

  if (mode === 'cloudsql') {
    const idToken = await getFreshIdToken(false);
    if (!idToken) {
      return { ok: false, clientMsgId, error: '로그인이 필요합니다.' };
    }
    const dataBase64 = await fileToBase64(prepared);
    emitProgress(0.28);

    try {
      const { ok, json } = await xhrJsonUpload(
        '/api/upload',
        {
          roomId,
          fileName: prepared.name || file.name || 'file',
          mimeType: prepared.type || file.type || 'application/octet-stream',
          caption,
          replyToSeq,
          clientMsgId,
          dataBase64,
        },
        idToken,
        {
          signal,
          onUploadRatio: (r) => emitProgress(0.28 + r * 0.68),
        }
      );
      if (!ok || !json.ok) {
        return { ok: false, clientMsgId, error: json.error?.message || '파일 업로드 실패' };
      }
      const msg = json.data?.message || {
        clientMsgId,
        fileId: json.data?.fileId,
        fileUrl: json.data?.fileUrl,
        fileName: json.data?.fileName,
        fileSize: json.data?.fileSize,
        mimeType: json.data?.mimeType,
      };
      if (rawPreviewUrl && msg.fileId) {
        registerLocalBlobUrl(msg.fileId, rawPreviewUrl);
      }
      emitProgress(1);
      return { ok: true, clientMsgId, message: { ...msg, _localUrl: rawPreviewUrl || undefined } };
    } catch (err) {
      return { ok: false, clientMsgId, error: err?.message || '네트워크 오류로 업로드에 실패했습니다.' };
    }
  }

  // 정적 호스팅(GAS) 모드: Google Drive 고속 청크 업로드
  const createRes = await callApi('createUpload', {
    roomId,
    fileName: prepared.name,
    mimeType: prepared.type || 'application/octet-stream',
    fileSize: prepared.size,
  });
  if (!createRes.ok) {
    return { ok: false, clientMsgId, error: createRes.error?.message || '업로드 세션 생성 실패' };
  }

  const { uploadUrl, uploadKey } = createRes.data;
  const total = prepared.size;
  let offset = 0;
  let driveFileId = null;

  await kvSet(`up_${uploadKey}`, { roomId, fileName: prepared.name, uploadUrl, offset: 0, total });

  while (offset < total) {
    const end = Math.min(offset + CHUNK_SIZE, total);
    const chunk = prepared.slice(offset, end);
    const contentRange = `bytes ${offset}-${end - 1}/${total}`;

    let res;
    try {
      res = await fetch(uploadUrl, {
        method: 'PUT',
        headers: {
          'Content-Type': prepared.type || 'application/octet-stream',
          'Content-Range': contentRange,
        },
        body: chunk,
        signal: signal || undefined,
      });
    } catch {
      return { ok: false, clientMsgId, resumable: true, uploadKey, error: '네트워크 연결이 끊어졌습니다.' };
    }

    if (res.status === 308) {
      const range = res.headers.get('Range');
      offset = range ? Number(range.split('-')[1]) + 1 : end;
      emitProgress(0.2 + (offset / total) * 0.72);
      await kvSet(`up_${uploadKey}`, { roomId, fileName: prepared.name, uploadUrl, offset, total });
    } else if (res.ok) {
      const json = await res.json();
      driveFileId = json.id;
      offset = total;
      emitProgress(0.95);
    } else {
      return { ok: false, clientMsgId, error: `업로드 오류 (HTTP ${res.status})` };
    }
  }

  const finRes = await callApi('finalizeUpload', {
    roomId,
    fileId: driveFileId,
    fileName: prepared.name,
    mimeType: prepared.type || 'application/octet-stream',
    fileSize: prepared.size,
    caption,
    replyToSeq,
    clientMsgId,
  });
  await kvDel(`up_${uploadKey}`);
  if (!finRes.ok) {
    return { ok: false, clientMsgId, error: finRes.error?.message || '파일 메시지 확정 실패' };
  }
  emitProgress(1);
  if (rawPreviewUrl && driveFileId) registerLocalBlobUrl(driveFileId, rawPreviewUrl);
  return { ok: true, clientMsgId, message: { ...finRes.data.message, _localUrl: rawPreviewUrl || undefined } };
}

