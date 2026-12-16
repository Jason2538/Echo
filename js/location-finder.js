/**
 * Echo 실시간 위치 공유 & UWB 스타일 주위 친구 정밀 탐색(레이더 + 나침반 + Google Maps)
 * - Google Maps JavaScript API(Modern Dynamic Loader + AdvancedMarkerElement) 적용
 * - Demo Key Quota 방어 배너 및 필수 attribution ID(gmp_mcp_codeassist_v1_aistudio) 포함
 * - 위치 공유는 사용자의 명시적 동의 및 즉시 해제(Revocable Consent) 원칙을 따릅니다.
 */
import { callApi, getBackendModeSync } from './api.js';
import {
  publishRealtimeLocation,
  subscribeRealtimeLocations,
  isRealtimeConnected,
} from './realtime-fb.js';
import { el, icon, avatarEl, openSheet, showToast, vibrateDevice } from './ui/dom.js';

const LOC_PREFIX = '__ECHO_LOC__';
const GMP_ATTRIBUTION_ID = 'gmp_mcp_codeassist_v1_aistudio';

/* ==================== Google Maps Demo Key Quota Defense (Tier 1) ==================== */
let quotaBannerMounted = false;
function mountQuotaBannerOnce() {
  if (quotaBannerMounted || typeof document === 'undefined') return;
  quotaBannerMounted = true;
  const bar = el(
    'div',
    { className: 'gmp-quota-banner', role: 'alert' },
    'Google Maps Platform quota reached. If you are the app owner, visit ',
    el('a', {
      href: 'https://developers.google.com/maps/ai/ai-studio?utm_campaign=gmp_mcp_codeassist_v1_aistudio#quota_exceeded_errors',
      target: '_blank',
      rel: 'noopener noreferrer',
      text: 'maps developer site',
    }),
    ' for instructions to update your account.'
  );
  document.body.appendChild(bar);
}

if (typeof window !== 'undefined' && !window.__echoGmpQuotaGuardInstalled) {
  window.__echoGmpQuotaGuardInstalled = true;
  window.addEventListener('gmp-quota-exceeded', mountQuotaBannerOnce);
  window.gm_authFailure = () => {
    window.dispatchEvent(new CustomEvent('gmp-quota-exceeded'));
  };
  const origConsoleError = console.error;
  console.error = (...args) => {
    origConsoleError.apply(console, args);
    const joined = args.map((a) => String(a)).join(' ');
    if (joined.includes('OverQuotaMapError') || joined.includes('QuotaExceededError')) {
      window.dispatchEvent(new CustomEvent('gmp-quota-exceeded'));
    }
  };
}

let mapsLoaderPromise = null;

async function fetchRuntimeMapsApiKey() {
  if (getBackendModeSync() !== 'cloudsql') return '';
  try {
    const res = await fetch('/api/maps-config', { cache: 'no-store' });
    if (res.status === 429) {
      window.dispatchEvent(new CustomEvent('gmp-quota-exceeded'));
      return '';
    }
    if (!res.ok) return '';
    const json = await res.json();
    return json?.apiKey ? String(json.apiKey) : '';
  } catch {
    return '';
  }
}

/** 공식 Google Maps JS API 동적 부트스트랩 로더 (API 키 하드코딩 없음) */
async function ensureGoogleMapsLoaded() {
  if (window.google?.maps?.importLibrary) return true;
  if (mapsLoaderPromise) return mapsLoaderPromise;

  mapsLoaderPromise = (async () => {
    const apiKey = await fetchRuntimeMapsApiKey();
    if (!apiKey) return false;

    return new Promise((resolve) => {
      const g = {
        key: apiKey,
        v: 'weekly',
        language: 'ko',
        region: 'KR',
      };
      const c = 'google';
      const l = 'importLibrary';
      const q = '__ib__';
      const m = document;
      const b = window;
      const ns = (b[c] = b[c] || {});
      const d = (ns.maps = ns.maps || {});
      const r = new Set();
      const e = new URLSearchParams();
      let h = null;

      const u = () =>
        h ||
        (h = new Promise((resFn, rejFn) => {
          const a = m.createElement('script');
          e.set('libraries', [...r].join(','));
          for (const k in g) {
            e.set(k.replace(/[A-Z]/g, (t) => `_${t[0].toLowerCase()}`), g[k]);
          }
          e.set('callback', `${c}.maps.${q}`);
          a.src = `https://maps.${c}apis.com/maps/api/js?${e.toString()}`;
          d[q] = resFn;
          a.onerror = () => rejFn(new Error('Google Maps JS API could not load.'));
          m.head.appendChild(a);
        }));

      if (!d[l]) {
        d[l] = (f, ...n) => {
          r.add(f);
          return u().then(() => d[l](f, ...n));
        };
      }

      d.importLibrary('maps')
        .then(() => resolve(true))
        .catch(() => resolve(false));
    });
  })();

  return mapsLoaderPromise;
}

