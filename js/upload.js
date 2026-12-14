/**
 * Google Drive API v3 Resumable Upload 대용량 파일 업로드 모듈
 * - 8MB(256KB 배수) 청크 직접 PUT + 308 이어 올리기
 * - 브라우저 CORS 차단 시 uploadChunkRelay(GAS 중계)로 자동 폴백
 * - 업로드 세션 URL을 IndexedDB에 저장해 중단 후 같은 파일 선택 시 이어 올리기 지원
 */
import { CONFIG } from '../config.js';
import { callApi } from './api.js';
import { kvGet, kvSet, kvDel } from './store.js';

/** 이미지 리사이징 (고화질 2048px / 프로필 512px) */
export async function resizeImageFile(file, maxDim = CONFIG.UPLOAD.HIGH_QUALITY_MAX_DIM) {
  return new Promise((resolve, reject) => {
    const img = new Image();
    const url = URL.createObjectURL(file);
    img.onload = () => {
      URL.revokeObjectURL(url);
      let { width, height } = img;
      if (width <= maxDim && height <= maxDim) {
        resolve(file);
        return;
      }
      const ratio = Math.min(maxDim / width, maxDim / height);
      width = Math.round(width * ratio);
      height = Math.round(height * ratio);
      const canvas = document.createElement('canvas');
      canvas.width = width;
      canvas.height = height;
      canvas.getContext('2d').drawImage(img, 0, 0, width, height);
      canvas.toBlob(
        (blob) => {
          if (!blob) return reject(new Error('이미지 변환 실패'));
          resolve(new File([blob], file.name.replace(/\.[^.]+$/, '.jpg'), { type: 'image/jpeg' }));
        },
        'image/jpeg',
        0.88
      );
    };
    img.onerror = () => {
      URL.revokeObjectURL(url);
      reject(new Error('이미지를 읽을 수 없습니다'));
    };
    img.src = url;
  });
}

function fileFingerprint(roomId, file) {
  return `up_${roomId}_${file.name}_${file.size}_${file.lastModified}`;
}

function blobToBase64(blob) {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => {
      const s = String(reader.result || '');
      resolve(s.slice(s.indexOf(',') + 1));
    };
    reader.onerror = reject;
    reader.readAsDataURL(blob);
  });
}

/**
 * 파일 업로드 전체 파이프라인
 * @returns {{ ok, message?, fileId?, mode: 'direct'|'relay', error? }}
 */
export async function uploadFileToRoom({
  roomId,
  file,
  target = 'file',
  caption = '',
  replyToSeq = null,
  onProgress,
  signal,
}) {
  const fp = fileFingerprint(roomId, file);
  let saved = await kvGet(fp, null);
  let uploadUrl = saved?.uploadUrl || null;
  let offset = 0;

  // 1. 기존 세션이 있으면 현재 업로드 위치 조회
  if (uploadUrl) {
    try {
      const probe = await fetch(uploadUrl, {
        method: 'PUT',
        headers: { 'Content-Range': `bytes */${file.size}` },
        signal,
      });
      if (probe.status === 308) {
        const range = probe.headers.get('Range');
        if (range) {
          const m = range.match(/bytes=0-(\d+)/);
          if (m) offset = Number(m[1]) + 1;
        }
      } else if (probe.status === 200 || probe.status === 201) {
        const body = await probe.json();
        await kvDel(fp);
        return finalizeUploadedFile({ roomId, fileId: body.id, file, target, caption, replyToSeq, mode: 'direct' });
      } else {
        uploadUrl = null;
      }
    } catch {
      // 이어 올리기 조회 실패 시 새로 세션 생성
      uploadUrl = null;
    }
  }

  // 2. 새 업로드 세션 생성
  if (!uploadUrl) {
    const init = await callApi('createUpload', {
      roomId,
      fileName: file.name,
      size: file.size,
      mimeType: file.type || 'application/octet-stream',
      target,
      origin: window.location.origin,
    });
    if (!init.ok) return { ok: false, error: init.error?.message || '업로드 시작 실패' };
    uploadUrl = init.data.uploadUrl;
    await kvSet(fp, { uploadUrl, createdAt: Date.now() });
  }

  // 3. 브라우저 직접 8MB 청크 PUT 시도 -> CORS/네트워크 차단 시 릴레이 폴백
  let mode = 'direct';
  let fileId = null;
  const startedAt = Date.now();

  while (offset < file.size) {
    if (signal?.aborted) return { ok: false, error: '업로드가 취소되었습니다.' };
    const chunkSize = mode === 'direct' ? CONFIG.UPLOAD.CHUNK_SIZE : CONFIG.UPLOAD.RELAY_CHUNK_SIZE;
    const end = Math.min(offset + chunkSize, file.size);
    const slice = file.slice(offset, end);
    const contentRange = `bytes ${offset}-${end - 1}/${file.size}`;

    if (mode === 'direct') {
      try {
        const res = await fetch(uploadUrl, {
          method: 'PUT',
          headers: {
            'Content-Type': file.type || 'application/octet-stream',
            'Content-Range': contentRange,
          },
          body: slice,
          signal,
        });
        if (res.status === 308) {
          const range = res.headers.get('Range');
          if (range) {
            const m = range.match(/bytes=0-(\d+)/);
            offset = m ? Number(m[1]) + 1 : end;
          } else {
            offset = end;
          }
        } else if (res.status === 200 || res.status === 201) {
          const json = await res.json();
          fileId = json.id;
          offset = file.size;
        } else {
          throw new Error(`HTTP_${res.status}`);
        }
      } catch (err) {
        if (signal?.aborted) return { ok: false, error: '업로드가 취소되었습니다.' };
        // 첫 조각에서 CORS 등으로 막히면 Apps Script 릴레이 경로로 자동 전환
        mode = 'relay';
        continue;
      }
    } else {
      const base64Data = await blobToBase64(slice);
      const relay = await callApi(
        'uploadChunkRelay',
        {
          uploadUrl,
          contentRange,
          base64Data,
          mimeType: file.type || 'application/octet-stream',
        },
        { retries: 2 }
      );
      if (!relay.ok) return { ok: false, error: relay.error?.message || '릴레이 업로드 실패' };
      if (relay.data.fileId) {
        fileId = relay.data.fileId;
        offset = file.size;
      } else {
        offset = end;
      }
    }

    if (onProgress) {
      const elapsedSec = Math.max(0.2, (Date.now() - startedAt) / 1000);
      const speed = offset / elapsedSec;
      const pct = Math.min(99, Math.round((offset / file.size) * 100));
      onProgress({ pct, loaded: offset, total: file.size, speed, mode });
    }
  }

  await kvDel(fp);
  if (!fileId) return { ok: false, error: '파일 ID를 받지 못했습니다.' };
  return finalizeUploadedFile({ roomId, fileId, file, target, caption, replyToSeq, mode });
}

async function finalizeUploadedFile({ roomId, fileId, file, target, caption, replyToSeq, mode }) {
  const fin = await callApi('finalizeUpload', {
    roomId,
    fileId,
    target,
    caption,
    mimeType: file.type || 'application/octet-stream',
    clientMsgId: crypto.randomUUID ? crypto.randomUUID() : `cid_${Date.now()}`,
    replyToSeq,
  });
  if (!fin.ok) return { ok: false, error: fin.error?.message || '업로드 마무리 실패' };
  return { ok: true, mode, fileId, message: fin.data.message };
}
