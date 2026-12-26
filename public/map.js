// xiaomiev-cf 地图适配层（独立实现）
// 默认：Leaflet + 高德公开瓦片（免 Key，无需任何密钥）
// 可选：高德官方 JS API 2.0（Key 与安全密钥来自 Worker Secret，仅下发已登录会话）
// 对外统一接口：createMap(container, cfg) -> { setTracks, setMarkers, fit, destroy, engine }

let leafletPromise = null;
let amapPromise = null;

// 轨迹配色：小米橙细线、起点蓝、终点红；起终点点尺寸为原 1/3~1/4
const TRACK_COLOR = '#ff6700';
const START_COLOR = '#2f7cf6';
const END_COLOR = '#e5484d';
const DOT_PX = 4;
const escHtml = s => String(s ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const popupHtml = txt => `<div class="map-pop">${escHtml(txt)}</div>`;
// 高德官方 demo 车模（自托管，26x52 俯视橙色轿车，车头朝上）
const CAR_URL = '/vendor/car.png';
const CAR_W = 26, CAR_H = 52;
// 计算两点方位角（0=正北，顺时针 0~360），车头朝上的图标直接 setAngle 即可对齐路线方向
function bearing(a, b) {
  const rad = Math.PI / 180;
  const dLng = (b[0] - a[0]) * rad;
  const y = Math.sin(dLng) * Math.cos(b[1] * rad);
  const x = Math.cos(a[1] * rad) * Math.sin(b[1] * rad)
    - Math.sin(a[1] * rad) * Math.cos(b[1] * rad) * Math.cos(dLng);
  return (Math.atan2(y, x) / rad + 360) % 360;
}

function loadScript(src) {
  return new Promise((resolve, reject) => {
    const s = document.createElement('script');
    s.src = src; s.async = true;
    s.onload = () => resolve();
    s.onerror = () => { s.remove(); reject(new Error('地图脚本加载失败：' + src)); };
    document.head.appendChild(s);
  });
}
function loadCss(href) {
  return new Promise(resolve => {
    const l = document.createElement('link');
    l.rel = 'stylesheet'; l.href = href;
    l.onload = () => resolve(); l.onerror = () => { l.remove(); resolve(); };
    document.head.appendChild(l);
  });
}

// Leaflet 随站点自托管（/vendor/），避免境外 CDN 波动导致地图页长时间加载
function ensureLeaflet() {
  if (leafletPromise) return leafletPromise;
  leafletPromise = (async () => {
    if (window.L) return window.L;
    await loadCss('/vendor/leaflet.css');
    await loadScript('/vendor/leaflet.js');
    return window.L;
  })().catch(e => { leafletPromise = null; throw e; });
  return leafletPromise;
}

// 地图控制栏（对齐安卓版）：悬浮在地图右下角的 36px 方形图标按钮 —— 放大 / 缩小 / 重置视图 / 全屏
// 图标沿用 Material Outlined 风格，与安卓版 MapControlButton 一致
const CTRL_ICONS = {
  in: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><circle cx="10.5" cy="10.5" r="6.5"/><path d="M10.5 7.5v6M7.5 10.5h6"/><path d="M20 20l-4.2-4.2"/></svg>',
  out: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><circle cx="10.5" cy="10.5" r="6.5"/><path d="M7.5 10.5h6"/><path d="M20 20l-4.2-4.2"/></svg>',
  reset: '<svg viewBox="0 0 24 24" fill="currentColor" aria-hidden="true"><path d="M12 5V2L8 6l4 4V7c3.31 0 6 2.69 6 6 0 2.97-2.17 5.43-5 5.91v2.02c3.95-.49 7-3.85 7-7.93 0-4.42-3.58-8-8-8zm-6 8c0-1.65.67-3.15 1.76-4.24L6.34 7.34C4.9 8.79 4 10.79 4 13c0 4.08 3.05 7.44 7 7.93v-2.02c-2.83-.48-5-2.94-5-5.91z"/></svg>',
  fs: '<svg viewBox="0 0 24 24" fill="currentColor" aria-hidden="true"><path d="M7 14H5v5h5v-2H7v-3zm-2-4h2V7h3V5H5v5zm12 7h-3v2h5v-5h-2v3zM14 5v2h3v3h2V5h-5z"/></svg>',
  fsExit: '<svg viewBox="0 0 24 24" fill="currentColor" aria-hidden="true"><path d="M5 16h3v3h2v-5H5v2zm3-8H5v2h5V5H8v3zm6 11h2v-3h3v-2h-5v5zm2-11V5h-2v5h5V8h-3z"/></svg>',
};

// 控制栏与全屏切换：优先原生 Fullscreen（隐藏手机状态栏/导航栏，铺满挖孔屏），
// 受限 iframe 拒绝时降级 CSS 全屏；全屏时控制栏仍固定在右下角，仅全屏按钮切换为退出图标
function attachControls(container, actions, cfg = {}) {
  const bar = document.createElement('div');
  bar.className = 'map-ctrl';
  bar.setAttribute('role', 'group');
  bar.setAttribute('aria-label', '地图控制');
  const makeBtn = (label, svg) => {
    const b = document.createElement('button');
    b.type = 'button'; b.title = label; b.setAttribute('aria-label', label);
    b.innerHTML = svg;
    return b;
  };
  const zoomIn = makeBtn('放大', CTRL_ICONS.in);
  const zoomOut = makeBtn('缩小', CTRL_ICONS.out);
  const reset = makeBtn('重置视图，适配全部轨迹', CTRL_ICONS.reset);
  const fs = makeBtn('全屏', CTRL_ICONS.fs);
  zoomIn.addEventListener('click', () => { try { actions.zoomIn(); } catch {} });
  zoomOut.addEventListener('click', () => { try { actions.zoomOut(); } catch {} });
  reset.addEventListener('click', () => { try { actions.reset(); } catch {} });

  const resize = () => {
    const run = () => { if (actions.resize) actions.resize(); };
    run(); setTimeout(run, 120); setTimeout(run, 360);
  };
  const isOn = () => container.classList.contains('map-fullscreen');
  const setFsBtn = on => {
    fs.innerHTML = on ? CTRL_ICONS.fsExit : CTRL_ICONS.fs;
    fs.title = on ? '退出全屏' : '全屏';
    fs.setAttribute('aria-label', on ? '退出全屏' : '全屏');
  };
  const applyOn = () => {
    container.classList.add('map-fullscreen');
    document.body.classList.add('map-fs-open');
    setFsBtn(true);
    resize();
  };
  const applyOff = () => {
    container.classList.remove('map-fullscreen');
    document.body.classList.remove('map-fs-open');
    setFsBtn(false);
    resize();
  };
  const exit = async () => {
    try { if (document.fullscreenElement) await document.exitFullscreen(); } catch {}
    if (isOn()) applyOff();
  };
  const enter = async () => {
    applyOn();
    try {
      // 全屏整个文档而非单个地图容器，兼容原生全屏与 CSS 全屏降级
      if (document.documentElement.requestFullscreen && !document.fullscreenElement) {
        await document.documentElement.requestFullscreen({ navigationUI: 'hide' });
      }
    } catch {
      // 受限 iframe / 无头环境拒绝原生全屏，保留 CSS 全屏降级
    }
    resize();
  };
  fs.addEventListener('click', e => { e.stopPropagation(); if (isOn()) exit(); else enter(); });
  const onFsChange = () => {
    // 用户按系统返回键或 Esc 退出原生全屏时，同步清理 CSS 状态
    if (!document.fullscreenElement && isOn()) applyOff();
  };
  const onKey = e => { if (e.key === 'Escape' && isOn()) exit(); };
  document.addEventListener('fullscreenchange', onFsChange);
  document.addEventListener('keydown', onKey);
  // 控制栏压在地图画布上，阻止事件冒泡触发地图拖拽 / 点击
  for (const ev of ['pointerdown', 'mousedown', 'touchstart', 'dblclick', 'click', 'wheel']) {
    bar.addEventListener(ev, e => e.stopPropagation(), { passive: true });
  }
  bar.append(zoomIn, zoomOut, reset, fs);
  container.appendChild(bar);
  return () => {
    document.removeEventListener('fullscreenchange', onFsChange);
    document.removeEventListener('keydown', onKey);
    if (document.fullscreenElement === container) document.exitFullscreen().catch(() => {});
    document.body.classList.remove('map-fs-open');
    container.classList.remove('map-fullscreen');
    bar.remove();
  };
}

// 全屏时替代回放条的「轨迹回放中」提示胶囊（对齐安卓版全屏 Dialog）
function attachReplayPill(container) {
  const pill = document.createElement('div');
  pill.className = 'map-replay-pill hidden';
  pill.textContent = '轨迹回放中';
  container.appendChild(pill);
  return {
    set(active) { pill.classList.toggle('hidden', !active); },
    destroy() { pill.remove(); },
  };
}

function ensureAmap(cfg) {
  if (amapPromise) return amapPromise;
  amapPromise = (async () => {
    if (cfg.amapSecurityCode) window._AMapSecurityConfig = { securityJsCode: cfg.amapSecurityCode };
    if (!window.AMap) {
      await loadScript(`https://webapi.amap.com/maps?v=2.0&key=${encodeURIComponent(cfg.amapKey)}`);
    }
    return window.AMap;
  })();
  return amapPromise;
}

const TILE_URL = 'https://webrd0{s}.is.autonavi.com/appmaptile?lang=zh_cn&size=1&scale=1&style=8&x={x}&y={y}&z={z}';

export async function createMap(container, cfg) {
  // 地图风格跟随站点主题：深色=暗色瓦片/暗色车机风格，浅色=标准浅色
  const theme = document.documentElement.dataset.theme === 'light' ? 'light' : 'dark';
  const useAmap = cfg.mapProvider === 'amap' && cfg.amapKey;
  if (useAmap) {
    try {
      const AMap = await ensureAmap(cfg);
      return amapAdapter(container, AMap, theme, cfg);
    } catch (e) {
      console.warn('高德 JS API 加载失败，降级免 Key 瓦片', e);
    }
  }
  const L = await ensureLeaflet();
  return leafletAdapter(container, L, theme, cfg);
}

function leafletAdapter(container, L, theme, cfg = {}) {
  container.dataset.mapTheme = theme;
  const notify = typeof cfg.onNotify === 'function' ? cfg.onNotify : () => {};
  // 缩放按钮改由右下角统一控制栏提供（与安卓版一致），关闭 Leaflet 默认左上角控件
  const map = L.map(container, { zoomControl: false, attributionControl: false }).setView([31.82, 117.23], 11);
  L.tileLayer(TILE_URL, { subdomains: '1234', maxZoom: 18 }).addTo(map);
  const layer = L.layerGroup().addTo(map);
  const markers = L.layerGroup().addTo(map);
  const bounds = () => L.latLngBounds([]);
  let box = bounds();
  let destroyed = false;
  const safeResize = () => { if (!destroyed) map.invalidateSize(); };
  const fitBox = () => { if (box.isValid()) map.fitBounds(box.pad(0.12), { maxZoom: 15 }); };
  const detachFs = attachControls(container, {
    zoomIn: () => map.zoomIn(),
    zoomOut: () => map.zoomOut(),
    reset: () => { if (box.isValid()) fitBox(); else notify('暂无轨迹可重置视图'); },
    resize: safeResize,
  }, cfg);
  return {
    engine: '免 Key 高德瓦片',
    replay: { available: false },
    setTheme(t) { container.dataset.mapTheme = t === 'light' ? 'light' : 'dark'; },
    setTracks(tracks = []) {
      layer.clearLayers(); markers.clearLayers(); box = bounds();
      let has = false;
      for (const t of tracks) {
        const pts = (t.points || []).filter(p => p && Number.isFinite(Number(p[0])) && Number.isFinite(Number(p[1])));
        if (pts.length >= 2) {
          L.polyline(pts.map(p => [Number(p[1]), Number(p[0])]), {
            color: t.color || TRACK_COLOR, weight: t.weight || 2, opacity: t.opacity || 0.85,
            lineCap: 'round', lineJoin: 'round',
          }).addTo(layer);
          for (const p of pts) box.extend([Number(p[1]), Number(p[0])]);
          has = true;
        }
        const addEndPoint = (p, color, label, fallback) => {
          const ll = [Number(p[1]), Number(p[0])];
          // 可见小圆点 + 透明大热区（便于手机点击），点击弹出地点名称
          L.circleMarker(ll, { radius: 1.5, stroke: false, color, fillColor: color, fillOpacity: 1, interactive: false }).addTo(markers);
          L.circleMarker(ll, { radius: 14, stroke: false, fillColor: color, fillOpacity: 0.001 })
            .bindPopup(popupHtml(label ? `${fallback} · ${label}` : fallback), { closeButton: false })
            .addTo(markers);
          box.extend(ll); has = true;
        };
        if (t.start) addEndPoint(t.start, START_COLOR, t.startLabel, '起点');
        if (t.end) addEndPoint(t.end, END_COLOR, t.endLabel, '终点');
      }
      if (has && box.isValid()) map.fitBounds(box.pad(0.12), { maxZoom: 15 });
      setTimeout(safeResize, 60);
    },
    setMarkers(list = []) {
      markers.clearLayers();
      for (const m of list) {
        const ll = [Number(m.lat), Number(m.lng)];
        L.circleMarker(ll, {
          radius: 2, stroke: false, color: END_COLOR, fillColor: END_COLOR, fillOpacity: 0.9,
        }).bindPopup(popupHtml(m.label || ''), { closeButton: false }).addTo(markers);
      }
      setTimeout(safeResize, 60);
    },
    fit() { if (box.isValid()) fitBox(); },
    reset() { if (box.isValid()) fitBox(); },
    destroy() { destroyed = true; detachFs(); map.remove(); },
  };
}

function amapAdapter(container, AMap, theme, cfg = {}) {
  const styleOf = t => t === 'light' ? 'amap://styles/normal' : 'amap://styles/dark';
  container.dataset.mapTheme = theme;
  const notify = typeof cfg.onNotify === 'function' ? cfg.onNotify : () => {};
  const map = new AMap.Map(container, { zoom: 11, center: [117.23, 31.82], mapStyle: styleOf(theme) });
  let overlays = [];
  let bounds = null;
  let destroyed = false;
  let replayMarker = null;
  let replayStatus = 'idle';
  let replayCb = null;
  let fallbackTimer = null;
  let fallbackPts = [];
  let fallbackIdx = 0;
  let replayGen = 0;
  let infoWin = null;
  const showInfo = (pos, text) => {
    try {
      if (!AMap.InfoWindow) return;
      if (!infoWin) infoWin = new AMap.InfoWindow({ offset: new AMap.Pixel(0, -6) });
      infoWin.setContent(popupHtml(text));
      infoWin.open(map, pos);
    } catch {}
  };
  const dotIcon = color => new AMap.Icon({
    size: new AMap.Size(DOT_PX, DOT_PX), imageSize: new AMap.Size(DOT_PX, DOT_PX),
    image: 'data:image/svg+xml,' + encodeURIComponent(`<svg xmlns="http://www.w3.org/2000/svg" width="${DOT_PX}" height="${DOT_PX}"><circle cx="${DOT_PX / 2}" cy="${DOT_PX / 2}" r="${DOT_PX / 2}" fill="${color}"/></svg>`),
  });
  // 透明热区图标（24x24），让起终点小圆点可点击
  const hitIcon = () => new AMap.Icon({
    size: new AMap.Size(24, 24), imageSize: new AMap.Size(24, 24),
    image: 'data:image/svg+xml,' + encodeURIComponent('<svg xmlns="http://www.w3.org/2000/svg" width="24" height="24"><circle cx="12" cy="12" r="11" fill="rgba(0,0,0,0.001)"/></svg>'),
  });
  const addPoint = (pos, color, text) => {
    const dot = new AMap.Marker({ position: pos, anchor: 'center', icon: dotIcon(color), zIndex: 110 });
    dot.setMap(map); overlays.push(dot);
    const hit = new AMap.Marker({ position: pos, anchor: 'center', icon: hitIcon(), zIndex: 111, title: text });
    hit.setMap(map); overlays.push(hit);
    try { hit.on('click', () => showInfo(pos, text)); } catch {}
  };
  const pill = attachReplayPill(container);
  const emit = s => {
    replayStatus = s;
    pill.set(s === 'playing' || s === 'paused');
    if (replayCb) replayCb(s);
  };
  const clearReplay = () => {
    clearTimeout(fallbackTimer); fallbackTimer = null;
    if (replayMarker) {
      try { replayMarker.stopMove && replayMarker.stopMove(); } catch {}
      replayMarker.setMap(null); replayMarker = null;
    }
    emit('idle');
  };
  const fallbackStep = () => {
    if (replayStatus !== 'playing' || !replayMarker) return;
    fallbackIdx += 1;
    if (fallbackIdx >= fallbackPts.length) { emit('ended'); return; }
    replayMarker.setPosition(fallbackPts[fallbackIdx]);
    if (fallbackIdx > 0) {
      try { replayMarker.setAngle(bearing(fallbackPts[fallbackIdx - 1], fallbackPts[fallbackIdx])); } catch {}
    }
    fallbackTimer = setTimeout(fallbackStep, 120);
  };
  const fitBoundsView = () => {
    if (bounds) map.setFitView(overlays, false, [30, 30, 30, 30]);
    else notify('暂无轨迹可重置视图');
  };
  const detachFs = attachControls(container, {
    zoomIn: () => { try { map.zoomIn(); } catch {} },
    zoomOut: () => { try { map.zoomOut(); } catch {} },
    reset: fitBoundsView,
    resize: () => { try { map.resize && map.resize(); } catch {} },
  }, cfg);
  return {
    engine: '高德地图 JS API',
    setTheme(t) {
      const next = t === 'light' ? 'light' : 'dark';
      container.dataset.mapTheme = next;
      try { map.setMapStyle(styleOf(next)); } catch {}
    },
    replay: {
      available: true,
      onStatus(cb) { replayCb = cb; if (cb) cb(replayStatus); },
      start(path) {
        clearReplay();
        const gen = ++replayGen;
        const pts = (path || []).filter(p => p && Number.isFinite(Number(p[0])) && Number.isFinite(Number(p[1])))
          .map(p => [Number(p[0]), Number(p[1])]);
        if (pts.length < 2) return;
        const begin = () => {
          if (destroyed || gen !== replayGen) return;
          // 高德 2.0 车模：offset 使图标中心对齐坐标点，旋转绕中心；车头朝上
          replayMarker = new AMap.Marker({
            position: pts[0], zIndex: 200,
            offset: new AMap.Pixel(-CAR_W / 2, -CAR_H / 2),
            icon: new AMap.Icon({ size: new AMap.Size(CAR_W, CAR_H), imageSize: new AMap.Size(CAR_W, CAR_H), image: CAR_URL }),
          });
          replayMarker.setMap(map);
          fallbackPts = pts; fallbackIdx = 0;
          const totalMs = Math.min(20000, Math.max(4000, pts.length * 120));
          const perSeg = Math.max(20, Math.min(200, Math.round(totalMs / Math.max(1, pts.length - 1))));
          try {
            // JS API 2.0：moveAlong 第一个参数为坐标数组，autoRotation 在配置里开启
            replayMarker.moveAlong(pts, { duration: perSeg, autoRotation: true });
            // 兜底：按已走过路径的切线方向校正车头，确保与路线方向始终一致
            replayMarker.on('moving', e => {
              const passed = e && e.passedPath;
              if (passed && passed.length >= 2) {
                const a = passed[passed.length - 2], b = passed[passed.length - 1];
                const pa = [a.lng ?? a[0], a.lat ?? a[1]], pb = [b.lng ?? b[0], b.lat ?? b[1]];
                try { replayMarker && replayMarker.setAngle(bearing(pa, pb)); } catch {}
              } else if (passed && passed.length === 1 && pts.length >= 2) {
                try { replayMarker && replayMarker.setAngle(bearing(pts[0], pts[1])); } catch {}
              }
            });
            replayMarker.on('moveend', () => emit('ended'));
            emit('playing');
          } catch (e) {
            console.warn('高德 MoveAnimation 不可用，使用逐点回放', e);
            emit('playing'); fallbackStep();
          }
        };
        if (AMap.MoveAnimation) begin();
        else AMap.plugin('AMap.MoveAnimation', begin);
      },
      pause() {
        if (replayStatus !== 'playing') return;
        clearTimeout(fallbackTimer); fallbackTimer = null;
        try { replayMarker && replayMarker.pauseMove && replayMarker.pauseMove(); } catch {}
        emit('paused');
      },
      resume() {
        if (replayStatus !== 'paused') return;
        try { replayMarker && replayMarker.resumeMove && replayMarker.resumeMove(); } catch {}
        emit('playing');
        if (fallbackPts.length > 1) fallbackStep();
      },
      stop() { clearReplay(); },
    },
    setTracks(tracks = []) {
      clearReplay();
      try { infoWin && infoWin.close(); } catch {}
      overlays.forEach(o => o.setMap(null)); overlays = []; bounds = null;
      for (const t of tracks) {
        const pts = (t.points || []).filter(p => p && Number.isFinite(Number(p[0])) && Number.isFinite(Number(p[1])));
        if (pts.length >= 2) {
          const line = new AMap.Polyline({
            path: pts.map(p => [Number(p[0]), Number(p[1])]),
            strokeColor: t.color || TRACK_COLOR, strokeWeight: t.weight || 2, strokeOpacity: t.opacity || 0.85,
            lineCap: 'round', lineJoin: 'round',
          });
          line.setMap(map); overlays.push(line);
          pts.forEach(p => { if (!bounds) bounds = new AMap.Bounds([Number(p[0]), Number(p[1])], [Number(p[0]), Number(p[1])]); else bounds.extend([Number(p[0]), Number(p[1])]); });
        }
        for (const [key, color, title, label] of [
          ['start', START_COLOR, '起点', t.startLabel], ['end', END_COLOR, '终点', t.endLabel],
        ]) {
          const p = t[key];
          if (!p) continue;
          const q = [Number(p[0]), Number(p[1])];
          addPoint(q, color, label ? `${title} · ${label}` : title);
          if (!bounds) bounds = new AMap.Bounds(q, q); else bounds.extend(q);
        }
      }
      if (bounds) map.setFitView(overlays, false, [30, 30, 30, 30]);
    },
    setMarkers(list = []) {
      try { infoWin && infoWin.close(); } catch {}
      overlays.forEach(o => o.setMap(null)); overlays = []; bounds = null;
      for (const m of list) {
        const p = [Number(m.lng), Number(m.lat)];
        addPoint(p, END_COLOR, m.label || '地点');
        if (!bounds) bounds = new AMap.Bounds(p, p); else bounds.extend(p);
      }
      if (bounds) map.setFitView(overlays, false, [30, 30, 30, 30]);
    },
    fit() { if (bounds) map.setFitView(overlays, false, [30, 30, 30, 30]); },
    reset() { fitBoundsView(); },
    destroy() { destroyed = true; clearReplay(); detachFs(); pill.destroy(); try { infoWin && infoWin.close(); } catch {} map.destroy(); },
  };
}
