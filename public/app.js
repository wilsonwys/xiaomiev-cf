// xiaomiev-cf 前端（独立实现，数据来自 /api/views 与 /api/records）
import { createMap } from './map.js';

// zip.js 不使用 Worker，避免依赖额外 worker 文件
if (globalThis.zip?.configure) {
  try { globalThis.zip.configure({ useWebWorkers: false }); } catch { /* ignore */ }
}

const $ = (s, r = document) => r.querySelector(s);
const $$ = (s, r = document) => [...r.querySelectorAll(s)];
const esc = s => String(s ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const num = (v, d = 1) => v == null || v === '' ? '—' : Number(v).toFixed(d);
const pad2 = n => String(n).padStart(2, '0');
// 页面时间一律按北京时间（Asia/Shanghai）展示，与浏览器所在时区无关
const TZ = 'Asia/Shanghai';
const TZ_FMT = new Intl.DateTimeFormat('en-CA', {
  timeZone: TZ, hourCycle: 'h23',
  year: 'numeric', month: '2-digit', day: '2-digit',
  hour: '2-digit', minute: '2-digit', second: '2-digit',
});
const cst = t => {
  const o = {};
  for (const p of TZ_FMT.formatToParts(new Date(t))) if (p.type !== 'literal') o[p.type] = p.value;
  return o;
};
// 小米时间字段有两种形态：trip/list 为毫秒时间戳，trip/detail 为 "YYYY-MM-DD HH:mm:ss" 字符串（北京时间）
function parseTime(v) {
  if (v == null || v === '') return null;
  if (typeof v === 'number' && Number.isFinite(v)) return v;
  const s = String(v).trim();
  if (/^\d{10,}$/.test(s)) return Number(s);
  // 带时区的 ISO 串（如 2026-12-24T12:17:05.085Z）按绝对时刻解析
  if (/^\d{4}-\d{2}-\d{2}[T ]\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?(?:Z|[+-]\d{2}:?\d{2})$/i.test(s)) {
    const t = Date.parse(s.replace(' ', 'T'));
    if (!Number.isNaN(t)) return t;
  }
  // 不带时区的本地时间串按北京时间（UTC+8）解析
  const m = s.match(/^(\d{4})[-/](\d{1,2})[-/](\d{1,2})(?:[ T](\d{1,2}):(\d{2})(?::(\d{2}))?)?/);
  if (m) return Date.UTC(+m[1], +m[2] - 1, +m[3], +(m[4] || 0), +(m[5] || 0), +(m[6] || 0)) - 8 * 3600000;
  const t = Date.parse(s.replace(' ', 'T'));
  return Number.isNaN(t) ? null : t;
}
const dt = v => { const t = parseTime(v); if (t == null) return '—'; const p = cst(t); return `${p.year}/${p.month}/${p.day} ${p.hour}:${p.minute}:${p.second}`; };
const dayKeyOf = v => {
  if (typeof v === 'string' && /^\d{4}-\d{2}-\d{2}/.test(v)) return v.slice(0, 10);
  const t = parseTime(v);
  if (t == null) return '';
  const p = cst(t);
  return `${p.year}-${p.month}-${p.day}`;
};
const hm = v => {
  if (typeof v === 'string' && !/(Z|[+-]\d{2}:?\d{2})$/i.test(v.trim())) {
    const m = v.match(/(\d{1,2}):(\d{2})/);
    if (m) return `${pad2(m[1])}:${m[2]}`;
  }
  const t = parseTime(v);
  if (t == null) return '—';
  const p = cst(t);
  return `${p.hour}:${p.minute}`;
};
const WD = ['周日', '周一', '周二', '周三', '周四', '周五', '周六'];
const fmtDay = day => {
  if (!day) return '—';
  const d = new Date(`${day}T00:00:00Z`);
  if (Number.isNaN(d.getTime())) return day;
  const [y, m, dd] = day.split('-');
  return `${y}年${m}月${dd}日 ${WD[d.getUTCDay()]}`;
};
const fmtSync = v => {
  const t = parseTime(v);
  if (t == null) return '—';
  const p = cst(t);
  return `${p.year}-${p.month}-${p.day} ${p.hour}:${p.minute}`;
};
const STAGES = {
  cars: '检查车辆', months: '检查月份', month_stats: '补拉月度统计', data_page: '补拉总览',
  charge_months: '检查充电月份', charges: '补拉充电记录', status: '刷新实时车况',
  trip_days: '补拉行程列表', details: '补拉行程详情与轨迹', done: '已完成',
};
const stageLabel = p => STAGES[p] || p || '未开始';
const mm = 'YYYY-MM';
let state = { view: 'dashboard', views: null, records: [], source: '', cursor: null, bound: false, syncing: false,
  config: { mapEnabled: true, mapProvider: 'tiles', replayEnabled: false, amapKeyConfigured: false }, geo: null,
  map: null, selectedTripId: '', tripFilter: 'all', tripDate: { y: 'all', m: 'all', d: 'all' },
  fpFilter: { y: 'all', m: 'all', d: 'all' }, fpSelectedDays: null,
  trackCache: new Map(), extremes: null, backupMsg: '', settingsReturn: 'dashboard' };
let renderSeq = 0;
const okCoord = v => v != null && v !== '' && String(v) !== 'null' && Number.isFinite(Number(v));

async function api(path, opts = {}) {
  const r = await fetch(path, {
    credentials: 'same-origin',
    headers: { 'Content-Type': 'application/json', ...(opts.headers || {}) },
    ...opts,
  });
  const d = await r.json().catch(() => ({}));
  if (!r.ok) throw new Error(d.error || `HTTP ${r.status}`);
  return d;
}
function toast(msg) {
  const t = $('#toast'); t.textContent = msg; t.classList.remove('hidden');
  clearTimeout(t._t); t._t = setTimeout(() => t.classList.add('hidden'), 2600);
}
function showLogin() { $('#loginView').classList.remove('hidden'); $('#appView').classList.add('hidden'); }
function showApp() { $('#loginView').classList.add('hidden'); $('#appView').classList.remove('hidden'); }

// 主题：跟随系统变量 + 同步地图引擎样式
const currentTheme = () => document.documentElement.dataset.theme === 'light' ? 'light' : 'dark';
function applyTheme(theme, persist = true) {
  document.documentElement.dataset.theme = theme;
  if (persist) localStorage.setItem('evv_theme', theme);
  if (state.map && state.map.setTheme) state.map.setTheme(theme);
}

const TITLES = { dashboard: '总览', trips: '行程与足迹', charging: '充电', footprint: '行程与足迹', efficiency: '统计', status: '车况', settings: '设置' };
const tripSeg = active => `<div class="seg" role="tablist" aria-label="行程与足迹"><button type="button" role="tab" data-seg="trips" class="${active === 'trips' ? 'active' : ''}">行程</button><button type="button" role="tab" data-seg="footprint" class="${active === 'footprint' ? 'active' : ''}">足迹</button></div>`;
const bindTripSeg = root => $$('[data-seg]', root).forEach(b => b.onclick = () => { if (state.view !== b.dataset.seg) { state.view = b.dataset.seg; render(); } });
const kpi = (label, value, sub = '', unit = '') => `<div class="card kpi"><div class="label">${esc(label)}</div><div class="value">${esc(value)}${unit && value !== '—' ? `<small>${esc(unit)}</small>` : ''}</div><div class="sub">${esc(sub)}</div></div>`;
const infoGrid = items => `<div class="info-grid">${items.map(([k, v]) => `<div class="info-card"><span>${esc(k)}</span><b>${esc(v)}</b></div>`).join('')}</div>`;
const infoCard = (label, value, { unit = '', stat = false, tone = '' } = {}) => `<div class="info-card${stat ? ' stat' : ''}${tone ? ' tone-' + tone : ''}"><span>${esc(label)}</span><b>${esc(value == null || value === '' ? '—' : value)}${unit && value != null && value !== '' ? `<small>${esc(unit)}</small>` : ''}</b></div>`;
const nowCST = () => { const p = cst(Date.now()); return `${p.year}-${p.month}-${p.day}`; };
const empty = msg => `<div class="card empty"><div class="big">◌</div>${esc(msg)}</div>`;
const table = (head, rows) => `<div class="card"><table><thead><tr>${head.map(h => `<th>${esc(h)}</th>`).join('')}</tr></thead><tbody>${rows.join('')}</tbody></table></div>`;

function bars(items, labelFn, valueFn, max = 12, unit = '') {
  const list = items.slice(-max);
  if (!list.length) return '<p class="muted">暂无趋势数据</p>';
  const peak = Math.max(...list.map(valueFn), 1);
  return `<div class="bars">${list.map((x, idx) => {
    const v = valueFn(x);
    const label = labelFn(x);
    const txt = `${esc(num(v, v >= 100 ? 0 : 1))}${unit}`;
    return `<button type="button" class="bar-item" data-bar="${idx}" data-tip="${esc(label)} · ${txt}"><span class="bar-val">${txt}</span><div class="bar-track"><i style="height:${Math.max(2, v / peak * 100)}%"></i></div><div class="bar-label">${esc(label)}</div></button>`;
  }).join('')}</div>`;
}
function bindBars(root) {
  $$('.bar-item', root).forEach(b => b.onclick = () => {
    const group = b.closest('.bars') || root;
    const on = b.classList.contains('sel');
    $$('.bar-item.sel', group).forEach(x => x.classList.remove('sel'));
    if (!on) { b.classList.add('sel'); toast(b.dataset.tip || ''); }
  });
}

// 累计里程曲线：纯 SVG 自绘，随容器宽度重绘，支持悬停/点击查看某日累计与当日里程
function drawMileageChart(data) {
  const wrap = $('#mileageChart');
  if (!wrap || !wrap.clientWidth) return;
  const points = (data?.points || []).map(([d, v]) => [String(d), Number(v)])
    .filter(([d, v]) => /^\d{4}-\d{2}-\d{2}$/.test(d) && Number.isFinite(v));
  if (points.length < 2) { wrap.innerHTML = '<p class="muted empty-inline">暂无里程数据</p>'; return; }
  const tail = data?.tail && Number(data.tail[1]) > points[points.length - 1][1] ? [String(data.tail[0]), Number(data.tail[1])] : null;
  const all = tail ? [...points, tail] : points;
  const W = Math.max(300, Math.min(1600, Math.round(wrap.clientWidth || 820)));
  const H = W < 560 ? 200 : 236;
  const pad = { l: 44, r: 14, t: 14, b: 26 };
  const iw = W - pad.l - pad.r, ih = H - pad.t - pad.b;
  const t0 = Date.parse(all[0][0]), t1 = Date.parse(all[all.length - 1][0]);
  const maxV = Math.max(...all.map(p => p[1]), 1);
  const step = maxV > 8000 ? 2000 : maxV > 3000 ? 1000 : maxV > 800 ? 500 : 200;
  const yMax = Math.max(step, Math.ceil(maxV / step) * step);
  const x = d => pad.l + (Date.parse(d) - t0) / Math.max(1, t1 - t0) * iw;
  const y = v => pad.t + ih - (v / yMax) * ih;
  const line = arr => arr.map((p, i) => `${i ? 'L' : 'M'}${x(p[0]).toFixed(1)},${y(p[1]).toFixed(1)}`).join(' ');
  const area = `${line(points)}L${x(points[points.length - 1][0]).toFixed(1)},${pad.t + ih}L${x(points[0][0]).toFixed(1)},${pad.t + ih}Z`;
  const yTicks = [];
  for (let v = 0; v <= yMax; v += step) yTicks.push(v);
  const nx = W < 560 ? 4 : 6;
  const xTicks = [];
  for (let i = 0; i < nx; i++) {
    const d = new Date(t0 + (t1 - t0) * (i / (nx - 1)));
    xTicks.push({ x: pad.l + iw * i / (nx - 1), label: `${String(d.getUTCFullYear()).slice(2)}/${pad2(d.getUTCMonth() + 1)}` });
  }
  const fmtKm = v => Number(v).toLocaleString('zh-CN', { maximumFractionDigits: 1 });
  wrap.innerHTML = `<svg class="mileage-svg" viewBox="0 0 ${W} ${H}" width="${W}" height="${H}" role="img" aria-label="累计里程增长曲线">
    <defs><linearGradient id="mcGrad" x1="0" y1="0" x2="0" y2="1"><stop offset="0" style="stop-color:var(--accent);stop-opacity:.30"/><stop offset="1" style="stop-color:var(--accent);stop-opacity:0"/></linearGradient></defs>
    ${yTicks.map(v => `<line class="lc-grid" x1="${pad.l}" x2="${W - pad.r}" y1="${y(v).toFixed(1)}" y2="${y(v).toFixed(1)}"/><text class="lc-axis" x="${pad.l - 8}" y="${(y(v) + 4).toFixed(1)}" text-anchor="end">${v.toLocaleString('zh-CN')}</text>`).join('')}
    ${xTicks.map(t => `<text class="lc-axis" x="${t.x.toFixed(1)}" y="${H - 7}" text-anchor="${t.x < pad.l + 24 ? 'start' : t.x > W - pad.r - 24 ? 'end' : 'middle'}">${t.label}</text>`).join('')}
    <path class="lc-area" d="${area}"/>
    <path class="lc-line" d="${line(points)}"/>
    ${tail ? `<path class="lc-tail" d="M${x(points[points.length - 1][0]).toFixed(1)},${y(points[points.length - 1][1]).toFixed(1)}L${x(tail[0]).toFixed(1)},${y(tail[1]).toFixed(1)}"/>` : ''}
    <circle class="lc-dot cur" cx="${x(all[all.length - 1][0]).toFixed(1)}" cy="${y(all[all.length - 1][1]).toFixed(1)}" r="3.8"/>
    <line class="lc-cursor" id="lcCursor" x1="0" x2="0" y1="${pad.t}" y2="${pad.t + ih}" style="display:none"/>
    <circle class="lc-hdot" id="lcHdot" r="4.5" style="display:none"/>
  </svg><div class="chart-tip hidden" id="lcTip"></div>`;
  const svg = $('svg', wrap), tip = $('#lcTip', wrap), cur = $('#lcCursor', wrap), hd = $('#lcHdot', wrap);
  const onMove = ev => {
    const r = svg.getBoundingClientRect();
    if (!r.width) return;
    const px = (ev.clientX - r.left) / r.width * W;
    let best = 0, bd = Infinity;
    for (let i = 0; i < all.length; i++) { const d = Math.abs(x(all[i][0]) - px); if (d < bd) { bd = d; best = i; } }
    const p = all[best], pxp = x(p[0]), pyp = y(p[1]);
    cur.setAttribute('x1', pxp.toFixed(1)); cur.setAttribute('x2', pxp.toFixed(1)); cur.style.display = '';
    hd.setAttribute('cx', pxp.toFixed(1)); hd.setAttribute('cy', pyp.toFixed(1)); hd.style.display = '';
    const isTail = best === all.length - 1 && !!tail;
    const prev = best > 0 ? all[best - 1][1] : 0;
    const diff = Math.max(0, Math.round((p[1] - prev) * 10) / 10);
    tip.innerHTML = `<span>${esc(p[0])}</span><b>${fmtKm(p[1])} km</b><em>${isTail ? '当前总里程' : '当日 +' + fmtKm(diff) + ' km'}</em>`;
    tip.classList.remove('hidden');
    const tw = tip.offsetWidth, th = tip.offsetHeight;
    const rx = pxp / W * r.width;
    let left = rx + 14;
    if (left + tw > r.width) left = rx - tw - 14;
    left = Math.max(2, Math.min(r.width - tw - 2, left));
    let top = pyp / H * r.height - th - 10;
    if (top < 0) top = pyp / H * r.height + 12;
    tip.style.left = left + 'px'; tip.style.top = top + 'px';
  };
  svg.addEventListener('pointermove', onMove);
  svg.addEventListener('pointerdown', onMove);
  svg.addEventListener('pointerleave', () => {
    if (window.matchMedia?.('(hover: hover)').matches) { cur.style.display = 'none'; hd.style.display = 'none'; tip.classList.add('hidden'); }
  });
}

async function loadViews() {
  const [views, s, cfg] = await Promise.all([api('/api/views'), api('/api/auth/status'), api('/api/config')]);
  state.views = views; state.cursor = s.cursor; state.bound = s.bound; state.config = cfg; state.extremes = null;
  updateTopSubtitle();
}
function updateTopSubtitle() {
  const el = $('#viewSubtitle');
  if (!el) return;
  if (state.syncing) { el.textContent = '同步中…'; return; }
  if (!state.bound) { el.textContent = '未登录，仅查看本地数据'; return; }
  const lastSync = fmtSync(state.cursor?.lastOk || state.cursor?.lastRun);
  el.textContent = lastSync === '—' ? '尚未同步' : `最后同步 ${lastSync.slice(5)}`;
}

async function loadGeo() {
  if (state.geo) return state.geo;
  state.geo = await api('/api/geo');
  return state.geo;
}
function destroyMap() {
  if (state.map) { try { state.map.destroy(); } catch {} state.map = null; }
}
async function mountMap(container, cfg = {}) {
  destroyMap();
  if (!state.config.mapEnabled) return null;
  state.map = await createMap(container, { ...state.config, ...cfg });
  return state.map;
}
function geoTracks(geo, { selectedId = '', year = '', days = null } = {}) {
  const details = new Map((geo?.details || []).map(d => [String(d.tripId), d]));
  const tracks = new Map((geo?.tracks || []).map(t => [String(t.tripId), t.points || []]));
  const out = [];
  for (const [id, rawPts] of tracks) {
    const d = details.get(id) || {};
    const day = dayKeyOf(d.tripStartTime);
    if (year && !day.startsWith(year)) continue;
    if (days && !days.has(day)) continue;
    const pts = (rawPts || []).filter(p => p && Number.isFinite(Number(p[0])) && Number.isFinite(Number(p[1])))
      .map(p => [Number(p[0]), Number(p[1])]);
    if (!pts.length) continue;
    // 起终点直接取轨迹首尾点，确保标记与轨迹完全重合（详情里的经纬度存在数百米偏差）
    const start = pts[0];
    const end = pts[pts.length - 1];
    const active = selectedId && String(selectedId) === id;
    out.push({ tripId: id, points: pts, start, end,
      startLabel: d.tripStartLocation || '', endLabel: d.tripEndLocation || '',
      selected: !!active,
      color: '#ff6700', weight: active ? 3 : 2, opacity: active ? 1 : 0.75 });
  }
  return out;
}
async function loadFullTrack(tripId) {
  const key = String(tripId);
  if (state.trackCache.has(key)) return state.trackCache.get(key);
  try {
    const full = await api('/api/geo?tripId=' + encodeURIComponent(key));
    const pts = (full.track || []).filter(p => okCoord(p?.longitude) && okCoord(p?.latitude))
      .map(p => [Number(p.longitude), Number(p.latitude)]);
    const res = pts.length >= 2 ? pts : null;
    state.trackCache.set(key, res);
    return res;
  } catch { return null; }
}

async function render() {
  const seq = ++renderSeq;
  const v = state.view;
  const V = state.views || {};
  $('#viewTitle').textContent = TITLES[v] || v;
  const activeTab = v === 'footprint' ? 'trips' : v;
  $$('#bottomNav button').forEach(b => b.classList.toggle('active', b.dataset.view === activeTab));
  const isSettings = v === 'settings';
  const backBtn = $('#backBtn');
  if (backBtn) backBtn.classList.toggle('hidden', !isSettings);
  const nav = $('#bottomNav');
  if (nav) nav.classList.toggle('hidden', isSettings);
  const setBtn = $('#settingsBtn');
  if (setBtn) setBtn.classList.toggle('active', isSettings);
  updateTopSubtitle();
  const c = $('#content');
  const st = V.status || {};
  const sum = V.summary || {};
  const months = (V.months || []).slice().sort((a, b) => String(a.month || a.key).localeCompare(String(b.month || b.key)));
  const charges = V.charges || [];
  const trips = V.trips || [];

  if (v === 'dashboard') {
    const totalMileage = st.totalMileage ?? sum.stat?.totalMileage;
    const energy = sum.energyStat || {};
    const noa = sum.noaStat || {};
    const phase = state.cursor?.phase || 'cars';
    const lastSync = fmtSync(state.cursor?.lastOk || state.cursor?.lastRun);
    const mileage = V.mileage || null;
    const todayStart = new Date(nowCST() + 'T00:00:00+08:00').getTime();
    const since30 = Date.now() - 30 * 86400000;
    const t30 = trips.filter(t => Number(t.tripStartTime) > since30);
    const km30 = t30.reduce((s, t) => s + Number(t.drivingMileage || 0) / 1000, 0);
    const chargeEnergy = charges.reduce((s, x) => s + Number(x.energy || 0), 0);
    const latestTrip = trips[0] || null;
    c.innerHTML = `
      <div class="kpis">
        ${kpi('剩余电量', st.batteryLevel != null ? num(st.batteryLevel, 0) : '—', '实时车况', '%')}
        ${kpi('动态续航', st.remainingRange != null ? num(st.remainingRange, 0) : '—', '预估可行驶里程', 'km')}
        ${kpi('累计里程', totalMileage != null ? num(totalMileage, 0) : '—', sum.stat?.carBindDays ? '绑定 ' + sum.stat.carBindDays + ' 天' : '当前总里程', 'km')}
        ${kpi('平均电耗', energy.avyEnergyConsumption ? num(energy.avyEnergyConsumption) : '—', energy.title ? energy.title + ' · 排名 ' + energy.rank : '', 'kWh/100km')}
        ${kpi('充电次数', charges.length, '累计 ' + num(chargeEnergy) + ' kWh', '次')}
        ${kpi('近期行程', trips.length, latestTrip ? dt(latestTrip.tripStartTime) : '按活跃日逐日补拉', '条')}
      </div>
      <div class="card chart-card">
        <div class="card-head"><h3>累计里程增长曲线</h3><span class="card-meta">${totalMileage != null ? '当前 ' + num(totalMileage, 0) + ' km' : ''}${mileage?.statsThrough ? ' · 统计至 ' + esc(mileage.statsThrough) : ''}</span></div>
        <div id="mileageChart" class="mileage-wrap"></div>
        <p class="note">${mileage?.points?.length
          ? `按日累加月度统计的每日里程（${esc(mileage.points[0][0])} 至 ${esc(mileage.statsThrough)}）${mileage.tail ? `，累计 ${esc(num(mileage.points[mileage.points.length - 1][1], 0))} km；当月月报未生成，末段虚线按实时总里程 ${esc(num(mileage.current, 0))} km 衔接（差额 ${esc(num(mileage.current - mileage.points[mileage.points.length - 1][1], 0))} km 为当月尚未汇总的里程）` : ''}。`
          : '同步月度统计后即可生成累计里程曲线。'}</p>
      </div>
      <div class="grid2">
        <div class="card"><h3>近 12 个月里程（km）</h3>${bars(months, x => String(x.month || x.key).slice(2, 4) + '/' + String(x.month || x.key).slice(4, 6), x => Number(x.commonStats?.monthMileage || 0), 12, ' km')}</div>
        <div class="card"><h3>车辆与同步</h3>${infoGrid([
          ['车辆', V.vehicle?.carName || V.vehicle?.carModel || '未绑定'],
          ['车型 / 车牌', `${V.vehicle?.carModel || '—'} · ${V.vehicle?.carPlate || '—'}`],
          ['智驾占比', noa.adMileagePercent ? `${noa.adMileagePercent}%（${noa.adMileage ?? '—'} km）` : '—'],
          ['座舱温度', st.inTemp != null ? `${num(st.inTemp, 0)}°C${st.targetTemp != null ? ' · 设定 ' + num(st.targetTemp, 0) + '°C' : ''}` : '—'],
          ['同步状态', stageLabel(phase)],
          ['最后同步', lastSync],
        ])}${state.cursor?.lastError ? `<p class="err note">同步异常：${esc(state.cursor.lastError)}</p>` : ''}</div>
      </div>
      <div class="grid2">
        <div class="card"><h3>今日行车简报</h3>${infoGrid([
          ['今日行程', trips.filter(t => Number(t.tripStartTime) > todayStart).length + ' 次'],
          ['近 30 天行程', t30.length + ' 次'],
          ['近 30 天里程', num(km30, 1) + ' km'],
        ])}</div>
        <div class="card"><h3>最近一次行程 / 充电</h3>${infoGrid([
          ['最近行程', latestTrip ? dt(latestTrip.tripStartTime) : '—'],
          ['最近行程里程', latestTrip ? num(Number(latestTrip.drivingMileage || 0) / 1000, 1) + ' km' : '—'],
          ['最近充电', charges[0] ? dt(charges[0].startTime) : '—'],
        ])}</div>
      </div>`;
    bindBars(c);
    drawMileageChart(mileage);
    return;
  }
  if (v === 'trips') {
    if (!state.geo) c.innerHTML = '<div class="card empty"><div class="big">◌</div>正在加载行程数据…</div>';
    const geo = await loadGeo();
    if (seq !== renderSeq) return;
    const details = geo.details || [];
    const tf = state.tripDate || (state.tripDate = { y: 'all', m: 'all', d: 'all' });
    const allDays = [...new Set(details.map(d => dayKeyOf(d.tripStartTime)).filter(Boolean))].sort().reverse();
    c.innerHTML = `
      ${tripSeg('trips')}
      <div class="kpis" id="tripKpis"></div>
      <div class="card" id="tripFilterCard">
        <h3>筛选行程</h3>
        <div class="fp-selects" id="tripDateSelects"></div>
        <div class="toolbar">
          ${[['all', '全部行程'], ['long', '长途（≥10km）'], ['short', '短途（<10km）']].map(([k, label]) => `<button class="btn ${state.tripFilter === k ? 'primary' : ''}" data-filter="${k}">${label}</button>`).join('')}
          <span class="hint">点击行程查看轨迹与详情</span>
        </div>
      </div>
      <div class="grid2">
        <div class="card" id="tripMapCard"><h3>行程轨迹地图 · ${state.config.mapEnabled ? esc(state.map?.engine || '加载中…') : '已在设置中关闭'}</h3>
          ${state.config.mapEnabled ? '<div id="tripMap" class="map-box"></div><div class="map-toolbar"><div id="replayBar" class="replay-bar hidden"></div></div>' : '<p class="muted">到「设置」开启地图显示。</p>'}
        </div>
        <div class="card" id="tripDetailCard"><h3>选中行程详情</h3><p class="muted">加载中…</p></div>
      </div>
      <div id="tripTableWrap"></div>`;
    bindTripSeg(c);
    const yearsOf = () => [...new Set(allDays.map(x => x.slice(0, 4)))].sort().reverse();
    const monthsOf = y => [...new Set(allDays.filter(x => y === 'all' || x.startsWith(y)).map(x => x.slice(5, 7)))].sort();
    const normalizeDate = () => {
      const years = yearsOf();
      if (tf.y !== 'all' && !years.includes(tf.y)) tf.y = 'all';
      const months = monthsOf(tf.y);
      if (tf.m !== 'all' && !months.includes(tf.m)) tf.m = 'all';
      const days = (tf.y !== 'all' && tf.m !== 'all') ? allDays.filter(x => x.startsWith(`${tf.y}-${tf.m}`)) : [];
      if (tf.d !== 'all' && !days.includes(tf.d)) tf.d = 'all';
    };
    const filteredOf = () => details.filter(d => {
      const day = dayKeyOf(d.tripStartTime);
      if (tf.y !== 'all' && !day.startsWith(tf.y)) return false;
      if (tf.m !== 'all' && day.slice(5, 7) !== tf.m) return false;
      if (tf.d !== 'all' && day !== tf.d) return false;
      const km = Number(d.drivingMileage || 0) / 1000;
      return state.tripFilter === 'all' || (state.tripFilter === 'long' ? km >= 10 : km < 10);
    });
    const selectedOf = filtered => filtered.find(d => String(d.tripId) === String(state.selectedTripId)) || filtered[0] || null;
    const paintDetail = selected => {
      const box = $('#tripDetailCard');
      if (!box) return;
      const perf = selected?.drivingPerformance || [];
      const eperf = selected?.energyPerformance || [];
      const body = selected ? `${infoGrid([
        ['开始', dt(selected.tripStartTime)],
        ['结束', dt(selected.tripEndTime)],
        ['起点', selected.tripStartLocation || '—'],
        ['终点', selected.tripEndLocation || '—'],
        ['里程 / 时长', `${num(Number(selected.drivingMileage || 0) / 1000, 2)} km · ${num(Number(selected.drivingDuration || 0) / 60000, 1)} 分钟`],
        ['平均 / 最高车速', `${num(selected.avgSpeed, 1)} / ${num(selected.maxSpeed, 0)} km/h`],
        ['能耗 / NOA', `${num(selected.tripEnergyConsumption, 1)} kWh · ${num(Number(selected.noaMileage || 0) / 1000, 1)} km`],
      ])}${perf.length ? `<p class="trip-scores"><span>驾驶评分</span>${perf.map(p => `<em>${esc(p.item)} <b>${esc(p.score)}</b></em>`).join('')}</p>` : ''}${eperf.length ? `<p class="trip-scores"><span>能耗构成</span>${eperf.map(p => `<em>${esc(p.item)} <b>${esc(p.score)}%</b></em>`).join('')}</p>` : ''}` : '<p class="muted">暂无行程详情</p>';
      box.innerHTML = `<h3>选中行程详情</h3>${body}`;
    };
    const paintReplayBar = (map, pts) => {
      const bar = $('#replayBar');
      if (!bar) return;
      if (!(state.config.replayEnabled && map.replay && map.replay.available && pts && pts.length >= 2)) {
        bar.classList.add('hidden'); bar.innerHTML = ''; return;
      }
      bar.classList.remove('hidden');
      bar.innerHTML = '<span>轨迹回放</span><button class="btn" data-replay="toggle" title="暂停 / 继续">⏸</button><button class="btn" data-replay="restart" title="重播">↻</button><span class="muted" id="replayStatus"></span>';
      const status = $('#replayStatus');
      const labels = { playing: '回放中', paused: '已暂停', ended: '回放结束', idle: '' };
      let st = 'idle';
      map.replay.onStatus(s => {
        st = s;
        if (status) status.textContent = labels[s] || '';
        const btn = bar.querySelector('[data-replay=toggle]');
        if (btn) btn.textContent = s === 'playing' ? '⏸' : '▶';
      });
      bar.querySelector('[data-replay=toggle]').onclick = () => {
        if (st === 'playing') map.replay.pause();
        else if (st === 'paused') map.replay.resume();
        else map.replay.start(pts);
      };
      bar.querySelector('[data-replay=restart]').onclick = () => map.replay.start(pts);
      map.replay.start(pts);
    };
    const paintTrack = async selected => {
      const map = state.map;
      if (!map) return;
      if (!selected) { map.setTracks([]); paintReplayBar(map, null); return; }
      const base = geoTracks(geo, { selectedId: selected.tripId }).find(t => t.selected);
      map.setTracks(base ? [base] : []);
      paintReplayBar(map, null);
      const pts = await loadFullTrack(selected.tripId);
      if (seq !== renderSeq || !state.map || String(state.selectedTripId || selected.tripId) !== String(selected.tripId)) return;
      const list = pts ? [{ points: pts, start: pts[0], end: pts[pts.length - 1],
        startLabel: base?.startLabel || '', endLabel: base?.endLabel || '',
        color: '#ff6700', weight: 3, opacity: 1 }] : (base ? [base] : []);
      state.map.setTracks(list);
      paintReplayBar(state.map, pts);
    };
    const paintKpisAndTable = () => {
      const filtered = filteredOf();
      const totalKm = filtered.reduce((s, d) => s + Number(d.drivingMileage || 0) / 1000, 0);
      const totalMin = filtered.reduce((s, d) => s + Number(d.drivingDuration || 0) / 60000, 0);
      const avgSpd = totalMin > 0 ? totalKm / (totalMin / 60) : 0;
      const selected = selectedOf(filtered);
      state.selectedTripId = selected ? String(selected.tripId) : '';
      $('#tripKpis').innerHTML = [
        kpi('行程总数', filtered.length, '按筛选统计', '次'),
        kpi('总里程', num(totalKm, 1), '行程详情原格式汇总', 'km'),
        kpi('总时长', num(totalMin / 60, 1), num(totalMin, 0) + ' 分钟', '小时'),
        kpi('平均速度', num(avgSpd, 0), '总里程 / 总时长', 'km/h'),
      ].join('');
      const cards = filtered.map(d => {
        const km = Number(d.drivingMileage || 0) / 1000;
        const min = Number(d.drivingDuration || 0) / 60000;
        const spd = d.avgSpeed ?? (min > 0 ? km / (min / 60) : null);
        const active = selected && String(d.tripId) === String(selected.tripId);
        const day = dayKeyOf(d.tripStartTime);
        return `<div class="trip-card ${active ? 'sel' : ''}" role="button" tabindex="0" data-trip="${esc(d.tripId)}">
          <div class="trip-card-top">
            <div>
              <div class="trip-date">${esc(fmtDay(day))}</div>
              <div class="trip-time">${esc(hm(d.tripStartTime))} - ${esc(hm(d.tripEndTime))}</div>
            </div>
            <div class="trip-km">${esc(num(km, 1))} km</div>
          </div>
          <div class="trip-place"><span class="dot dot-start"></span><span>${esc(d.tripStartLocation || '—')}</span></div>
          <div class="trip-place"><span class="dot dot-end"></span><span>${esc(d.tripEndLocation || '—')}</span></div>
          <div class="trip-card-foot">
            <span>用时 ${esc(num(min, 0))} 分钟</span>
            <span class="muted">平均 ${esc(num(spd, 0))} km/h</span>
          </div>
        </div>`;
      });
      $('#tripTableWrap').innerHTML = cards.length
        ? `<div class="trip-cards">${cards.join('')}</div>`
        : empty(details.length ? '当前筛选范围内暂无行程' : '暂无行程明细，请先同步');
      $$('.trip-card', $('#tripTableWrap')).forEach(el => el.onclick = () => {
        state.selectedTripId = el.dataset.trip;
        $$('.trip-card.sel', $('#tripTableWrap')).forEach(x => x.classList.remove('sel'));
        el.classList.add('sel');
        const cur = details.find(d => String(d.tripId) === String(state.selectedTripId)) || null;
        paintDetail(cur);
        if (state.config.mapEnabled) paintTrack(cur);
      });
      return selected;
    };
    const paintDateSelects = () => {
      const box = $('#tripDateSelects');
      if (!box) return;
      const years = yearsOf();
      const months = monthsOf(tf.y);
      const days = (tf.y !== 'all' && tf.m !== 'all') ? allDays.filter(x => x.startsWith(`${tf.y}-${tf.m}`)) : [];
      box.innerHTML = `
        <select id="tripY" aria-label="年份"><option value="all" ${tf.y === 'all' ? 'selected' : ''}>全部年份</option>${years.map(y => `<option value="${y}" ${tf.y === y ? 'selected' : ''}>${y}年</option>`).join('')}</select>
        <select id="tripM" aria-label="月份"><option value="all" ${tf.m === 'all' ? 'selected' : ''}>全部月份</option>${months.map(m => `<option value="${m}" ${tf.m === m ? 'selected' : ''}>${tf.y === 'all' ? '' : tf.y + '年'}${m}月</option>`).join('')}</select>
        <select id="tripD" aria-label="日期" ${days.length ? '' : 'disabled'}><option value="all" ${tf.d === 'all' ? 'selected' : ''}>全部日期</option>${days.map(x => `<option value="${x}" ${tf.d === x ? 'selected' : ''}>${x.slice(5)}</option>`).join('')}</select>`;
      $('#tripY').onchange = e => { tf.y = e.target.value; tf.m = 'all'; tf.d = 'all'; normalizeDate(); paintDateSelects(); apply(); };
      $('#tripM').onchange = e => { tf.m = e.target.value; tf.d = 'all'; normalizeDate(); paintDateSelects(); apply(); };
      $('#tripD').onchange = e => { tf.d = e.target.value; normalizeDate(); paintDateSelects(); apply(); };
    };
    if (state.config.mapEnabled && $('#tripMap')) {
      const map = await mountMap($('#tripMap'));
      if (seq !== renderSeq) { destroyMap(); return; }
      if (map) {
        const title = $('#tripMapCard h3');
        if (title) title.textContent = '行程轨迹地图 · ' + map.engine;
      }
    }
    const apply = () => {
      const sel = paintKpisAndTable();
      paintDetail(sel);
      if (state.config.mapEnabled) paintTrack(sel);
    };
    $$('[data-filter]', c).forEach(b => b.onclick = () => {
      state.tripFilter = b.dataset.filter;
      $$('[data-filter]', c).forEach(x => x.classList.toggle('primary', x === b));
      apply();
    });
    normalizeDate();
    paintDateSelects();
    apply();
    return;
  }

  if (v === 'charging') {
    const cf = state.chargeFilter || 'all';
    const shown = charges.filter(x => cf === 'all' || (cf === 'DC' ? x.type === 'DC' : x.type !== 'DC'));
    const totalEnergy = shown.reduce((s, x) => s + Number(x.energy || 0), 0);
    const totalDuration = shown.reduce((s, x) => s + Number(x.duration || 0), 0); // 小米 duration 单位为秒
    const dc = shown.filter(x => x.type === 'DC').length;
    const byMonth = {};
    for (const x of shown) { const m = String(x.date || '').slice(0, 7); byMonth[m] = (byMonth[m] || 0) + Number(x.energy || 0); }
    const cards = shown.map(x => {
      const start = parseTime(x.startTime);
      const durSec = Number(x.duration || 0);
      const end = start != null ? start + durSec * 1000 : null;
      const isDC = x.type === 'DC';
      const durTxt = durSec >= 3600 ? num(durSec / 3600, 1) + ' 小时' : num(durSec / 60, 0) + ' 分钟';
      const eff = Number(x.energy) > 0 ? num(Number(x.batteryEnergy || 0) / Number(x.energy) * 100, 0) + '%' : '—';
      return `<div class="record-card">
        <div class="record-top">
          <div>
            <div class="record-date">${esc(fmtDay(dayKeyOf(x.startTime)))}</div>
            <div class="record-time">${esc(hm(start))}${end ? ' - ' + esc(hm(end)) : ''}</div>
          </div>
          <div class="record-value">${esc(num(x.energy, 1))} kWh</div>
        </div>
        <div class="record-tags">
          <span class="tag ${isDC ? 'tag-dc' : ''}">${isDC ? '快充' : '慢充'}</span>
          <span class="muted">入电池 ${esc(num(x.batteryEnergy, 1))} kWh</span>
        </div>
        <div class="record-foot"><span>时长 ${esc(durTxt)}</span><span class="muted">充电效率 ${esc(eff)}</span></div>
      </div>`;
    });
    c.innerHTML = `
      <div class="kpis">
        ${kpi('充电次数', shown.length, '快充 ' + dc + ' 次 · 慢充 ' + (shown.length - dc) + ' 次', '次')}
        ${kpi('总充电电量', num(totalEnergy, 1), '原始 energy 字段汇总', 'kWh')}
        ${kpi('累计充电时长', num(totalDuration / 3600, 1), '原始 duration 字段（秒）', '小时')}
        ${kpi('入电池电量', num(shown.reduce((s, x) => s + Number(x.batteryEnergy || 0), 0), 1), '原始 batteryEnergy 字段', 'kWh')}
      </div>
      <div class="toolbar">${[['all', '全部记录'], ['DC', '快充'], ['AC', '慢充']].map(([k, label]) => `<button class="btn ${cf === k ? 'primary' : ''}" data-cf="${k}">${label}</button>`).join('')}</div>
      <div class="card"><h3>月度充电电量（kWh）</h3>${bars(Object.entries(byMonth).sort((a, b) => a[0].localeCompare(b[0])).map(([m, e]) => ({ m, e })), x => x.m.slice(2).replace('-', '/'), x => x.e, 12, ' kWh')}</div>
      ${cards.length ? `<div class="record-cards">${cards.join('')}</div>` : empty('暂无充电记录，请先同步')}`;
    $$('[data-cf]', c).forEach(b => b.onclick = () => { state.chargeFilter = b.dataset.cf; render(); });
    bindBars(c);
    return;
  }

  if (v === 'footprint') {
    if (!state.geo) c.innerHTML = '<div class="card empty"><div class="big">◌</div>正在加载足迹数据…</div>';
    const geo = await loadGeo();
    if (seq !== renderSeq) return;
    const details = geo.details || [];
    // 按自然日聚合
    const dayMap = new Map();
    for (const d of details) {
      const day = dayKeyOf(d.tripStartTime);
      if (!day) continue;
      let g = dayMap.get(day);
      if (!g) { g = { day, count: 0, km: 0, min: 0, maxSpd: 0, trips: [] }; dayMap.set(day, g); }
      const km = Number(d.drivingMileage || 0) / 1000;
      const min = Number(d.drivingDuration || 0) / 60000;
      g.count += 1; g.km += km; g.min += min;
      g.maxSpd = Math.max(g.maxSpd, Number(d.maxSpeed || 0));
      g.trips.push(d);
    }
    const allDays = [...dayMap.keys()].sort().reverse();
    const f = state.fpFilter || (state.fpFilter = { y: 'all', m: 'all', d: 'all' });
    const years = [...new Set(allDays.map(x => x.slice(0, 4)))].sort().reverse();
    const monthsOf = y => [...new Set(allDays.filter(x => y === 'all' || x.startsWith(y)).map(x => x.slice(5, 7)))].sort();
    const daysOf = (y, m) => allDays.filter(x => (y === 'all' || x.startsWith(y)) && (m === 'all' || x.slice(5, 7) === m));
    // 月份/日期选项合法性回退
    const monthOptions = monthsOf(f.y);
    if (f.m !== 'all' && !monthOptions.includes(f.m)) f.m = 'all';
    const dayOptions = (f.y !== 'all' && f.m !== 'all') ? allDays.filter(x => x.startsWith(`${f.y}-${f.m}`)) : [];
    if (f.d !== 'all' && !dayOptions.includes(f.d)) f.d = 'all';
    const filteredDays = daysOf(f.y, f.m).filter(x => f.d === 'all' || x === f.d);
    if (!state.fpSelectedDays) state.fpSelectedDays = new Set(filteredDays);
    else {
      // 清理已不在当前筛选范围内的选择
      state.fpSelectedDays = new Set([...state.fpSelectedDays].filter(x => filteredDays.includes(x)));
      if (!state.fpSelectedDays.size && filteredDays.length) filteredDays.forEach(x => state.fpSelectedDays.add(x));
    }
    const selectedDetails = filteredDays.filter(x => state.fpSelectedDays.has(x)).flatMap(x => dayMap.get(x).trips);

    c.innerHTML = `
      ${tripSeg('footprint')}
      <div class="card"><h3>行程统计</h3>
        <div class="fp-stats" id="fpStats"></div>
      </div>
      <div class="card">
        <h3>筛选行程</h3>
        <div class="fp-selects">
          <select id="fpY"><option value="all" ${f.y === 'all' ? 'selected' : ''}>全部年份</option>${years.map(y => `<option value="${y}" ${f.y === y ? 'selected' : ''}>${y}年</option>`).join('')}</select>
          <select id="fpM"><option value="all" ${f.m === 'all' ? 'selected' : ''}>全部月份</option>${monthOptions.map(m => `<option value="${m}" ${f.m === m ? 'selected' : ''}>${f.y === 'all' ? '' : f.y + '年'}${m}月</option>`).join('')}</select>
          <select id="fpD" ${dayOptions.length ? '' : 'disabled'}><option value="all" ${f.d === 'all' ? 'selected' : ''}>全部日期</option>${dayOptions.map(x => `<option value="${x}" ${f.d === x ? 'selected' : ''}>${x.slice(5)}</option>`).join('')}</select>
        </div>
        <div class="fp-list-head">
          <h3>每日行程</h3>
          <div class="fp-day-actions"><button class="link-btn" data-dayact="all">全选</button><i>|</i><button class="link-btn" data-dayact="invert">反选</button><i>|</i><button class="link-btn" data-dayact="none">取消</button></div>
        </div>
        <div class="scroll-list" id="fpDayList"></div>
      </div>
      <div class="grid2">
        <div class="card" id="fpMapCard"><h3>足迹地图 · ${state.config.mapEnabled ? esc(state.map?.engine || '加载中…') : '已关闭'}</h3>
          ${state.config.mapEnabled ? '<div id="footprintMap" class="map-box"></div>' : '<p class="muted">到「设置」开启地图显示。</p>'}
          <div class="map-toolbar"><span class="muted map-hint" id="fpMapHint"></span></div>
        </div>
        <div class="card"><h3>常去地点</h3><div class="scroll-list" id="fpPlaces"></div></div>
      </div>`;
    bindTripSeg(c);

    const calcStats = list => {
      const km = list.reduce((s, d) => s + Number(d.drivingMileage || 0) / 1000, 0);
      const hours = list.reduce((s, d) => s + Number(d.drivingDuration || 0) / 60000, 0) / 60;
      const maxSpd = list.reduce((s, d) => Math.max(s, Number(d.maxSpeed || 0)), 0);
      const days = new Set(list.map(d => dayKeyOf(d.tripStartTime)).filter(Boolean)).size;
      return { km, hours, avg: hours > 0 ? km / hours : 0, maxSpd, count: list.length, days };
    };
    const paintStats = list => {
      const s = calcStats(list);
      const box = $('#fpStats');
      if (!box) return;
      box.innerHTML = [
        ['行程总里程', num(s.km, 1), 'km'],
        ['行程总时长', num(s.hours, 1), 'h'],
        ['平均速度', num(s.avg, 1), 'km/h'],
        ['最高速度', num(s.maxSpd, 0), 'km/h'],
        ['行程次数', s.count, '次'],
        ['用车天数', s.days, '天'],
      ].map(([label, value, unit]) => `<div class="fp-stat"><b>${esc(value)}<small>${esc(unit)}</small></b><span>${esc(label)}</span></div>`).join('');
    };
    const paintDayList = () => {
      const box = $('#fpDayList');
      if (!box) return;
      if (!filteredDays.length) { box.innerHTML = '<p class="muted empty-inline">当前筛选范围内暂无行程</p>'; return; }
      box.innerHTML = filteredDays.map(day => {
        const g = dayMap.get(day);
        const avg = g.min > 0 ? g.km / (g.min / 60) : 0;
        const on = state.fpSelectedDays.has(day);
        return `<label class="day-row">
          <input type="checkbox" data-day="${esc(day)}" ${on ? 'checked' : ''} />
          <div class="day-main">
            <div class="day-top"><b>${esc(day)} ${esc(WD[new Date(day + 'T00:00:00').getDay()])}</b><span class="day-km">${esc(num(g.km, 1))} km</span></div>
            <div class="day-sub">${g.count} 次行程 · 平均 ${esc(num(avg, 1))} km/h · 最高 ${esc(num(g.maxSpd, 0))} km/h</div>
          </div>
        </label>`;
      }).join('');
      $$('input[data-day]', box).forEach(cb => cb.onchange = () => {
        if (cb.checked) state.fpSelectedDays.add(cb.dataset.day); else state.fpSelectedDays.delete(cb.dataset.day);
        refresh();
      });
    };
    const paintPlaces = list => {
      const box = $('#fpPlaces');
      if (!box) return;
      const places = {};
      for (const d of list) {
        for (const p of [d.tripStartLocation, d.tripEndLocation]) if (p) places[p] = (places[p] || 0) + 1;
      }
      const top = Object.entries(places).sort((a, b) => b[1] - a[1]);
      box.innerHTML = top.length
        ? top.map(([p, n], idx) => `<div class="place-row"><span class="place-idx">${idx + 1}</span><span class="place-name">${esc(p)}</span><b>${n} 次</b></div>`).join('')
        : '<p class="muted empty-inline">暂无地点数据</p>';
    };
    const paintMapLocal = () => {
      const map = state.map;
      if (!map || !state.config.mapEnabled) return;
      const tracks = geoTracks(geo, { days: state.fpSelectedDays });
      map.setTracks(tracks);
      const title = $('#fpMapCard h3');
      if (title) title.textContent = '足迹地图 · ' + map.engine + ' · ' + tracks.length + ' 条轨迹';
      const hint = $('#fpMapHint');
      if (hint) hint.textContent = `已选 ${state.fpSelectedDays.size} 天 · ${tracks.length} 条行程轨迹（点击起终点可看地点）`;
    };
    const refresh = () => {
      const list = filteredDays.filter(x => state.fpSelectedDays.has(x)).flatMap(x => dayMap.get(x)?.trips || []);
      paintStats(list);
      paintPlaces(list);
      paintDayList();
      paintMapLocal();
    };

    $('#fpY').onchange = e => {
      f.y = e.target.value; f.m = 'all'; f.d = 'all';
      state.fpSelectedDays = null;
      render();
    };
    $('#fpM').onchange = e => {
      f.m = e.target.value; f.d = 'all';
      state.fpSelectedDays = null;
      render();
    };
    $('#fpD').onchange = e => {
      f.d = e.target.value;
      state.fpSelectedDays = null;
      render();
    };
    $$('[data-dayact]', c).forEach(b => b.onclick = () => {
      const act = b.dataset.dayact;
      if (act === 'all') state.fpSelectedDays = new Set(filteredDays);
      else if (act === 'none') state.fpSelectedDays = new Set();
      else state.fpSelectedDays = new Set(filteredDays.filter(x => !state.fpSelectedDays.has(x)));
      refresh();
    });
    if (state.config.mapEnabled && $('#footprintMap')) {
      const map = await mountMap($('#footprintMap'));
      if (seq !== renderSeq) { destroyMap(); return; }
    }
    refresh();
    return;
  }

  if (v === 'efficiency') {
    if (!state.extremes) {
      c.innerHTML = '<div class="card empty"><div class="big">◌</div>正在计算行程之最…</div>';
      try { state.extremes = await api('/api/extremes'); }
      catch { state.extremes = { items: [] }; }
      if (seq !== renderSeq) return;
    }
    const ex = state.extremes || { items: [] };
    const exItems = ex.items || [];
    const exCard = it => {
      const val = typeof it.value === 'number' ? num(it.value, it.digits ?? 1) : String(it.value);
      const sub = `${it.date} · ${it.from || '—'} → ${it.to || '—'}`;
      return `<button type="button" class="extreme-card" data-trip="${esc(it.tripId)}" data-date="${esc(it.date)}" title="点击查看该行程">
        <span class="x-label">${esc(it.label)}</span>
        <b>${esc(val)}${it.unit ? `<small>${esc(it.unit)}</small>` : ''}</b>
        <em class="x-sub">${esc(sub)}</em>
      </button>`;
    };
    const exGroup = (title, keys) => {
      const list = keys.map(k => exItems.find(x => x.key === k)).filter(Boolean);
      if (!list.length) return '';
      return `<div class="extreme-group"><h4>${esc(title)}</h4><div class="extremes-grid">${list.map(exCard).join('')}</div></div>`;
    };
    const exCardHtml = exItems.length ? `<div class="card"><h3>行程之最</h3>
      <p class="note">基于已入库 ${esc(ex.total ?? exItems.length)} 条行程详情计算${ex.speedMinKm ? `；最高速度仅统计 ${esc(ex.speedMinKm)} km 以上行程，避免短途 GPS 跳变` : ''}。点击卡片可查看对应行程。</p>
      ${exGroup('里程与时长', ['longest', 'shortest', 'longestTime', 'shortestTime'])}
      ${exGroup('出发与抵达', ['earliestStart', 'latestStart', 'earliestEnd', 'latestEnd'])}
      ${exGroup('速度', ['topSpeed', 'fastestAvg', 'slowestAvg'])}
    </div>` : '';
    const monthsDesc = months.slice().reverse();
    const cards = monthsDesc.map(m => {
      const cs = m.commonStats || {}, es = m.energyStats || {}, ds = m.dayStats || {};
      const ym = String(m.month || m.key || '');
      return `<div class="record-card">
        <div class="record-top">
          <div>
            <div class="record-date">月度统计</div>
            <div class="record-time">${esc(ym.slice(0, 4))}年${esc(ym.slice(4, 6))}月</div>
          </div>
          <div class="record-value">${esc(num(cs.monthMileage, 1))} km</div>
        </div>
        <div class="month-grid">
          <div><span>活跃天数</span><b>${esc(cs.availDays ?? '—')} 天</b></div>
          <div><span>平均能耗</span><b>${esc(num(es.avgEnergyConsumption, 1))}</b></div>
          <div><span>最佳能耗</span><b>${esc(num(es.bestEnergyConsumption, 1))}</b></div>
          <div><span>总耗电</span><b>${esc(num(es.totalEnergyConsumption, 1))} kWh</b></div>
          <div><span>单次最远</span><b>${esc(num(ds.maxTripMileage, 1))} km</b></div>
        </div>
      </div>`;
    });
    c.innerHTML = `
      ${exCardHtml}
      <div class="card"><h3>月度里程趋势（km）</h3>${bars(months, x => String(x.month || x.key).slice(2, 4) + '/' + String(x.month || x.key).slice(4, 6), x => Number(x.commonStats?.monthMileage || 0), 14, ' km')}</div>
      ${cards.length ? `<div class="record-cards">${cards.join('')}</div>` : empty('暂无月度统计，请先同步')}`;
    bindBars(c);
    $$('.extreme-card', c).forEach(el => el.onclick = async () => {
      const date = el.dataset.date || '';
      state.selectedTripId = el.dataset.trip || '';
      state.tripFilter = 'all';
      if (/^\d{4}-\d{2}-\d{2}$/.test(date)) state.tripDate = { y: date.slice(0, 4), m: date.slice(5, 7), d: date };
      state.view = 'trips';
      await render();
    });
    return;
  }

  if (v === 'status') {
    const gearMap = { 0: 'P', 1: 'R', 2: 'N', 3: 'D' };
    const gearText = st.gear == null ? '—' : (gearMap[st.gear] ?? String(st.gear));
    const onOff = val => val == null ? '—' : (Number(val) ? '开启' : '关闭');
    const lockText = st.lock == null ? '—' : st.lock === 1 ? '已解锁' : st.lock === 2 ? '已锁定' : `状态 ${st.lock}`;
    const lockTone = st.lock === 2 ? 'ok' : st.lock === 1 ? 'warn' : '';
    const trunkText = st.trunk == null ? '—' : st.trunk === 0 ? '关闭' : st.trunk === 6 ? '开启' : st.trunk === 2 ? '正在关闭' : st.trunk === 5 ? '正在开启' : `状态 ${st.trunk}`;
    const trunkTone = st.trunk === 0 ? '' : st.trunk === 6 ? 'warn' : '';
    const winText = val => val == null ? '—' : Number(val) === 0 ? '关闭' : `开启 ${num(val, 0)}%`;
    const winTone = val => val == null ? '' : (Number(val) === 0 ? '' : 'warn');
    const tire = st.tireKpa || {};
    const tireCard = (label, val) => infoCard(label, val == null ? '—' : num(val, 0), { unit: val == null ? '' : 'kPa', stat: true, tone: val != null && val < 230 ? 'warn' : '' });
    const bootTone = Number(st.remoteStart) ? 'warn' : '';
    const groups = [
      { title: '电量与续航', meta: st.timestamp ? `数据时间 ${dt(st.timestamp)}` : '', items: [
        infoCard('剩余电量', st.batteryLevel != null ? num(st.batteryLevel, 0) : '—', { unit: '%', stat: true, tone: 'data' }),
        infoCard('预估续航', st.remainingRange != null ? num(st.remainingRange, 0) : '—', { unit: 'km', stat: true }),
        infoCard('累计里程', st.totalMileage != null ? num(st.totalMileage, 0) : '—', { unit: 'km', stat: true }),
        infoCard('当前车速', st.speed != null ? num(st.speed, 0) : '—', { unit: 'km/h', stat: true }),
        infoCard('档位', gearText, { stat: true }),
      ] },
      { title: '空调与座舱', items: [
        infoCard('车内温度', st.inTemp != null ? num(st.inTemp, 0) : '—', { unit: '°C', stat: true }),
        infoCard('目标温度', st.targetTemp != null ? num(st.targetTemp, 0) : '—', { unit: '°C', stat: true }),
        infoCard('空调', onOff(st.acOn), { tone: Number(st.acOn) ? 'ok' : '' }),
        infoCard('空调除霜', onOff(st.defrost), { tone: Number(st.defrost) ? 'ok' : '' }),
        infoCard('极速制冷', onOff(st.maxCool), { tone: Number(st.maxCool) ? 'ok' : '' }),
        infoCard('极速制热', onOff(st.maxHeat), { tone: Number(st.maxHeat) ? 'ok' : '' }),
      ] },
      { title: '车门与车窗', items: [
        infoCard('车门锁', lockText, { tone: lockTone }),
        infoCard('电动后备箱', trunkText, { tone: trunkTone }),
        infoCard('主驾车窗', winText(st.windows?.fl), { tone: winTone(st.windows?.fl) }),
        infoCard('副驾车窗', winText(st.windows?.fr), { tone: winTone(st.windows?.fr) }),
        infoCard('左后车窗', winText(st.windows?.rl), { tone: winTone(st.windows?.rl) }),
        infoCard('右后车窗', winText(st.windows?.rr), { tone: winTone(st.windows?.rr) }),
      ] },
      { title: '胎压', items: [
        tireCard('主驾胎压', tire.fl), tireCard('副驾胎压', tire.fr), tireCard('左后胎压', tire.rl), tireCard('右后胎压', tire.rr),
      ] },
      { title: '车辆状态', items: [
        infoCard('远程启动', st.remoteStart == null ? '—' : Number(st.remoteStart) ? '已启动' : '未启动', { tone: bootTone }),
        infoCard('上次远程启动', st.lastRemoteStart ? fmtSync(st.lastRemoteStart) : '—'),
      ] },
    ];
    c.innerHTML = groups.map(g => `<div class="card"><div class="card-head"><h3>${esc(g.title)}</h3>${g.meta ? `<span class="card-meta">${esc(g.meta)}</span>` : ''}</div><div class="info-grid">${g.items.join('')}</div></div>`).join('')
      + '<p class="note page-note">字段来自 refreshResults 的 iids 数组，每次同步刷新一次；仅展示含义已确认且有值的状态。</p>';
    return;
  }

  if (v === 'settings') {
    const [, s, a] = await Promise.all([
      loadRecords(state.source || ''),
      api('/api/auth/status'),
      api('/api/account').catch(() => ({})),
    ]);
    if (seq !== renderSeq) return;
    const lastSync = fmtSync(s.cursor?.lastOk || s.cursor?.lastRun);
    const totalRecords = (V.counts || []).reduce((n, x) => n + Number(x.n || 0), 0);
    const countTags = (V.counts || []).map(x => `<span class="tag"><span>${esc(x.source)}</span><b>${esc(x.n)}</b></span>`).join('');
    const opts = ['', ...new Set(state.records.map(r => r.source))].map(x => `<option value="${esc(x)}" ${state.source === x ? 'selected' : ''}>${esc(x || '全部接口')}</option>`).join('');
    c.innerHTML = `
      <div class="grid2 settings-grid">
        <div class="card"><h3>小米账号绑定</h3>
          <div class="info-grid">
            ${infoCard('绑定状态', s.bound ? '已绑定' : '未绑定', { tone: s.bound ? 'ok' : 'warn' })}
            ${infoCard('账号 userId', s.bound ? s.userId : '—')}
            ${infoCard('当前设备号', (s.deviceId || '').length > 14 ? s.deviceId.slice(0, 10) + '…' + s.deviceId.slice(-6) : (s.deviceId || '—'))}
            ${infoCard('请求配置', s.apiProfile === 'android' ? 'Android App' : '网页版最小')}
          </div>
          <p class="muted">${s.bound ? '凭据加密存储于 D1，不进 git；其他端重新扫码可能顶替登录态，失效时在此重新绑定。' : '尚未绑定。使用小米手机上的小米汽车 App 扫码，凭据加密存储，不进 git。'}</p>
          <div class="toolbar"><button id="qrBtn" class="btn primary">生成登录二维码</button><button id="logoutBtn" class="btn ghost">退出登录</button></div>
          <div id="qrArea"></div>
          <div class="identity-box">
            <h4>登录设备身份（非扫码手动配置）</h4>
            <p class="note">扫码成功后会列出账号常用设备，可选用当前登录小米汽车 App 的那台手机；其下两项用于非扫码方式（如抓包 serviceLoginTicketAuth）：需同时填写 deviceId 与 EUI。两项都留空并保存可清除手动配置，沿用上次设备号。</p>
            <div class="identity-grid">
              <label>deviceId<input id="manualDev" type="text" value="${esc(s.manualDeviceId || '')}" placeholder="an_... 或抓包获取的设备号" autocomplete="off" /></label>
              <label>EUI<input id="manualEui" type="text" value="${esc(s.manualEui || '')}" placeholder="请求头中的 EUI" autocomplete="off" /></label>
            </div>
            <div class="toolbar"><button id="manualSave" class="btn">保存并应用</button><button id="manualClear" class="btn ghost">清除手动配置</button></div>
            <p id="manualMsg" class="note"></p>
          </div>
        </div>
        <div class="card"><h3>同步状态</h3>
          <div class="info-grid">
            ${infoCard('最后同步', lastSync)}
            ${infoCard('当前阶段', stageLabel(s.cursor?.phase))}
            ${infoCard('原始记录', totalRecords, { unit: '条' })}
            ${infoCard('自动同步', '每小时')}
          </div>
          <div class="tag-row">${countTags || '<span class="muted">暂无原始记录</span>'}</div>
          <details class="cursor-detail"><summary>同步游标详情</summary><pre class="json">${esc(JSON.stringify(s.cursor || {}, null, 2))}</pre></details>
          <p class="note">Cron 每小时自动推进，按主键去重补拉缺失历史。${s.cursor?.lastError ? '上次异常：' + esc(s.cursor.lastError) : ''}</p>
        </div>
      </div>
      <div class="card"><h3>备份与导入</h3>
        <p class="muted">导出与安卓版米车助手兼容的原始格式 JSON 并压缩为 zip；填写密码后使用 AES-256 加密（留空仅压缩不加密）。导入支持加密 zip、普通 zip 与旧版 JSON，按 (source, biz_key) 幂等合并，不删除现有数据。</p>
        <div class="toolbar backup-bar">
          <input id="exportPwd" type="password" placeholder="导出密码（可选，AES-256 加密）" autocomplete="new-password" />
          <button id="exportZipBtn" class="btn primary">导出备份（zip）</button>
          <button id="importBtn" class="btn">导入备份</button>
          <button id="exportJsonBtn" class="btn ghost">仅导出 JSON</button>
          <input id="importFile" type="file" accept=".zip,.json,application/zip,application/json" class="hidden" />
        </div>
        <p id="backupMsg" class="note">${esc(state.backupMsg || '')}</p>
      </div>
      <div class="card"><h3>原始记录浏览器（小米原格式）</h3>
        <div class="toolbar"><select id="srcSel">${opts}</select><span class="hint">当前显示 ${state.records.length} 条</span></div>
        <div class="table-wrap table-scroll"><table class="record-table"><colgroup><col style="width:20%"><col style="width:27%"><col style="width:12%"><col style="width:41%"></colgroup><thead><tr><th>接口</th><th>主键</th><th>日期</th><th>原始 JSON</th></tr></thead><tbody>${state.records.slice(0, 60).map(r => `<tr><td>${esc(r.source)}</td><td>${esc(r.biz_key)}</td><td>${esc(r.occurred_on || '-')}</td><td><div class="raw">${esc(r.raw_json.slice(0, 220))}${r.raw_json.length > 220 ? '…' : ''}</div></td></tr>`).join('')}</tbody></table></div>
      </div>
      <div class="grid2 settings-grid">
      <div class="card"><h3>地图与展示设置</h3>
        <div class="kv">
          <div><span>界面主题</span><button id="themeToggle" class="btn">${currentTheme() === 'dark' ? '深色（点击切换浅色）' : '浅色（点击切换深色）'}</button></div>
          <div><span>显示地图</span><button id="mapToggle" class="btn ${state.config.mapEnabled ? 'primary' : ''}">${state.config.mapEnabled ? '已开启（点击关闭）' : '已关闭（点击开启）'}</button></div>
          <div><span>行程轨迹回放</span><button id="replayToggle" class="btn ${state.config.replayEnabled ? 'primary' : ''}">${state.config.replayEnabled ? '已开启（点击关闭）' : '已关闭（点击开启）'}</button></div>
          <div><span>地图服务</span><b>${state.config.amapKeyConfigured ? '高德 Key 已配置（可选 JS API）' : '免 Key 高德瓦片'}</b></div>
          <div><span>当前引擎</span><b>${esc(state.map?.engine || (state.config.mapProvider === 'amap' && state.config.amapKeyConfigured ? '高德地图 JS API' : '免 Key 高德瓦片'))}</b></div>
        </div>
        <div class="toolbar"><select id="mapProvider">
          <option value="tiles" ${state.config.mapProvider !== 'amap' ? 'selected' : ''}>免 Key 高德瓦片（默认，无需密钥）</option>
          <option value="amap" ${state.config.mapProvider === 'amap' ? 'selected' : ''}>高德官方 JS API（需 Secret Key）</option>
        </select><button id="mapProviderSave" class="btn">保存引擎</button></div>
        <p class="note">高德 Key 与安全密钥仅存 Cloudflare Worker Secret（AMAP_KEY / AMAP_SECURITY_CODE），不入库；关闭地图则行程与足迹页不显示地图。轨迹回放需同时启用高德官方 JS API 引擎。</p>
        <p id="mapMsg" class="err"></p>
      </div>
      <div class="card"><h3>修改管理账号</h3>
        <form id="pwdForm" class="form">
          <label>当前用户名<input id="curUser" type="text" required autocomplete="username" value="${esc(a.username || 'admin')}" /></label>
          <label>当前密码<input id="oldPwd" type="password" required autocomplete="current-password" /></label>
          <label>新用户名（可选，留空不改）<input id="newUser" type="text" autocomplete="username" placeholder="3~32 位字母/数字/_.-" /></label>
          <label>新密码（至少 6 位）<input id="newPwd" type="password" required minlength="6" autocomplete="new-password" /></label>
          <label>确认新密码<input id="newPwd2" type="password" required minlength="6" autocomplete="new-password" /></label>
          <button class="btn primary" type="submit">保存并重新登录</button>
        </form>
        <p class="note">忘记密码：用 Cloudflare API Token 运行 <code>scripts/reset-password.sh</code> 重置，无需旧密码。</p>
        <p id="pwdMsg" class="err"></p>
      </div>
      </div>`;
    $('#themeToggle').onclick = async () => {
      applyTheme(currentTheme() === 'dark' ? 'light' : 'dark');
      await render();
    };
    $('#logoutBtn').onclick = async () => {
      try { await api('/api/logout', { method: 'POST' }); } catch { /* ignore */ }
      showLogin();
    };
    $('#manualSave').onclick = async () => {
      const msg = $('#manualMsg');
      if (msg) msg.textContent = '';
      const deviceId = ($('#manualDev')?.value || '').trim();
      const eui = ($('#manualEui')?.value || '').trim();
      if (!deviceId && !eui) {
        if (msg) msg.textContent = '两项均留空；如需清除手动配置请点击「清除手动配置」';
        return;
      }
      if (!deviceId || !eui) {
        if (msg) msg.textContent = '非扫码手动配置需同时填写 deviceId 与 EUI；留空请清空两项';
        return;
      }
      try {
        const r = await api('/api/auth/manual-identity', { method: 'POST', body: JSON.stringify({ deviceId, eui }) });
        if (r.bindError) toast('配置已保存，但续期失败：' + r.bindError);
        else toast(r.bound ? '已切换设备身份并续期' : '手动配置已保存，下次扫码生效');
        await loadViews();
        await render();
      } catch (e) { if (msg) msg.textContent = e.message; }
    };
    $('#manualClear').onclick = async () => {
      try {
        await api('/api/auth/manual-identity', { method: 'POST', body: JSON.stringify({ deviceId: '', eui: '' }) });
        toast('已清除手动配置，沿用上次设备号');
        await loadViews();
        await render();
      } catch (e) { const msg = $('#manualMsg'); if (msg) msg.textContent = e.message; }
    };
    $('#mapToggle').onclick = async () => {
      try {
        const r = await api('/api/settings', { method: 'POST', body: JSON.stringify({ mapEnabled: !state.config.mapEnabled }) });
        state.config.mapEnabled = r.mapEnabled;
        destroyMap();
        toast(r.mapEnabled ? '地图已开启' : '地图已关闭');
        await render();
      } catch (e) { $('#mapMsg').textContent = e.message; }
    };
    $('#replayToggle').onclick = async () => {
      $('#mapMsg').textContent = '';
      if (!state.config.amapKeyConfigured || state.config.mapProvider !== 'amap') {
        $('#mapMsg').textContent = '需先配置高德 Key 并保存为「高德官方 JS API」引擎'; return;
      }
      try {
        const r = await api('/api/settings', { method: 'POST', body: JSON.stringify({ replayEnabled: !state.config.replayEnabled }) });
        state.config.replayEnabled = r.replayEnabled;
        toast(r.replayEnabled ? '轨迹回放已开启' : '轨迹回放已关闭');
        await render();
      } catch (e) { $('#mapMsg').textContent = e.message; }
    };
    $('#mapProviderSave').onclick = async () => {
      try {
        const provider = $('#mapProvider').value;
        if (provider === 'amap' && !state.config.amapKeyConfigured) { $('#mapMsg').textContent = '未配置 AMAP_KEY Secret，将使用免 Key 瓦片'; }
        await api('/api/settings', { method: 'POST', body: JSON.stringify({ mapProvider: provider }) });
        state.config.mapProvider = provider;
        destroyMap();
        toast('地图引擎已切换');
        await render();
      } catch (e) { $('#mapMsg').textContent = e.message; }
    };
    $('#exportJsonBtn').onclick = () => { location.href = '/api/export'; };
    $('#exportZipBtn').onclick = exportBackupZip;
    $('#importBtn').onclick = () => {
      state.backupMsg = '';
      const msg = $('#backupMsg'); if (msg) msg.textContent = '';
      $('#importFile').click();
    };
    $('#importFile').onchange = async e => {
      const file = e.target.files && e.target.files[0];
      e.target.value = '';
      if (!file) return;
      await importBackupFile(file);
    };
    $('#qrBtn').onclick = startQrLogin;
    $('#srcSel').onchange = async e => { state.source = e.target.value; await render(); };
    $('#pwdForm').onsubmit = async e => {
      e.preventDefault();
      const msg = $('#pwdMsg'); msg.textContent = '';
      if ($('#newPwd').value !== $('#newPwd2').value) { msg.textContent = '两次输入的新密码不一致'; return; }
      try {
        await api('/api/password', { method: 'POST', body: JSON.stringify({
          username: $('#curUser').value,
          newUsername: $('#newUser').value.trim() || undefined,
          oldPassword: $('#oldPwd').value,
          newPassword: $('#newPwd').value,
        }) });
        toast('账号已更新，请用新凭据登录');
        $('#user').value = $('#newUser').value.trim() || $('#curUser').value;
        showLogin();
      } catch (err) { msg.textContent = err.message; }
    };
    return;
  }
}

async function loadRecords(source = '') {
  const d = await api(`/api/records?source=${encodeURIComponent(source)}&limit=60`);
  state.records = d.rows || []; state.source = source;
}

let qrSeq = 0;
const maskDeviceId = id => {
  const s = String(id || '');
  return s.length > 14 ? `${s.slice(0, 10)}…${s.slice(-6)}` : s;
};
function closeDeviceDialog() {
  const d = $('#deviceDialog');
  if (d) d.classList.add('hidden');
}
function openDeviceDialog(info) {
  const dialog = $('#deviceDialog');
  const list = $('#deviceList');
  const hint = $('#deviceHint');
  const err = $('#deviceErr');
  const manual = $('#manualDeviceInput');
  if (!dialog || !list) return;
  err.textContent = '';
  manual.value = info.manualDeviceId || '';
  dialog.dataset.pending = info.pendingDeviceId || '';
  const devices = Array.isArray(info.devices) ? info.devices : [];
  list.innerHTML = devices.length ? devices.map(d => {
    const current = d.deviceId === info.pendingDeviceId;
    return `<button type="button" class="device-option${current ? ' current' : ''}" data-dev="${esc(d.deviceId)}">
      <span class="dev-name">${esc(d.name || '未知设备')}${d.online ? ' · 在线' : ''}${current ? ' <span class="dev-tag">本次扫码</span>' : ''}</span>
      <span class="dev-meta">deviceId: ${esc(maskDeviceId(d.deviceId))} (${esc(String(d.deviceId).length)})${d.model && d.model !== d.name ? ' · ' + esc(d.model) : ''}</span>
    </button>`;
  }).join('') : '<p class="muted">未获取到账号常用设备，可手动填写 deviceId，或沿用上次设备号。</p>';
  hint.textContent = `留空沿用上次设备号：${maskDeviceId(info.lastDeviceId || info.pendingDeviceId) || '首次使用自动生成'}`;
  dialog.classList.remove('hidden');
  $$('.device-option', list).forEach(b => b.onclick = () => confirmDeviceIdentity(b.dataset.dev));
}
async function confirmDeviceIdentity(deviceId) {
  const dialog = $('#deviceDialog');
  const err = $('#deviceErr');
  if (!dialog) return;
  if (err) err.textContent = '';
  const btns = $$('button', dialog);
  btns.forEach(b => b.disabled = true);
  try {
    await api('/api/auth/confirm-device', { method: 'POST', body: JSON.stringify({ deviceId: deviceId || '' }) });
    closeDeviceDialog();
    toast(deviceId ? '已按所选设备绑定，开始同步' : '已沿用上次设备绑定，开始同步');
    await loadViews();
    await render();
    doSync();
  } catch (e) {
    if (err) err.textContent = e.message;
  } finally {
    btns.forEach(b => b.disabled = false);
  }
}
async function cancelDeviceIdentity() {
  try { await api('/api/auth/cancel', { method: 'POST' }); } catch { /* ignore */ }
  closeDeviceDialog();
  toast('已取消绑定');
}

async function startQrLogin() {
  const area = $('#qrArea');
  if (!area) return;
  const seq = ++qrSeq;
  area.innerHTML = '<p class="muted">正在获取二维码…</p>';
  try {
    const q = await api('/api/auth/qr-init', { method: 'POST' });
    if (seq !== qrSeq || !$('#qrArea')) return;
    area.innerHTML = `<div class="qr-box"><img src="${esc(q.qr)}" alt="小米登录二维码" /><p class="muted">用小米汽车 App 扫码 · ${q.timeout}s</p><a class="btn" href="${esc(q.loginUrl)}" target="_blank" rel="noopener">无法扫码？打开登录链接</a></div>`;
    const deadline = Date.now() + q.timeout * 1000;
    const poll = async () => {
      if (seq !== qrSeq) return;
      if (Date.now() > deadline) { const a = $('#qrArea'); if (a) a.innerHTML += '<p class="err">二维码已过期</p>'; return; }
      try {
        const r = await api('/api/auth/qr-poll', { method: 'POST' });
        if (seq !== qrSeq) return;
        if (r.scanned) { openDeviceDialog(r); return; }
      } catch (e) { const a = $('#qrArea'); if (a) a.innerHTML += `<p class="err">${esc(e.message)}</p>`; return; }
      setTimeout(poll, 3000);
    };
    setTimeout(poll, 2500);
  } catch (e) { area.innerHTML = `<p class="err">${esc(e.message)}</p>`; }
}

function backupStatus(text) {
  state.backupMsg = text;
  const msg = $('#backupMsg');
  if (msg) msg.textContent = text;
}

function isZipBytes(bytes) {
  return bytes.length >= 4 && bytes[0] === 0x50 && bytes[1] === 0x4b && [3, 5, 7].includes(bytes[2]);
}

// 读取备份文本：兼容旧版纯 JSON、普通 zip 与 AES 加密 zip（密码错误/缺失抛 code=PASSWORD）
async function readBackupText(file, password) {
  const head = new Uint8Array(await file.slice(0, 4).arrayBuffer());
  if (!file.size) throw new Error('备份文件为空');
  if (!isZipBytes(head)) {
    const text = await file.text();
    if (!text.trim()) throw new Error('备份文件为空');
    return text;
  }
  if (!globalThis.zip) throw new Error('压缩组件未加载，请刷新页面后重试');
  const zr = new zip.ZipReader(new zip.BlobReader(file), password ? { password } : {});
  try {
    const entries = await zr.getEntries();
    const files = entries.filter(e => !e.directory);
    if (!files.length) throw new Error('压缩包内没有备份文件');
    const entry = files.find(e => /\.json$/i.test(e.filename)) || files[0];
    try {
      return await entry.getData(new zip.TextWriter());
    } catch (e) {
      const m = String(e?.message || e);
      if (/password|encrypt|decrypt/i.test(m)) {
        const err = new Error('PASSWORD');
        err.code = 'PASSWORD';
        throw err;
      }
      throw new Error('解压失败：' + m);
    }
  } catch (e) {
    if (e.code === 'PASSWORD') throw e;
    if (/password|encrypt|decrypt/i.test(String(e?.message || e))) {
      const err = new Error('PASSWORD');
      err.code = 'PASSWORD';
      throw err;
    }
    throw e;
  } finally {
    try { await zr.close(); } catch { /* ignore */ }
  }
}

async function exportBackupZip() {
  const btn = $('#exportZipBtn');
  if (!btn) return;
  const pwd = ($('#exportPwd')?.value || '').trim();
  const old = btn.textContent;
  btn.disabled = true;
  btn.textContent = pwd ? '加密压缩中…' : '压缩中…';
  backupStatus('');
  try {
    if (!globalThis.zip) throw new Error('压缩组件未加载，请刷新页面后重试');
    const r = await fetch('/api/export', { credentials: 'same-origin' });
    if (!r.ok) throw new Error('导出数据失败 HTTP ' + r.status);
    const text = await r.text();
    const writer = new zip.ZipWriter(new zip.BlobWriter('application/zip'));
    await writer.add(
      'micar-backup.json',
      new zip.TextReader(text),
      pwd ? { password: pwd, encryptionStrength: 3 } : {}
    );
    const blob = await writer.close();
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = `xiaomiev-cf-backup-${nowCST().replace(/-/g, '')}.zip`;
    document.body.appendChild(a);
    a.click();
    a.remove();
    setTimeout(() => URL.revokeObjectURL(url), 10000);
    let n = 0;
    try { n = JSON.parse(text).records?.length || 0; } catch { /* ignore */ }
    backupStatus(pwd
      ? `已导出 ${n} 条原始记录（AES-256 加密，请牢记解压密码）`
      : `已导出 ${n} 条原始记录（未加密）`);
    toast(pwd ? '加密备份已导出' : '备份已导出');
  } catch (e) {
    backupStatus('导出失败：' + (e.message || e));
  } finally {
    btn.disabled = false;
    btn.textContent = old;
  }
}

async function importBackupFile(file) {
  const btn = $('#importBtn');
  if (btn) btn.disabled = true;
  backupStatus(`正在读取 ${file.name}…`);
  try {
    let pwd = '';
    let text = null;
    for (let attempt = 0; attempt < 3; attempt++) {
      try {
        text = await readBackupText(file, pwd);
        break;
      } catch (e) {
        if (e.code === 'PASSWORD') {
          const input = prompt(attempt === 0 ? '该备份压缩包已加密，请输入解压密码' : '解压密码错误，请重新输入');
          if (input == null) { backupStatus('已取消导入'); return; }
          pwd = input;
          continue;
        }
        throw e;
      }
    }
    if (text == null) throw new Error('解压密码错误，导入已取消');
    let data;
    try { data = JSON.parse(text); } catch { throw new Error('备份文件不是有效的 JSON'); }
    const records = Array.isArray(data) ? data : (Array.isArray(data.records) ? data.records : null);
    if (!records || !records.length) throw new Error('未找到 records 记录数组');
    let imported = 0, skipped = 0, vehicles = 0;
    const CHUNK = 300;
    for (let i = 0; i < records.length; i += CHUNK) {
      backupStatus(`正在导入 ${Math.min(i + CHUNK, records.length)}/${records.length} 条…`);
      const r = await api('/api/import', {
        method: 'POST',
        body: JSON.stringify({ records: records.slice(i, i + CHUNK) }),
      });
      imported += Number(r.imported || 0);
      skipped += Number(r.skipped || 0);
      vehicles = Number(r.vehicles || vehicles);
    }
    backupStatus(`导入完成：合并 ${imported} 条` + (skipped ? `，跳过 ${skipped} 条` : '') + `，车辆快照 ${vehicles} 辆`);
    toast('备份导入完成');
    await loadViews();
    await render();
  } catch (e) {
    backupStatus('导入失败：' + (e.message || e));
  } finally {
    const b = $('#importBtn');
    if (b) b.disabled = false;
  }
}

async function doSync() {
  const btn = $('#syncBtn');
  if (!btn || state.syncing) return;
  state.syncing = true;
  btn.disabled = true;
  btn.classList.add('spinning');
  updateTopSubtitle();
  try {
    await api('/api/sync', { method: 'POST' });
    toast('已推进一批同步');
    await loadViews();
    await render();
  } catch (e) {
    toast('同步失败：' + e.message);
  } finally {
    state.syncing = false;
    btn.disabled = false;
    btn.classList.remove('spinning');
    updateTopSubtitle();
  }
}

async function boot() {
  $('#loginForm').onsubmit = async e => {
    e.preventDefault();
    $('#loginErr').textContent = '';
    try { await api('/api/login', { method: 'POST', body: JSON.stringify({ username: $('#user').value.trim(), password: $('#pwd').value }) }); await enter(); }
    catch (err) { $('#loginErr').textContent = err.message; }
  };
  $('#syncBtn').onclick = doSync;
  $('#settingsBtn').onclick = async () => {
    if (state.view === 'settings') return;
    state.settingsReturn = state.view === 'footprint' ? 'trips' : state.view;
    state.view = 'settings';
    await render();
  };
  $('#backBtn').onclick = async () => {
    state.view = state.settingsReturn || 'dashboard';
    await render();
  };
  $$('#bottomNav button').forEach(b => b.onclick = async () => {
    if (state.view === b.dataset.view) return;
    state.view = b.dataset.view;
    await render();
  });
  $('#deviceSkip').onclick = () => confirmDeviceIdentity('');
  $('#deviceManual').onclick = () => confirmDeviceIdentity(($('#manualDeviceInput')?.value || '').trim());
  $('#deviceCancel').onclick = cancelDeviceIdentity;
  $('#deviceDialog').onclick = e => { if (e.target === $('#deviceDialog')) cancelDeviceIdentity(); };
  document.addEventListener('keydown', e => { if (e.key === 'Escape' && !$('#deviceDialog').classList.contains('hidden')) cancelDeviceIdentity(); });
  let resizeT = 0;
  window.addEventListener('resize', () => {
    clearTimeout(resizeT);
    resizeT = setTimeout(() => {
      if (state.view === 'dashboard' && state.views?.mileage && $('#mileageChart')) drawMileageChart(state.views.mileage);
    }, 140);
  });
  applyTheme(localStorage.getItem('evv_theme') || currentTheme(), false);
  const s = await api('/api/session');
  if (s.ok) await enter(); else showLogin();
}
async function enter() {
  showApp();
  await loadViews();
  await render();
}
boot().catch(e => toast(e.message));
