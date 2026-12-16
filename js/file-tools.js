/**
 * Echo 파일 미리보기 · 이미지/텍스트 편집기 · 안전한 HTML 샌드박스 실행기
 * - 모든 HTML 임시 실행은 sandbox="allow-scripts" (allow-same-origin 제외)로 완전 격리됩니다.
 * - 순수 브라우저 ES 모듈 (GitHub Pages & Cloud SQL 모두 완벽 호환)
 */
import { el, icon, openSheet, showToast, formatBytes } from './ui/dom.js';
import { resolveFileUrl, resolveImagePreviewUrl } from './upload.js';

const TEXT_EXTS = new Set([
  'txt', 'md', 'json', 'js', 'mjs', 'ts', 'tsx', 'jsx', 'css', 'scss',
  'html', 'htm', 'xml', 'svg', 'csv', 'py', 'java', 'c', 'cpp', 'h',
  'go', 'rs', 'sh', 'yaml', 'yml', 'toml', 'ini', 'sql', 'log',
]);

export function isHtmlFile(fileName = '', mime = '') {
  const ext = (fileName.split('.').pop() || '').toLowerCase();
  return ext === 'html' || ext === 'htm' || String(mime).toLowerCase().includes('text/html');
}

export function isTextCodeFile(fileName = '', mime = '') {
  const ext = (fileName.split('.').pop() || '').toLowerCase();
  const m = String(mime).toLowerCase();
  return (
    TEXT_EXTS.has(ext) ||
    m.startsWith('text/') ||
    m.includes('json') ||
    m.includes('javascript') ||
    m.includes('xml')
  );
}

/**
 * 내장 캔버스 이미지 편집기 (회전 · 반전 · 밝기 · 펜 그리기 · 텍스트 추가)
 */