/* ==================== 위치 메시지 인코딩 / 파싱 ==================== */
export function encodeLocationPayload({ lat, lng, label = '공유된 위치', accuracy = 0 }) {
  return `${LOC_PREFIX}${JSON.stringify({
    lat: Number(lat),
    lng: Number(lng),
    label: String(label || '현재 위치').slice(0, 80),
    accuracy: Math.round(Number(accuracy || 0)),
    at: Date.now(),
  })}`;
}

export function parseLocationMessage(text = '') {
  const s = String(text || '');
  if (!s.startsWith(LOC_PREFIX)) return null;
  try {
    const d = JSON.parse(s.slice(LOC_PREFIX.length));
    if (Number.isFinite(Number(d.lat)) && Number.isFinite(Number(d.lng))) {
      return {
        lat: Number(d.lat),
        lng: Number(d.lng),
        label: String(d.label || '공유된 위치'),
        accuracy: Number(d.accuracy || 0),
        at: Number(d.at || Date.now()),
      };
    }
  } catch {}
  return null;
}

/* ==================== 거리 & 방위각 계산 (Haversine) ==================== */
export function calcDistanceMeters(lat1, lng1, lat2, lng2) {
  const R = 6371000;
  const toRad = (deg) => (deg * Math.PI) / 180;
  const dLat = toRad(lat2 - lat1);
  const dLng = toRad(lng2 - lng1);
  const a =
    Math.sin(dLat / 2) ** 2 +
    Math.cos(toRad(lat1)) * Math.cos(toRad(lat2)) * Math.sin(dLng / 2) ** 2;
  return R * 2 * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a));
}

export function calcBearingDegrees(lat1, lng1, lat2, lng2) {
  const toRad = (deg) => (deg * Math.PI) / 180;
  const toDeg = (rad) => (rad * 180) / Math.PI;
  const y = Math.sin(toRad(lng2 - lng1)) * Math.cos(toRad(lat2));
  const x =
    Math.cos(toRad(lat1)) * Math.sin(toRad(lat2)) -
    Math.sin(toRad(lat1)) * Math.cos(toRad(lat2)) * Math.cos(toRad(lng2 - lng1));
  return (toDeg(Math.atan2(y, x)) + 360) % 360;
}

export function formatDistanceLabel(meters) {
  if (!Number.isFinite(meters)) return '--';
  if (meters < 10) return `${meters.toFixed(1)} m`;
  if (meters < 1000) return `${Math.round(meters)} m`;
  return `${(meters / 1000).toFixed(2)} km`;
}

function getCurrentPositionOnce() {
  return new Promise((resolve, reject) => {
    if (!navigator.geolocation) {
      reject(new Error('이 기기는 위치 정보를 지원하지 않습니다.'));
      return;
    }
    navigator.geolocation.getCurrentPosition(
      (pos) =>
        resolve({
          lat: pos.coords.latitude,
          lng: pos.coords.longitude,
          accuracy: pos.coords.accuracy || 0,
        }),
      (err) => {
        if (err.code === 1) reject(new Error('위치 권한이 거부되었습니다. 브라우저 설정에서 허용해 주세요.'));
        else reject(new Error('현재 위치를 가져오지 못했습니다.'));
      },
      { enableHighAccuracy: true, timeout: 10000, maximumAge: 5000 }
    );
  });
}

/* ==================== 실시간 위치 핑 버스 (SSE / Firestore 통합) ==================== */
const peerLocationsByRoom = new Map();
const peerListeners = new Set();

