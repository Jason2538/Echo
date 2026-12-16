/**
 * Echo 카카오톡 스타일 고속 첨부·공유 시트 (share-sheet.js)
 * - 상단 최근 사진 가로 스트립(카메라 타일 + 다중 선택 체크박스 + 우상단 전송 버튼)
 * - 깔끔한 컬러 아이콘 그룹 메뉴: 사진/동영상, 이미지 편집, 파일, 지도 위치 공유, 주위 친구 찾기(UWB 레이더), HTML 임시 실행
 */
import { el, icon, openSheet, showToast } from './ui/dom.js';
import { getRecentMedia, rememberRecentMedia } from './upload.js';
import {
  openImageEditorModal,
  openHtmlPlaygroundModal,
  openTextFileComposerModal,
} from './file-tools.js';
import {
  openShareLocationModal,
  openNearbyFinderModal,
} from './location-finder.js';

export function openRichShareSheet({
  roomId,
  me,
  onSendFiles,
  onSendLocationText,
}) {
  let close = () => {};
  const selectedIds = new Set();
  let mediaItems = getRecentMedia();

  const photoInput = el('input', {
    type: 'file',
    accept: 'image/*,video/*',
    multiple: true,
    style: { display: 'none' },
  });
  const cameraInput = el('input', {
    type: 'file',
    accept: 'image/*',
    capture: 'environment',
    style: { display: 'none' },
  });
  const editImageInput = el('input', {
    type: 'file',
    accept: 'image/*',
    style: { display: 'none' },
  });
  const anyFileInput = el('input', {
    type: 'file',
    multiple: true,
    style: { display: 'none' },
  });

  const sendBtn = el('button', {
    type: 'button',
    className: 'kakao-send-pill',
    text: '전송',
    onClick: () => {
      const picked = mediaItems.filter((item) => selectedIds.has(item.id)).map((item) => item.file);
      if (!picked.length) return;
      close();
      onSendFiles(picked);
    },
  });

  const stripEl = el('div', { className: 'kakao-photo-strip' });

  const updateSendBtn = () => {
    const cnt = selectedIds.size;
    sendBtn.textContent = cnt > 0 ? `전송 ${cnt}` : '전송';
    sendBtn.className = `kakao-send-pill ${cnt > 0 ? 'ready' : ''}`;
  };

  const renderStrip = () => {
    stripEl.innerHTML = '';

    // 첫 번째 타일: 카메라 촬영
    stripEl.appendChild(
      el(
        'button',
        {
          type: 'button',
          className: 'kakao-camera-tile',
          onClick: () => cameraInput.click(),
        },
        icon('camera', 'icon icon-lg'),
        el('span', { text: '카메라' })
      )
    );

    // 두 번째 타일: 갤러리 빠른 선택 (최근 사진이 없을 때 바로 유도)
    if (mediaItems.length === 0) {
      stripEl.appendChild(
        el(
          'button',
          {
            type: 'button',
            className: 'kakao-camera-tile',
            style: { width: '132px' },
            onClick: () => photoInput.click(),
          },
          icon('photo', 'icon'),
          el('span', { text: '사진 불러오기' })
        )
      );
    }

    mediaItems.forEach((item) => {
      const isSel = selectedIds.has(item.id);
      const tile = el(
        'div',
        {
          className: `kakao-photo-tile ${isSel ? 'selected' : ''}`,
          onClick: () => {
            if (selectedIds.has(item.id)) selectedIds.delete(item.id);
            else selectedIds.add(item.id);
            updateSendBtn();
            renderStrip();
          },
        },
        el('img', { src: item.previewUrl, alt: item.name }),
        el('span', {
          className: 'kakao-photo-check',
          text: isSel ? '✓' : '',
        })
      );
      stripEl.appendChild(tile);
    });
  };

  photoInput.onchange = () => {
    const files = Array.from(photoInput.files || []);
    photoInput.value = '';
    if (!files.length) return;
    const imgFiles = files.filter((f) => f.type?.startsWith('image/'));
    if (imgFiles.length === files.length && files.length <= 6) {
      // 스트립에 추가하거나 바로 빠르게 전송
      files.forEach((f) => rememberRecentMedia(f, URL.createObjectURL(f)));
      close();
      onSendFiles(files);
    } else {
      close();
      onSendFiles(files);
    }
  };

  cameraInput.onchange = () => {
    const file = cameraInput.files?.[0];
    cameraInput.value = '';
    if (!file) return;
    rememberRecentMedia(file, URL.createObjectURL(file));
    close();
    onSendFiles([file]);
  };

  editImageInput.onchange = () => {
    const file = editImageInput.files?.[0];
    editImageInput.value = '';
    if (!file) return;
    close();
    openImageEditorModal({
      fileOrSrc: file,
      fileName: file.name,
      confirmLabel: '편집한 이미지 보내기',
      onConfirm: (editedFile) => onSendFiles([editedFile]),
    });
  };

  anyFileInput.onchange = () => {
    const files = Array.from(anyFileInput.files || []);
    anyFileInput.value = '';
    if (!files.length) return;
    close();
    onSendFiles(files);
  };

  const makeRow = ({ ico, color, label, sub = '', onClick }) =>
    el(
      'button',
      {
        type: 'button',
        className: 'kakao-action-row',
        onClick,
      },
      el(
        'span',
        { className: 'kakao-action-ico', style: { background: color } },
        icon(ico, 'icon icon-sm')
      ),
      el(
        'div',
        { style: { flex: '1', minWidth: '0' } },
        el('div', { className: 'kakao-action-label', text: label }),
        sub ? el('div', { className: 'kakao-action-sub', text: sub }) : null
      )
    );

  renderStrip();
  updateSendBtn();

  const root = el(
    'div',
    { className: 'kakao-share-root' },
    photoInput,
    cameraInput,
    editImageInput,
    anyFileInput,
    el(
      'div',
      { className: 'kakao-strip-head' },
      el('span', { className: 'kakao-strip-title', text: '최근 사진' }),
      sendBtn
    ),
    stripEl,
    el(
      'div',
      { className: 'kakao-action-group' },
      makeRow({
        ico: 'photo',
        color: '#10B981',
        label: '사진 · 동영상',
        sub: '초고속 압축으로 빠르게 공유',
        onClick: () => photoInput.click(),
      }),
      makeRow({
        ico: 'edit',
        color: '#6366F1',
        label: '이미지 편집 후 보내기',
        sub: '회전 · 밝기 · 펜 그리기 · 문구 추가',
        onClick: () => editImageInput.click(),
      }),
      makeRow({
        ico: 'file',
        color: '#64748B',
        label: '파일',
        sub: '문서 · PDF · HTML · 코드 등 미리보기 지원',
        onClick: () => anyFileInput.click(),
      })
    ),
    el(
      'div',
      { className: 'kakao-action-group' },
      makeRow({
        ico: 'map-pin',
        color: '#2563EB',
        label: '지도 · 내 위치 공유',
        sub: 'Google 지도로 현재 위치 핀 공유',
        onClick: () => {
          close();
          openShareLocationModal({
            onSendLocation: (encoded) => {
              if (onSendLocationText) onSendLocationText(encoded);
            },
          });
        },
      }),
      makeRow({
        ico: 'radar',
        color: '#0EA5E9',
        label: '친구위치 · 주위 찾기',
        sub: 'UWB 스타일 정밀 거리 · 나침반 방향 레이더',
        onClick: () => {
          close();
          openNearbyFinderModal({
            roomId,
            me,
            onSendMyLocation: (encoded) => {
              if (onSendLocationText) onSendLocationText(encoded);
            },
          });
        },
      })
    ),
    el(
      'div',
      { className: 'kakao-action-group' },
      makeRow({
        ico: 'code',
        color: '#F97316',
        label: 'HTML 임시 실행 · 공유',
        sub: '안전한 샌드박스에서 바로 실행하고 파일로 전송',
        onClick: () => {
          close();
          openHtmlPlaygroundModal({
            onShareFile: (htmlFile) => onSendFiles([htmlFile]),
          });
        },
      }),
      makeRow({
        ico: 'compose',
        color: '#8B5CF6',
        label: '텍스트 · 코드 파일 작성',
        sub: '메모나 코드를 바로 편집해 파일로 공유',
        onClick: () => {
          close();
          openTextFileComposerModal({
            onShareFile: (txtFile) => onSendFiles([txtFile]),
          });
        },
      })
    )
  );

  close = openSheet({ content: root, wide: false });
}