export function openImageEditorModal({ fileOrSrc, fileName = 'edited-image.webp', confirmLabel = '채팅에 보내기', onConfirm }) {
  let close = () => {};
  const canvas = document.createElement('canvas');
  const ctx = canvas.getContext('2d');

  let baseImg = null;
  let rotation = 0;
  let flipH = false;
  let brightness = 100;
  let drawMode = false;
  let penColor = '#FF3B30';
  let strokes = [];
  let currentStroke = null;
  let textStamps = [];

  const redraw = () => {
    if (!baseImg) return;
    const swapped = rotation % 180 !== 0;
    const rawW = swapped ? baseImg.height : baseImg.width;
    const rawH = swapped ? baseImg.width : baseImg.height;
    const maxDim = 1400;
    const scale = Math.min(1, maxDim / Math.max(rawW, rawH));
    const w = Math.max(1, Math.round(rawW * scale));
    const h = Math.max(1, Math.round(rawH * scale));
    if (canvas.width !== w || canvas.height !== h) {
      canvas.width = w;
      canvas.height = h;
    }

    ctx.save();
    ctx.clearRect(0, 0, w, h);
    ctx.filter = `brightness(${brightness}%)`;
    ctx.translate(w / 2, h / 2);
    ctx.rotate((rotation * Math.PI) / 180);
    if (flipH) ctx.scale(-1, 1);
    const drawW = swapped ? h : w;
    const drawH = swapped ? w : h;
    ctx.drawImage(baseImg, -drawW / 2, -drawH / 2, drawW, drawH);
    ctx.restore();

    // 펜 드로잉
    ctx.save();
    ctx.lineCap = 'round';
    ctx.lineJoin = 'round';
    for (const s of strokes) {
      if (!s.pts.length) continue;
      ctx.strokeStyle = s.color;
      ctx.lineWidth = Math.max(3, w * 0.008);
      ctx.beginPath();
      s.pts.forEach((p, idx) => {
        const px = p.x * w;
        const py = p.y * h;
        if (idx === 0) ctx.moveTo(px, py);
        else ctx.lineTo(px, py);
      });
      ctx.stroke();
    }
    ctx.restore();

    // 텍스트 스탬프
    ctx.save();
    for (const st of textStamps) {
      const fontSize = Math.max(22, Math.round(w * 0.055));
      ctx.font = `700 ${fontSize}px -apple-system, BlinkMacSystemFont, "Pretendard", sans-serif`;
      ctx.textAlign = 'center';
      ctx.textBaseline = 'middle';
      ctx.lineWidth = Math.max(4, fontSize * 0.14);
      ctx.strokeStyle = 'rgba(0,0,0,0.72)';
      ctx.fillStyle = '#FFFFFF';
      ctx.strokeText(st.text, st.x * w, st.y * h);
      ctx.fillText(st.text, st.x * w, st.y * h);
    }
    ctx.restore();
  };

  const getNormPt = (e) => {
    const rect = canvas.getBoundingClientRect();
    return {
      x: Math.max(0, Math.min(1, (e.clientX - rect.left) / rect.width)),
      y: Math.max(0, Math.min(1, (e.clientY - rect.top) / rect.height)),
    };
  };

  canvas.addEventListener('pointerdown', (e) => {
    if (!drawMode) return;
    canvas.setPointerCapture?.(e.pointerId);
    currentStroke = { color: penColor, pts: [getNormPt(e)] };
    strokes.push(currentStroke);
    redraw();
  });
  canvas.addEventListener('pointermove', (e) => {
    if (!drawMode || !currentStroke) return;
    currentStroke.pts.push(getNormPt(e));
    redraw();
  });
  canvas.addEventListener('pointerup', () => {
    currentStroke = null;
  });

  const drawToggleBtn = el('button', {
    type: 'button',
    className: 'btn btn-secondary',
    style: { minHeight: '34px', padding: '0 12px', fontSize: '12.5px' },
    text: '펜 그리기: 꺼짐',
    onClick: () => {
      drawMode = !drawMode;
      drawToggleBtn.textContent = drawMode ? '펜 그리기: 켜짐' : '펜 그리기: 꺼짐';
      drawToggleBtn.className = drawMode ? 'btn btn-primary' : 'btn btn-secondary';
    },
  });

  const colorBtns = ['#FF3B30', '#FFCC00', '#34C759', '#007AFF', '#FFFFFF'].map((hex) => {
    const b = el('button', {
      type: 'button',
      style: {
        width: '24px',
        height: '24px',
        borderRadius: '50%',
        background: hex,
        border: hex === penColor ? '2.5px solid var(--text-strong)' : '1.5px solid var(--separator-strong)',
      },
      'aria-label': `펜 색상 ${hex}`,
      onClick: () => {
        penColor = hex;
        drawMode = true;
        drawToggleBtn.textContent = '펜 그리기: 켜짐';
        drawToggleBtn.className = 'btn btn-primary';
        colorBtns.forEach((btn, idx) => {
          btn.style.border =
            btn === b ? '2.5px solid var(--text-strong)' : '1.5px solid var(--separator-strong)';
        });
      },
    });
    return b;
  });

  const stampInput = el('input', {
    className: 'input-pill',
    placeholder: '이미지 위에 넣을 문구 입력',
    style: { flex: '1', minHeight: '36px', fontSize: '13px' },
  });

  const brightSlider = el('input', {
    type: 'range',
    className: 'echo-range',
    min: '65',
    max: '145',
    value: '100',
    onInput: (e) => {
      brightness = Number(e.target.value || 100);
      redraw();
    },
  });

  const canvasWrap = el('div', { className: 'file-studio-canvas-wrap' }, canvas);
  const statusEl = el('div', {
    style: { fontSize: '12.5px', color: 'var(--text-secondary)', textAlign: 'center' },
    text: '이미지를 불러오는 중…',
  });
  canvasWrap.appendChild(statusEl);

  const loadSource = () => {
    const img = new Image();
    img.crossOrigin = 'anonymous';
    img.onload = () => {
      baseImg = img;
      statusEl.remove();
      redraw();
    };
    img.onerror = () => {
      statusEl.textContent = '이미지를 불러올 수 없습니다. 외부 보안 정책으로 제한된 이미지일 수 있습니다.';
    };
    if (fileOrSrc instanceof File || fileOrSrc instanceof Blob) {
      img.src = URL.createObjectURL(fileOrSrc);
    } else {
      img.src = String(fileOrSrc || '');
    }
  };
  loadSource();

  const wrap = el(
    'div',
    { className: 'file-studio-modal' },
    canvasWrap,
    el(
      'div',
      { className: 'file-studio-toolbar' },
      el('button', {
        type: 'button',
        className: 'btn btn-secondary',
        style: { minHeight: '34px', padding: '0 11px', fontSize: '12.5px' },
        onClick: () => {
          rotation = (rotation + 90) % 360;
          redraw();
        },
      }, icon('rotate', 'icon icon-sm'), '90° 회전'),
      el('button', {
        type: 'button',
        className: 'btn btn-secondary',
        style: { minHeight: '34px', padding: '0 11px', fontSize: '12.5px' },
        text: '좌우 반전',
        onClick: () => {
          flipH = !flipH;
          redraw();
        },
      }),
      drawToggleBtn,
      el('button', {
        type: 'button',
        className: 'btn btn-secondary',
        style: { minHeight: '34px', padding: '0 11px', fontSize: '12.5px' },
        text: '실행 취소',
        onClick: () => {
          if (strokes.length > 0) strokes.pop();
          else if (textStamps.length > 0) textStamps.pop();
          redraw();
        },
      }),
      el('div', { style: { display: 'flex', alignItems: 'center', gap: '6px', marginLeft: 'auto' } }, ...colorBtns)
    ),
    el(
      'div',
      { className: 'font-slider-row' },
      el('span', { style: { fontSize: '12px', color: 'var(--text-secondary)', width: '40px' }, text: '밝기' }),
      brightSlider
    ),
    el(
      'div',
      { style: { display: 'flex', gap: '8px' } },
      stampInput,
      el('button', {
        type: 'button',
        className: 'btn btn-secondary',
        style: { minHeight: '36px', padding: '0 12px', fontSize: '12.5px' },
        text: '글자 넣기',
        onClick: () => {
          const t = stampInput.value.trim();
          if (!t) return;
          textStamps.push({ text: t, x: 0.5, y: 0.82 - textStamps.length * 0.1 });
          stampInput.value = '';
          redraw();
        },
      })
    ),
    el(
      'div',
      { style: { display: 'flex', gap: '8px', marginTop: '4px' } },
      el('button', {
        type: 'button',
        className: 'btn btn-secondary',
        style: { flex: '1' },
        text: '취소',
        onClick: () => close(),
      }),
      el('button', {
        type: 'button',
        className: 'btn btn-primary',
        style: { flex: '2' },
        text: confirmLabel,
        onClick: async () => {
          if (!baseImg) return showToast('이미지가 아직 준비되지 않았습니다.');
          const blob = await new Promise((resolve) =>
            canvas.toBlob((b) => resolve(b), 'image/webp', 0.86)
          ).then((b) => b || new Promise((resolve) => canvas.toBlob((jb) => resolve(jb), 'image/jpeg', 0.88)));
          if (!blob) return showToast('이미지 변환에 실패했습니다.');
          const ext = blob.type === 'image/webp' ? '.webp' : '.jpg';
          const outName = fileName.replace(/\.[^.]+$/, '') + `_edit${ext}`;
          const outFile = new File([blob], outName, { type: blob.type });
          close();
          if (onConfirm) onConfirm(outFile, canvas);
        },
      })
    )
  );

  close = openSheet({ title: '이미지 편집', content: wrap, wide: true });
}