export function handleIncomingLocationPing(evt) {
  if (!evt?.roomId || !evt?.userId) return;
  const rid = String(evt.roomId);
  let roomMap = peerLocationsByRoom.get(rid);
  if (!roomMap) {
    roomMap = new Map();
    peerLocationsByRoom.set(rid, roomMap);
  }
  if (evt.active === false) {
    roomMap.delete(String(evt.userId));
  } else {
    roomMap.set(String(evt.userId), {
      userId: String(evt.userId),
      displayName: String(evt.displayName || '친구'),
      avatarUrl: String(evt.avatarUrl || ''),
      lat: Number(evt.lat),
      lng: Number(evt.lng),
      accuracy: Number(evt.accuracy || 0),
      heading: evt.heading ?? null,
      updatedAt: Number(evt.at || Date.now()),
    });
  }
  for (const fn of peerListeners) {
    try {
      fn(rid, Array.from(roomMap.values()));
    } catch {}
  }
}

/* ==================== 채팅 말풍선용 위치 카드 렌더링 ==================== */
export function renderLocationBubbleCard(loc, onClick) {
  return el(
    'button',
    {
      type: 'button',
      className: 'echo-loc-card',
      onClick: (e) => {
        e.stopPropagation();
        if (onClick) onClick(loc);
      },
    },
    el(
      'div',
      { className: 'echo-loc-card-hero' },
      el('div', { className: 'echo-loc-pin-pulse' }, icon('map-pin', 'icon icon-lg'))
    ),
    el(
      'div',
      { className: 'echo-loc-card-body' },
      el('div', { className: 'echo-loc-title', text: loc.label || '공유된 위치' }),
      el('div', {
        className: 'echo-loc-coords',
        text: `${loc.lat.toFixed(5)}, ${loc.lng.toFixed(5)} · 지도 보기`,
      })
    )
  );
}

/** Google Maps 인스턴스 마운트 헬퍼 (AdvancedMarkerElement + attribution ID) */
async function mountInteractiveMap(container, { center, zoom = 16, markers = [], onPick = null }) {
  const loaded = await ensureGoogleMapsLoaded();
  if (!loaded || !window.google?.maps?.importLibrary) {
    container.innerHTML = '';
    container.appendChild(
      el(
        'div',
        {
          style: {
            width: '100%',
            height: '100%',
            display: 'flex',
            flexDirection: 'column',
            alignItems: 'center',
            justifyContent: 'center',
            gap: '8px',
            padding: '16px',
            textAlign: 'center',
            color: 'var(--text-secondary)',
            fontSize: '13px',
          },
        },
        icon('map-pin', 'icon icon-lg'),
        el('div', { text: `좌표: ${center.lat.toFixed(5)}, ${center.lng.toFixed(5)}` }),
        el('a', {
          className: 'btn btn-secondary',
          style: { minHeight: '34px', fontSize: '12.5px' },
          href: `https://www.google.com/maps/search/?api=1&query=${encodeURIComponent(`${center.lat},${center.lng}`)}`,
          target: '_blank',
          rel: 'noopener noreferrer',
          text: 'Google 지도에서 열기',
        })
      )
    );
    return null;
  }

  try {
    const [{ Map: GoogleMap }, { AdvancedMarkerElement }] = await Promise.all([
      window.google.maps.importLibrary('maps'),
      window.google.maps.importLibrary('marker'),
    ]);

    const map = new GoogleMap(container, {
      center,
      zoom,
      mapId: 'DEMO_MAP_ID',
      disableDefaultUI: false,
      streetViewControl: false,
      mapTypeControl: false,
      internalUsageAttributionIds: [GMP_ATTRIBUTION_ID],
    });

    const markerRefs = [];
    const setMarkers = (list) => {
      markerRefs.forEach((m) => (m.map = null));
      markerRefs.length = 0;
      for (const item of list) {
        const pin = el('div', {
          style: {
            padding: '5px 10px',
            borderRadius: '999px',
            background: item.color || '#007AFF',
            color: '#FFFFFF',
            fontSize: '12px',
            fontWeight: '700',
            boxShadow: '0 4px 14px rgba(0,0,0,0.28)',
            border: '2px solid #FFFFFF',
            whiteSpace: 'nowrap',
          },
          text: item.title || '위치',
        });
        const am = new AdvancedMarkerElement({
          map,
          position: { lat: item.lat, lng: item.lng },
          title: item.title || '위치',
        });
        am.append(pin);
        markerRefs.push(am);
      }
    };

    setMarkers(markers);

    if (onPick) {
      map.addListener('click', (ev) => {
        if (!ev?.latLng) return;
        const pos = { lat: ev.latLng.lat(), lng: ev.latLng.lng() };
        setMarkers([{ ...pos, title: '선택한 위치', color: '#007AFF' }]);
        onPick(pos);
      });
    }

    return { map, setMarkers };
  } catch {
    return null;
  }
}

/* ==================== 1) 위치 공유 모달 ==================== */
export function openShareLocationModal({ onSendLocation }) {
  let close = () => {};
  let picked = { lat: 37.5665, lng: 126.978, accuracy: 0 };

  const statusText = el('div', {
    style: { fontSize: '12.5px', color: 'var(--text-secondary)' },
    text: '현재 GPS 위치를 찾는 중… (지도를 탭해 핀 위치를 조정할 수 있습니다)',
  });
  const labelInput = el('input', {
    className: 'input-pill',
    placeholder: '장소 메모 (예: 카페 앞, 정문)',
    value: '현재 내 위치',
  });
  const mapBox = el('div', { className: 'gmp-map-container' });

  let mapController = null;
  const loadGpsAndMap = async () => {
    try {
      picked = await getCurrentPositionOnce();
      statusText.textContent = `정확도 약 ${Math.round(picked.accuracy || 15)}m · 지도를 탭해 위치 미세 조정`;
    } catch (err) {
      statusText.textContent = err.message;
    }
    mapController = await mountInteractiveMap(mapBox, {
      center: { lat: picked.lat, lng: picked.lng },
      zoom: 16,
      markers: [{ lat: picked.lat, lng: picked.lng, title: '내 위치', color: '#007AFF' }],
      onPick: (pos) => {
        picked = { ...pos, accuracy: 0 };
        statusText.textContent = `선택 위치: ${pos.lat.toFixed(5)}, ${pos.lng.toFixed(5)}`;
      },
    });
  };

  loadGpsAndMap();

  const wrap = el(
    'div',
    { className: 'file-studio-modal' },
    mapBox,
    statusText,
    labelInput,
    el(
      'div',
      { style: { display: 'flex', gap: '8px' } },
      el('button', {
        type: 'button',
        className: 'btn btn-secondary',
        text: '내 위치 다시 찾기',
        onClick: async () => {
          try {
            picked = await getCurrentPositionOnce();
            statusText.textContent = `현재 위치 갱신됨 (정확도 약 ${Math.round(picked.accuracy)}m)`;
            mapController?.map?.panTo({ lat: picked.lat, lng: picked.lng });
            mapController?.setMarkers([{ lat: picked.lat, lng: picked.lng, title: '내 위치', color: '#007AFF' }]);
          } catch (err) {
            showToast(err.message);
          }
        },
      }),
      el('button', {
        type: 'button',
        className: 'btn btn-primary',
        style: { flex: '1' },
        text: '채팅방에 위치 보내기',
        onClick: () => {
          close();
          if (onSendLocation) {
            onSendLocation(
              encodeLocationPayload({
                lat: picked.lat,
                lng: picked.lng,
                label: labelInput.value.trim() || '현재 내 위치',
                accuracy: picked.accuracy,
              })
            );
          }
        },
      })
    )
  );

  close = openSheet({ title: '위치 공유', content: wrap, wide: true });
}

/* ==================== 2) 위치 카드 상세 보기 모달 ==================== */
export function openLocationViewerModal(loc) {
  const mapBox = el('div', { className: 'gmp-map-container' });
  const distEl = el('div', {
    style: { fontSize: '13px', color: 'var(--text-secondary)' },
    text: `좌표: ${loc.lat.toFixed(5)}, ${loc.lng.toFixed(5)}`,
  });

  mountInteractiveMap(mapBox, {
    center: { lat: loc.lat, lng: loc.lng },
    zoom: 16,
    markers: [{ lat: loc.lat, lng: loc.lng, title: loc.label || '공유된 위치', color: '#EF4444' }],
  });

  getCurrentPositionOnce()
    .then((mePos) => {
      const dist = calcDistanceMeters(mePos.lat, mePos.lng, loc.lat, loc.lng);
      distEl.textContent = `내 위치에서 직선거리 약 ${formatDistanceLabel(dist)}`;
    })
    .catch(() => {});

  openSheet({
    title: loc.label || '공유된 위치',
    wide: true,
    content: el(
      'div',
      { className: 'file-studio-modal' },
      mapBox,
      distEl,
      el(
        'a',
        {
          className: 'btn btn-primary btn-block',
          href: `https://www.google.com/maps/dir/?api=1&destination=${encodeURIComponent(`${loc.lat},${loc.lng}`)}`,
          target: '_blank',
          rel: 'noopener noreferrer',
        },
        icon('compass', 'icon icon-sm'),
        'Google 지도에서 길찾기'
      )
    ),
  });
}