/**
 * 안전한 HTML 임시 실행기 (sandbox="allow-scripts" — 부모 DOM·쿠키·스토리지 완전 격리)
 */
export function openHtmlPlaygroundModal({
  initialHtml = `<!DOCTYPE html>\n<html lang="ko">\n<head>\n  <meta charset="UTF-8" />\n  <style>\n    body { font-family: system-ui, sans-serif; padding: 24px; text-align: center; background: #f8fafc; }\n    .card { max-width: 320px; margin: 20px auto; padding: 24px; border-radius: 16px; background: #fff; box-shadow: 0 8px 24px rgba(15,23,42,.08); }\n    button { margin-top: 12px; padding: 10px 18px; border: 0; border-radius: 10px; background: #4F6BFF; color: #fff; font-weight: 700; cursor: pointer; }\n  </style>\n</head>\n<body>\n  <div class="card">\n    <h2>Echo HTML 임시 실행</h2>\n    <p id="cnt">버튼을 눌러 테스트해 보세요!</p>\n    <button onclick="document.getElementById('cnt').textContent='클릭됨: ' + (++window.n || (window.n=1)) + '회'">실행 테스트</button>\n  </div>\n</body>\n</html>`,
  fileName = 'preview.html',
  initialTab = 'run',
  onShareFile = null,
}) {
  let close = () => {};
  let activeTab = initialTab;

  const nameInput = el('input', {
    className: 'input-pill',
    value: fileName,
    placeholder: '파일 이름 (예: index.html)',
    style: { minHeight: '36px', fontSize: '13px' },
  });

  const editor = el('textarea', {
    className: 'file-code-editor',
    spellcheck: 'false',
  });
  editor.value = initialHtml;

  // 보안 핵심: allow-scripts만 허용 (allow-same-origin 절대 제외 -> 토큰/쿠키/DOM 접근 불가)
  const sandboxFrame = el('iframe', {
    className: 'html-sandbox-frame',
    sandbox: 'allow-scripts',
    referrerpolicy: 'no-referrer',
    title: 'HTML 임시 실행 샌드박스',
  });

  const runPreview = () => {
    sandboxFrame.srcdoc = editor.value;
  };

  const tabContainer = el('div', { className: 'segmented' });
  const stage = el('div', {});

  const renderStage = () => {
    tabContainer.innerHTML = '';
    stage.innerHTML = '';
    const tabs = [
      { id: 'run', label: '임시 실행 (샌드박스)' },
      { id: 'code', label: 'HTML 코드 편집' },
    ];
    tabs.forEach((t) => {
      tabContainer.appendChild(
        el('button', {
          type: 'button',
          className: activeTab === t.id ? 'active' : '',
          text: t.label,
          onClick: () => {
            activeTab = t.id;
            renderStage();
          },
        })
      );
    });
    if (activeTab === 'run') {
      runPreview();
      stage.appendChild(sandboxFrame);
    } else {
      stage.appendChild(editor);
    }
  };

  renderStage();

  const footerBtns = [
    el('button', {
      type: 'button',
      className: 'btn btn-secondary',
      text: '새로 실행',
      onClick: () => {
        activeTab = 'run';
        renderStage();
        showToast('HTML을 샌드박스에서 새로 실행했습니다');
      },
    }),
  ];

  if (onShareFile) {
    footerBtns.push(
      el('button', {
        type: 'button',
        className: 'btn btn-primary',
        style: { flex: '1' },
        text: 'HTML 파일로 채팅 공유',
        onClick: () => {
          let fname = nameInput.value.trim() || 'snippet.html';
          if (!/\.html?$/i.test(fname)) fname += '.html';
          const f = new File([editor.value], fname, { type: 'text/html;charset=utf-8' });
          close();
          onShareFile(f);
        },
      })
    );
  }

  const wrap = el(
    'div',
    { className: 'file-studio-modal' },
    nameInput,
    tabContainer,
    stage,
    el('div', {
      style: { fontSize: '11.5px', color: 'var(--text-secondary)' },
      text: '보안 격리된 샌드박스 환경에서 임시 실행되므로 계정 정보나 앱 데이터에 접근하지 않습니다.',
    }),
    el('div', { style: { display: 'flex', gap: '8px' } }, ...footerBtns)
  );

  close = openSheet({ title: 'HTML 임시 실행 · 편집', content: wrap, wide: true });
}

/**
 * 텍스트 / 코드 파일 직접 작성 및 공유 모달
 */
export function openTextFileComposerModal({ initialName = 'memo.txt', initialText = '', onShareFile }) {
  let close = () => {};
  const nameInput = el('input', {
    className: 'input-pill',
    value: initialName,
    placeholder: '파일 이름 (예: notes.md, script.js)',
  });
  const area = el('textarea', {
    className: 'file-code-editor',
    placeholder: '내용을 입력하거나 붙여넣으세요…',
    spellcheck: 'false',
  });
  area.value = initialText;

  const wrap = el(
    'div',
    { className: 'file-studio-modal' },
    nameInput,
    area,
    el(
      'div',
      { style: { display: 'flex', gap: '8px' } },
      el('button', {
        type: 'button',
        className: 'btn btn-secondary',
        style: { flex: '1' },
        text: '취소',
        onClick: () => close(),
      }),
      el('button', {
        type: 'button',
        className: 'btn btn-primary',
        style: { flex: '2' },
        text: '파일로 공유',
        onClick: () => {
          const fname = nameInput.value.trim() || 'document.txt';
          const mime = isHtmlFile(fname) ? 'text/html;charset=utf-8' : 'text/plain;charset=utf-8';
          const f = new File([area.value], fname, { type: mime });
          close();
          if (onShareFile) onShareFile(f);
        },
      })
    )
  );

  close = openSheet({ title: '텍스트 · 코드 파일 작성', content: wrap, wide: true });
}