/* ==================== 3) UWB 스타일 주위 친구 정밀 찾기 (GPS + 나침반 + 지도) ==================== */
export function openNearbyFinderModal({ roomId, me, onSendMyLocation }) {
  let sharing = false;
  let watchId = null;
  let myPos = null;
  let myHeading = 0; // 기기 나침반 방위각 (0 = 북쪽)
  let compassActive = false;
  let selectedPeerId = null;
  let peers = Array.from(peerLocationsByRoom.get(String(roomId))?.values() || []).filter(
    (p) => String(p.userId) !== String(me?.userId) && Date.now() - p.updatedAt < 120000
  );
  let showMapMode = false;
  let mapController = null;
  let lastHapticAt = 0;

  const radarStage = el('div', { className: 'uwb-radar-stage far' });
  const arrowWrap = el('div', { className: 'uwb-arrow-wrap' }, icon('arrow-up', 'icon icon-lg'));
  const distReadout = el('div', { className: 'uwb-distance-val', text: '탐색 대기' });
  const subReadout = el('div', {
    className: 'uwb-sub-label',
    text: '아래 "실시간 탐색 시작"을 켜면 같은 방 친구와 거리·방향을 정밀하게 찾습니다',
  });

  radarStage.append(
    el(
      'div',
      { className: 'uwb-radar-rings' },
      el('div', { className: 'uwb-ring' }),
      el('div', { className: 'uwb-ring' }),
      el('div', { className: 'uwb-ring' }),
      arrowWrap
    ),
    distReadout,
    subReadout
  );

  const mapContainer = el('div', { className: 'gmp-map-container', style: { display: 'none' } });
  const peerListEl = el('div', { className: 'list-card' });

  const broadcastMyLoc = async (active, pos) => {
    if (!roomId || !me?.userId) return;
    if (getBackendModeSync() === 'cloudsql') {
      callApi(
        'locationPing',
        {
          roomId,
          active,
          lat: pos?.lat || 0,
          lng: pos?.lng || 0,
          accuracy: pos?.accuracy || 0,
          heading: myHeading,
        },
        { retries: 0 }
      ).catch(() => {});
    } else if (isRealtimeConnected()) {
      publishRealtimeLocation(roomId, {
        userId: me.userId,
        displayName: me.displayName,
        avatarUrl: me.avatarUrl || me.avatarFileId || '',
        active,
        lat: pos?.lat || 0,
        lng: pos?.lng || 0,
        accuracy: pos?.accuracy || 0,
        heading: myHeading,
      });
    }
  };

  const updateRadarView = () => {
    const now = Date.now();
    const activePeers = peers.filter(
      (p) => String(p.userId) !== String(me?.userId) && now - Number(p.updatedAt || 0) < 120000
    );

    if (!selectedPeerId && activePeers.length > 0) {
      selectedPeerId = activePeers[0].userId;
    }
    const target = activePeers.find((p) => p.userId === selectedPeerId) || activePeers[0] || null;

    if (!target) {
      radarStage.className = 'uwb-radar-stage far';
      distReadout.textContent = sharing ? '주위 탐색 중…' : '탐색 대기';
      subReadout.textContent = sharing
        ? '친구가 이 채팅방에서 "주위 친구 찾기"를 켜면 실시간 거리와 방향 화살표가 나타납니다'
        : 'GPS + 나침반 정밀 방향 탐색 · 실시간 공유를 시작해 보세요';
      arrowWrap.style.transform = 'rotate(0deg)';
    } else if (!myPos) {
      distReadout.textContent = 'GPS 확인 중';
      subReadout.textContent = `${target.displayName}님 신호 수신됨 · 내 위치 확인 중`;
    } else {
      const dist = calcDistanceMeters(myPos.lat, myPos.lng, target.lat, target.lng);
      const bearing = calcBearingDegrees(myPos.lat, myPos.lng, target.lat, target.lng);
      const relAngle = compassActive ? (bearing - myHeading + 360) % 360 : bearing;

      distReadout.textContent = formatDistanceLabel(dist);
      arrowWrap.style.transform = `rotate(${Math.round(relAngle)}deg)`;
      const isNear = dist < 25;
      radarStage.className = `uwb-radar-stage ${isNear ? '' : 'far'}`;

      const dirLabel = compassActive ? '화살표 방향을 따라 이동하세요' : `방위각 ${Math.round(bearing)}° (나침반 활성화 시 자동 회전)`;
      subReadout.textContent = `${target.displayName}님 · ${isNear ? '매우 가까움!' : dirLabel}`;

      if (dist < 15 && now - lastHapticAt > 2500) {
        lastHapticAt = now;
        vibrateDevice([40, 40, 40]);
      }
    }

    // 친구 목록 갱신
    peerListEl.innerHTML = '';
    if (activePeers.length === 0) {
      peerListEl.appendChild(
        el('div', {
          style: { padding: '14px', fontSize: '13px', color: 'var(--text-secondary)', textAlign: 'center' },
          text: '현재 실시간 위치를 공유 중인 주위 친구가 없습니다.',
        })
      );
    } else {
      activePeers.forEach((p) => {
        const dist = myPos ? calcDistanceMeters(myPos.lat, myPos.lng, p.lat, p.lng) : NaN;
        peerListEl.appendChild(
          el(
            'button',
            {
              type: 'button',
              className: 'list-row pressable',
              style: {
                background: p.userId === target?.userId ? 'var(--bg-selected)' : 'transparent',
              },
              onClick: () => {
                selectedPeerId = p.userId;
                updateRadarView();
              },
            },
            avatarEl({ id: p.userId, name: p.displayName, avatarUrl: p.avatarUrl, size: 'sm', presence: 'online' }),
            el(
              'div',
              { className: 'list-row-main' },
              el('div', { className: 'list-row-title', text: p.displayName }),
              el('div', {
                className: 'list-row-sub',
                text: Number.isFinite(dist) ? `거리 약 ${formatDistanceLabel(dist)} · 탭하여 방향 추적` : '신호 수신됨',
              })
            )
          )
        );
      });
    }

    // 지도 모드 마커 갱신
    if (showMapMode && mapController) {
      const mks = [];
      if (myPos) mks.push({ lat: myPos.lat, lng: myPos.lng, title: '나', color: '#007AFF' });
      activePeers.forEach((p) =>
        mks.push({ lat: p.lat, lng: p.lng, title: p.displayName, color: '#10B981' })
      );
      mapController.setMarkers(mks);
    }
  };

  const onOrientation = (ev) => {
    let heading = null;
    if (typeof ev.webkitCompassHeading === 'number' && !Number.isNaN(ev.webkitCompassHeading)) {
      heading = ev.webkitCompassHeading;
    } else if (typeof ev.alpha === 'number' && !Number.isNaN(ev.alpha)) {
      heading = (360 - ev.alpha) % 360;
    }
    if (heading !== null) {
      myHeading = heading;
      compassActive = true;
      updateRadarView();
    }
  };

  const enableCompass = async () => {
    try {
      if (
        typeof DeviceOrientationEvent !== 'undefined' &&
        typeof DeviceOrientationEvent.requestPermission === 'function'
      ) {
        const perm = await DeviceOrientationEvent.requestPermission();
        if (perm !== 'granted') {
          showToast('나침반 센서 권한이 거부되었습니다.');
          return;
        }
      }
      window.addEventListener('deviceorientation', onOrientation, true);
      compassActive = true;
      showToast('정밀 나침반 방향 추적이 활성화되었습니다!');
    } catch {
      showToast('이 기기에서는 나침반 센서를 사용할 수 없습니다.');
    }
  };

  const shareToggleBtn = el('button', {
    type: 'button',
    className: 'btn btn-primary',
    style: { flex: '1' },
    text: '실시간 탐색 시작',
    onClick: async () => {
      if (sharing) {
        sharing = false;
        if (watchId !== null) navigator.geolocation?.clearWatch(watchId);
        watchId = null;
        broadcastMyLoc(false, null);
        shareToggleBtn.textContent = '실시간 탐색 시작';
        shareToggleBtn.className = 'btn btn-primary';
        updateRadarView();
        showToast('실시간 위치 공유를 중지했습니다');
        return;
      }

      if (!navigator.geolocation) {
        return showToast('이 브라우저는 GPS 위치를 지원하지 않습니다.');
      }

      sharing = true;
      shareToggleBtn.textContent = '탐색 중지';
      shareToggleBtn.className = 'btn btn-danger';
      updateRadarView();

      let lastSentAt = 0;
      watchId = navigator.geolocation.watchPosition(
        (pos) => {
          myPos = {
            lat: pos.coords.latitude,
            lng: pos.coords.longitude,
            accuracy: pos.coords.accuracy || 0,
          };
          const now = Date.now();
          if (now - lastSentAt > 1800) {
            lastSentAt = now;
            broadcastMyLoc(true, myPos);
          }
          updateRadarView();
        },
        () => {
          showToast('GPS 위치 권한을 확인해 주세요.');
        },
        { enableHighAccuracy: true, maximumAge: 1500, timeout: 10000 }
      );
    },
  });

  const viewToggleBtn = el('button', {
    type: 'button',
    className: 'btn btn-secondary',
    text: '지도로 보기',
    onClick: async () => {
      showMapMode = !showMapMode;
      radarStage.style.display = showMapMode ? 'none' : 'flex';
      mapContainer.style.display = showMapMode ? 'block' : 'none';
      viewToggleBtn.textContent = showMapMode ? '레이더로 보기' : '지도로 보기';
      if (showMapMode && !mapController) {
        const fallbackCenter = myPos || peers[0] || { lat: 37.5665, lng: 126.978 };
        mapController = await mountInteractiveMap(mapContainer, {
          center: { lat: fallbackCenter.lat, lng: fallbackCenter.lng },
          zoom: 16,
          markers: myPos ? [{ lat: myPos.lat, lng: myPos.lng, title: '나', color: '#007AFF' }] : [],
        });
        updateRadarView();
      }
    },
  });

  const onPeerEvent = (rid, list) => {
    if (String(rid) !== String(roomId)) return;
    peers = list;
    updateRadarView();
  };
  peerListeners.add(onPeerEvent);

  const unsubFsLoc =
    getBackendModeSync() === 'gas' && isRealtimeConnected()
      ? subscribeRealtimeLocations(roomId, (list) => {
          peers = list;
          updateRadarView();
        })
      : () => {};

  updateRadarView();

  openSheet({
    title: '주위 친구 찾기 (정밀 레이더)',
    wide: true,
    content: el(
      'div',
      { className: 'file-studio-modal' },
      radarStage,
      mapContainer,
      el(
        'div',
        { style: { display: 'flex', gap: '8px', flexWrap: 'wrap' } },
        shareToggleBtn,
        el('button', {
          type: 'button',
          className: 'btn btn-secondary',
          text: '나침반 켜기',
          onClick: enableCompass,
        }),
        viewToggleBtn
      ),
      el('div', { className: 'list-section-title', style: { marginTop: '4px', marginBottom: '0' }, text: '주위 신호 수신 친구' }),
      peerListEl,
      onSendMyLocation
        ? el('button', {
            type: 'button',
            className: 'btn btn-secondary btn-block',
            text: '현재 위치 카드 채팅방에 보내기',
            onClick: async () => {
              try {
                const pos = myPos || (await getCurrentPositionOnce());
                onSendMyLocation(
                  encodeLocationPayload({
                    lat: pos.lat,
                    lng: pos.lng,
                    label: `${me?.displayName || '나'}의 실시간 위치`,
                    accuracy: pos.accuracy,
                  })
                );
                showToast('현재 위치 카드를 보냈습니다!');
              } catch (err) {
                showToast(err.message);
              }
            },
          })
        : null
    ),
    onClose: () => {
      peerListeners.delete(onPeerEvent);
      unsubFsLoc();
      window.removeEventListener('deviceorientation', onOrientation, true);
      if (watchId !== null) navigator.geolocation?.clearWatch(watchId);
      if (sharing) broadcastMyLoc(false, null);
    },
  });
}