/**
 * 통합 파일 미리보기 모달 (이미지 · 동영상 · 오디오 · PDF · 텍스트/코드 편집 · HTML 임시 실행)
 */
export function openFilePreviewModal(msg, { onSendEditedFile = null } = {}) {
  if (!msg) return;
  const fileName = msg.fileName || '첨부 파일';
  const mime = String(msg.mimeType || '').toLowerCase();
  const rawUrl = resolveFileUrl(msg, { rawText: false });
  const textUrl = resolveFileUrl(msg, { rawText: true });

  // 1) 이미지 미리보기 + 바로 편집 후 재공유
  if (msg.type === 'image' || mime.startsWith('image/')) {
    const imgUrl = resolveImagePreviewUrl(msg) || rawUrl;
    let close = () => {};
    const imgEl = el('img', {
      src: imgUrl,
      alt: fileName,
      style: { maxWidth: '100%', maxHeight: '54dvh', borderRadius: '12px', objectFit: 'contain' },
    });
    const wrap = el(
      'div',
      { className: 'file-studio-modal' },
      el('div', { className: 'file-studio-canvas-wrap' }, imgEl),
      el(
        'div',
        { style: { fontSize: '12.5px', color: 'var(--text-secondary)' }, text: `${fileName} · ${formatBytes(msg.fileSize || 0)}` }
      ),
      el(
        'div',
        { style: { display: 'flex', gap: '8px', flexWrap: 'wrap' } },
        onSendEditedFile
          ? el('button', {
              type: 'button',
              className: 'btn btn-primary',
              style: { flex: '1' },
              text: '이미지 편집 후 공유',
              onClick: () => {
                close();
                openImageEditorModal({
                  fileOrSrc: imgUrl,
                  fileName,
                  confirmLabel: '편집본 공유하기',
                  onConfirm: (editedFile) => onSendEditedFile(editedFile),
                });
              },
            })
          : null,
        el(
          'a',
          {
            className: 'btn btn-secondary',
            href: rawUrl,
            download: fileName,
            target: '_blank',
            rel: 'noopener noreferrer',
            style: { flex: '1' },
          },
          icon('download', 'icon icon-sm'),
          '원본 다운로드'
        )
      )
    );
    close = openSheet({ title: fileName, content: wrap, wide: true });
    return;
  }

  // 2) 동영상 미리보기
  if (msg.type === 'video' || mime.startsWith('video/')) {
    const video = el('video', {
      src: rawUrl,
      controls: true,
      playsinline: true,
      style: { width: '100%', maxHeight: '54dvh', borderRadius: '12px', background: '#000' },
    });
    openSheet({
      title: fileName,
      wide: true,
      content: el(
        'div',
        { className: 'file-studio-modal' },
        video,
        el(
          'a',
          {
            className: 'btn btn-secondary btn-block',
            href: rawUrl,
            download: fileName,
            target: '_blank',
            rel: 'noopener noreferrer',
          },
          icon('download', 'icon icon-sm'),
          `다운로드 (${formatBytes(msg.fileSize || 0)})`
        )
      ),
    });
    return;
  }

  // 3) 오디오 미리보기
  if (msg.type === 'audio' || mime.startsWith('audio/')) {
    const audio = el('audio', { src: rawUrl, controls: true, style: { width: '100%' } });
    openSheet({
      title: fileName,
      content: el(
        'div',
        { className: 'file-studio-modal' },
        el('div', { style: { fontSize: '13px', color: 'var(--text-secondary)' }, text: formatBytes(msg.fileSize || 0) }),
        audio,
        el(
          'a',
          {
            className: 'btn btn-secondary btn-block',
            href: rawUrl,
            download: fileName,
            target: '_blank',
            rel: 'noopener noreferrer',
          },
          icon('download', 'icon icon-sm'),
          '오디오 다운로드'
        )
      ),
    });
    return;
  }

  // 4) PDF 미리보기
  if (mime.includes('pdf') || fileName.toLowerCase().endsWith('.pdf')) {
    openSheet({
      title: fileName,
      wide: true,
      content: el(
        'div',
        { className: 'file-studio-modal' },
        el('iframe', {
          src: rawUrl,
          title: fileName,
          style: { width: '100%', height: '56dvh', border: '1px solid var(--separator)', borderRadius: '12px', background: '#fff' },
        }),
        el(
          'a',
          {
            className: 'btn btn-primary btn-block',
            href: rawUrl,
            target: '_blank',
            rel: 'noopener noreferrer',
          },
          '새 창에서 PDF 열기 / 다운로드'
        )
      ),
    });
    return;
  }

  // 5) HTML 파일 -> 샌드박스 임시 실행 + 코드 편집
  if (isHtmlFile(fileName, mime)) {
    const loadingBox = el('div', { style: { padding: '24px 0', textAlign: 'center', color: 'var(--text-secondary)' }, text: 'HTML 파일을 불러오는 중…' });
    const closeLoading = openSheet({ title: fileName, content: loadingBox });
    fetch(textUrl)
      .then((r) => {
        if (!r.ok) throw new Error('READ_ERR');
        return r.text();
      })
      .then((htmlText) => {
        closeLoading();
        openHtmlPlaygroundModal({
          initialHtml: htmlText,
          fileName,
          initialTab: 'run',
          onShareFile: onSendEditedFile,
        });
      })
      .catch(() => {
        closeLoading();
        openSheet({
          title: fileName,
          content: el(
            'div',
            { className: 'file-studio-modal' },
            el('div', { style: { fontSize: '13.5px', color: 'var(--text-secondary)' }, text: '외부 드라이브 정책으로 바로 미리보기가 제한된 HTML 파일입니다. 다운로드 후 열어 보거나 새 HTML 코드를 실행해 보세요.' }),
            el('a', { className: 'btn btn-primary btn-block', href: rawUrl, target: '_blank', rel: 'noopener noreferrer' }, '파일 다운로드')
          ),
        });
      });
    return;
  }

  // 6) 텍스트 / 코드 파일 -> 미리보기 + 인라인 편집 후 재공유
  if (isTextCodeFile(fileName, mime)) {
    const loadingBox = el('div', { style: { padding: '24px 0', textAlign: 'center', color: 'var(--text-secondary)' }, text: '문서 미리보기를 불러오는 중…' });
    const closeLoading = openSheet({ title: fileName, content: loadingBox });
    fetch(textUrl)
      .then((r) => {
        if (!r.ok) throw new Error('READ_ERR');
        return r.text();
      })
      .then((txt) => {
        closeLoading();
        openTextFileComposerModal({
          initialName: fileName,
          initialText: txt.slice(0, 120000),
          onShareFile: onSendEditedFile,
        });
      })
      .catch(() => {
        closeLoading();
        openSheet({
          title: fileName,
          content: el(
            'div',
            { className: 'file-studio-modal' },
            el('div', { style: { fontSize: '13.5px', color: 'var(--text-secondary)' }, text: `${fileName} (${formatBytes(msg.fileSize || 0)})` }),
            el('a', { className: 'btn btn-primary btn-block', href: rawUrl, target: '_blank', rel: 'noopener noreferrer' }, '파일 다운로드')
          ),
        });
      });
    return;
  }

  // 7) 일반 바이너리 파일 다운로드 카드
  openSheet({
    title: fileName,
    content: el(
      'div',
      { className: 'file-studio-modal' },
      el('div', { style: { fontSize: '13.5px', color: 'var(--text-secondary)' }, text: `파일 크기: ${formatBytes(msg.fileSize || 0)} · 형식: ${mime || '일반 파일'}` }),
      el(
        'a',
        {
          className: 'btn btn-primary btn-block',
          href: rawUrl,
          download: fileName,
          target: '_blank',
          rel: 'noopener noreferrer',
        },
        icon('download', 'icon icon-sm'),
        '파일 다운로드'
      )
    ),
  });
}
