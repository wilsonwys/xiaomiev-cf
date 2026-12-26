// xiaomiev-cf · Cloudflare Worker 入口
import { qrInit, qrPoll, fetchDeviceList, bindDeviceIdentity } from './xiaomi.js';
import {
  loadAuth, saveAuth, savePendingAuth, loadPendingAuth, clearPendingAuth,
  getState, setState, rebuildVehicles,
} from './store.js';
import { syncStep } from './sync.js';
import { signSession, verifySession, sha256Hex } from './crypto.js';

const SESSION_COOKIE = 'evv_session';
const json = (obj, status = 200) => new Response(JSON.stringify(obj), {
  status, headers: { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' },
});
const err = (msg, status = 400) => json({ error: String(msg) }, status);

async function authed(request, env) {
  const cookie = request.headers.get('Cookie') || '';
  const m = cookie.match(new RegExp(`${SESSION_COOKIE}=([^;]+)`));
  return verifySession(env.AUTH_SECRET, m?.[1] || '');
}

const clearCookie = () => `${SESSION_COOKIE}=; HttpOnly; Secure; SameSite=Lax; Path=/; Max-Age=0`;
const setCookie = token => `${SESSION_COOKIE}=${token}; HttpOnly; Secure; SameSite=Lax; Path=/; Max-Age=604800`;

// 管理账号：用户名来自 D1 settings.admin_username 或 Secret ADMIN_USERNAME（默认 admin）
// 密码摘要 = SHA256(AUTH_SECRET + ':' + 用户名 + ':' + 明文)，永不存明文
// 兼容 v0.4~v0.5 旧摘要 SHA256(AUTH_SECRET + ':' + 明文) 与初始 Secret 密码
async function getAdminUser(env) {
  const row = await env.DB.prepare("SELECT value FROM settings WHERE key='admin_username'").first();
  return row?.value || env.ADMIN_USERNAME || 'admin';
}

async function checkCredentials(env, username, pwd) {
  const u = String(username ?? 'admin').trim();
  const p = String(pwd ?? '');
  if (!u || !p) return false;
  if (u !== (await getAdminUser(env))) return false;
  const row = await env.DB.prepare("SELECT value FROM settings WHERE key='password_hash'").first();
  if (row?.value) {
    if ((await sha256Hex(env.AUTH_SECRET + ':' + u + ':' + p)) === row.value) return true;
    return (await sha256Hex(env.AUTH_SECRET + ':' + p)) === row.value; // 旧格式兼容
  }
  return (await sha256Hex(env.AUTH_SECRET + ':' + p)) === await sha256Hex(env.AUTH_SECRET + ':' + (env.ADMIN_PASSWORD || ''));
}

async function handleApi(request, env, url) {
  const path = url.pathname;

  // 管理登录（用户名 + 密码；仅传 password 时用户名默认 admin，兼容旧客户端）
  if (path === '/api/login' && request.method === 'POST') {
    const { username, password } = await request.json().catch(() => ({}));
    if (!env.AUTH_SECRET || !(await checkCredentials(env, username ?? 'admin', password))) return err('用户名或密码错误', 401);
    const token = await signSession(env.AUTH_SECRET);
    return new Response(JSON.stringify({ ok: true, username: await getAdminUser(env) }), {
      headers: { 'Content-Type': 'application/json', 'Set-Cookie': setCookie(token) },
    });
  }
  if (path === '/api/logout') {
    return new Response(JSON.stringify({ ok: true }), { headers: { 'Set-Cookie': clearCookie() } });
  }
  if (path === '/api/session') return json({ ok: await authed(request, env) });
  if (!(await authed(request, env))) return err('未登录', 401);

  // 查看当前管理账号
  if (path === '/api/account') return json({ username: await getAdminUser(env) });

  // 地图与展示配置：Key 仅来自 Worker Secret，绝不入库；未配置时前端降级免 Key 瓦片
  if (path === '/api/config') {
    const [en, prov, rep] = await Promise.all([
      env.DB.prepare("SELECT value FROM settings WHERE key='map_enabled'").first(),
      env.DB.prepare("SELECT value FROM settings WHERE key='map_provider'").first(),
      env.DB.prepare("SELECT value FROM settings WHERE key='replay_enabled'").first(),
    ]);
    return json({
      mapEnabled: en ? en.value !== '0' : true,
      mapProvider: prov?.value === 'amap' ? 'amap' : 'tiles',
      replayEnabled: !!rep && rep.value === '1',
      amapKeyConfigured: !!env.AMAP_KEY,
      amapKey: env.AMAP_KEY || '',
      amapSecurityCode: env.AMAP_SECURITY_CODE || '',
    });
  }
  if (path === '/api/settings' && request.method === 'POST') {
    const { mapEnabled, mapProvider, replayEnabled } = await request.json().catch(() => ({}));
    const ts = new Date().toISOString();
    const items = [];
    if (mapEnabled !== undefined) items.push(['map_enabled', mapEnabled ? '1' : '0']);
    if (mapProvider !== undefined) items.push(['map_provider', mapProvider === 'amap' ? 'amap' : 'tiles']);
    if (replayEnabled !== undefined) items.push(['replay_enabled', replayEnabled ? '1' : '0']);
    const stmt = env.DB.prepare(
      "INSERT INTO settings (key, value, updated_at) VALUES (?, ?, ?) ON CONFLICT(key) DO UPDATE SET value=excluded.value, updated_at=excluded.updated_at"
    );
    for (const [k, v] of items) await stmt.bind(k, v, ts).run();
    return json({ ok: true, mapEnabled: mapEnabled !== undefined ? !!mapEnabled : undefined, mapProvider,
      replayEnabled: replayEnabled !== undefined ? !!replayEnabled : undefined });
  }

  // 行程之最：全部由已入库的 trip/detail 即时计算（SQL 只取所需字段，避免整包解析）
  if (path === '/api/extremes') {
    const r = await env.DB.prepare(
      `SELECT biz_key AS tripId,
        json_extract(raw_json,'$.tripStartTime') AS start,
        json_extract(raw_json,'$.tripEndTime') AS end,
        CAST(json_extract(raw_json,'$.drivingMileage') AS REAL) AS mileage,
        CAST(json_extract(raw_json,'$.drivingDuration') AS REAL) AS duration,
        CAST(json_extract(raw_json,'$.avgSpeed') AS REAL) AS avgSpeed,
        CAST(json_extract(raw_json,'$.maxSpeed') AS REAL) AS maxSpeed,
        CAST(json_extract(raw_json,'$.tripEnergyConsumption') AS REAL) AS energy,
        json_extract(raw_json,'$.drivingPerformance') AS perf,
        json_extract(raw_json,'$.tripStartLocation') AS startLoc,
        json_extract(raw_json,'$.tripEndLocation') AS endLoc
       FROM raw_records WHERE source='trip/detail'`
    ).all();
    const parseScores = raw => {
      if (!raw) return [];
      try {
        const arr = JSON.parse(raw);
        if (!Array.isArray(arr)) return [];
        return arr.map(p => ({ item: String(p?.item ?? ''), score: Number(p?.score) }))
          .filter(p => p.item && Number.isFinite(p.score));
      } catch { return []; }
    };
    const rows = (r.results || []).map(x => ({
      ...x, start: String(x.start || ''), end: String(x.end || ''), scores: parseScores(x.perf),
    })).filter(x => /^\d{4}-\d{2}-\d{2} \d{2}:\d{2}/.test(x.start) && /^\d{4}-\d{2}-\d{2} \d{2}:\d{2}/.test(x.end));
    const meta = x => ({
      tripId: x.tripId, date: x.start.slice(0, 10), start: x.start.slice(11, 16), end: x.end.slice(11, 16),
      from: x.startLoc || '', to: x.endLoc || '',
    });
    const extreme = (list, score, max = true) => list.reduce((best, x) => {
      if (!best) return x;
      return (max ? score(x) > score(best) : score(x) < score(best)) ? x : best;
    }, null);
    const km = x => Number(x.mileage) / 1000;
    const min = x => Number(x.duration) / 60000;
    const byMileage = rows.filter(x => Number(x.mileage) > 0);
    const byDuration = rows.filter(x => Number(x.duration) > 0);
    const byAvg = rows.filter(x => Number(x.avgSpeed) > 0 && Number(x.mileage) > 0);
    // 最高车速只统计 ≥10 km 的行程，过滤短途 GPS 瞬时跳变；无符合条件的行程时回退全量
    const byMax = rows.filter(x => Number(x.maxSpeed) > 0 && Number(x.mileage) >= 10000);
    const maxPool = byMax.length ? byMax : rows.filter(x => Number(x.maxSpeed) > 0);
    const byEnergy = rows.filter(x => Number(x.energy) > 0);
    // 百公里电耗 = energy(kWh) / (mileage(m)/1000) * 100；仅统计 ≥1km 的行程
    const byEff = rows.filter(x => Number(x.energy) > 0 && Number(x.mileage) >= 1000);
    const kwhPer100 = x => Number(x.energy) * 100000 / Number(x.mileage);
    const scoreRow = (keyword, max = true) => {
      const pool = rows.filter(x => x.scores.some(s => s.item.includes(keyword)));
      return extreme(pool, x => x.scores.find(s => s.item.includes(keyword))?.score ?? 0, max);
    };
    const scoreValue = (x, keyword) => x.scores.find(s => s.item.includes(keyword))?.score ?? 0;
    const defs = [
      ['longest', '单次最远', extreme(byMileage, km), x => km(x), 1, 'km'],
      ['shortest', '单次最近', extreme(byMileage, km, false), x => km(x), 1, 'km'],
      ['longestTime', '单次最久', extreme(byDuration, min), x => min(x), 0, '分钟'],
      ['shortestTime', '单次最短', extreme(byDuration, min, false), x => min(x), 0, '分钟'],
      ['earliestStart', '最早出发', extreme(rows, x => x.start.slice(11, 19), false), x => x.start.slice(11, 16), null, ''],
      ['latestStart', '最晚出发', extreme(rows, x => x.start.slice(11, 19)), x => x.start.slice(11, 16), null, ''],
      ['earliestEnd', '最早抵达', extreme(rows, x => x.end.slice(11, 19), false), x => x.end.slice(11, 16), null, ''],
      ['latestEnd', '最晚抵达', extreme(rows, x => x.end.slice(11, 19)), x => x.end.slice(11, 16), null, ''],
      ['topSpeed', '最高速度', extreme(maxPool, x => Number(x.maxSpeed)), x => Number(x.maxSpeed), 0, 'km/h'],
      ['fastestAvg', '最快均速', extreme(byAvg, x => Number(x.avgSpeed)), x => Number(x.avgSpeed), 1, 'km/h'],
      ['slowestAvg', '最慢均速', extreme(byAvg, x => Number(x.avgSpeed), false), x => Number(x.avgSpeed), 1, 'km/h'],
      ['maxEnergy', '单次能耗最高', extreme(byEnergy, x => Number(x.energy)), x => Number(x.energy), 1, 'kWh'],
      ['minEnergy', '单次能耗最低', extreme(byEnergy, x => Number(x.energy), false), x => Number(x.energy), 1, 'kWh'],
      ['worstEfficiency', '百公里最费', extreme(byEff, kwhPer100), x => kwhPer100(x), 1, 'kWh/100km'],
      ['bestEfficiency', '百公里最省', extreme(byEff, kwhPer100, false), x => kwhPer100(x), 1, 'kWh/100km'],
      ['bestSafety', '安全最高分', scoreRow('安全'), x => scoreValue(x, '安全'), 0, '分'],
      ['bestEcoScore', '节能最高分', scoreRow('节能'), x => scoreValue(x, '节能'), 0, '分'],
      ['bestSmart', '智能最高分', scoreRow('智能'), x => scoreValue(x, '智能'), 0, '分'],
    ];
    const out = [];
    for (const [key, label, x, valFn, digits, unit] of defs) {
      if (!x) continue;
      const v = valFn(x);
      out.push({ key, label, value: typeof v === 'number' ? Math.round(v * 10) / 10 : v, digits, unit, ...meta(x) });
    }
    return json({ total: rows.length, speedMinKm: 10, items: out });
  }

  // 地理数据：行程详情（含坐标/评分/能耗）+ 轨迹点，供行程地图与足迹地图使用
  if (path === '/api/geo') {
    const tripId = url.searchParams.get('tripId');
    if (tripId) {
      // 单条行程精准按主键读取，避免全表解析全部行程详情与轨迹
      const [d, t] = await Promise.all([
        env.DB.prepare('SELECT raw_json FROM raw_records WHERE source=? AND biz_key=? LIMIT 1').bind('trip/detail', tripId).first(),
        env.DB.prepare('SELECT raw_json FROM raw_records WHERE source=? AND biz_key=? LIMIT 1').bind('trip/track', tripId).first(),
      ]);
      return json({ tripId, detail: d ? JSON.parse(d.raw_json) : null, track: (t ? JSON.parse(t.raw_json) : null)?.locationTrack || [] });
    }
    const take = async (source, limit = 4000) => {
      const r = await env.DB.prepare(
        'SELECT biz_key, raw_json FROM raw_records WHERE source=? ORDER BY occurred_on DESC, id DESC LIMIT ?'
      ).bind(source, limit).all();
      return (r.results || []).map(x => ({ key: x.biz_key, data: JSON.parse(x.raw_json) }));
    };
    const [details, tracks] = await Promise.all([take('trip/detail'), take('trip/track')]);
    // 足迹总览对轨迹点抽稀（保留首尾），控制响应体积
    const slim = (pts, step = 4) => {
      if (!Array.isArray(pts)) return [];
      const arr = pts.filter(p => p && p.longitude != null && p.latitude != null);
      if (arr.length <= 8) return arr.map(p => [Number(p.longitude), Number(p.latitude)]);
      const out = [];
      for (let i = 0; i < arr.length; i += step) out.push([Number(arr[i].longitude), Number(arr[i].latitude)]);
      const last = arr[arr.length - 1];
      out.push([Number(last.longitude), Number(last.latitude)]);
      return out;
    };
    const coord = v => {
      const n = Number(v);
      return v != null && String(v).toLowerCase() !== 'null' && Number.isFinite(n) ? n : null;
    };
    return json({
      details: details.map(x => {
        const d = x.data || {};
        return {
          tripId: x.key, tripStartTime: d.tripStartTime, tripEndTime: d.tripEndTime,
          drivingMileage: d.drivingMileage, drivingDuration: d.drivingDuration,
          avgSpeed: d.avgSpeed, maxSpeed: d.maxSpeed,
          tripStartLongitude: coord(d.tripStartLongitude), tripStartLatitude: coord(d.tripStartLatitude),
          tripEndLongitude: coord(d.tripEndLongitude), tripEndLatitude: coord(d.tripEndLatitude),
          tripStartLocation: d.tripStartLocation, tripEndLocation: d.tripEndLocation,
          tripEnergyConsumption: d.tripEnergyConsumption, noaMileage: d.noaMileage,
          drivingPerformance: d.drivingPerformance, energyPerformance: d.energyPerformance,
        };
      }),
      tracks: tracks.map(x => ({ tripId: x.key, points: slim(x.data?.locationTrack) })),
    });
  }

  // 修改管理用户名 / 密码（改后旧凭据立即失效，需重新登录）
  if (path === '/api/password' && request.method === 'POST') {
    const { username, oldPassword, newPassword, newUsername } = await request.json().catch(() => ({}));
    const curUser = await getAdminUser(env);
    if (String(newPassword || '').length < 6) return err('新密码至少 6 位', 400);
    if (newUsername && !/^[A-Za-z0-9_.-]{3,32}$/.test(String(newUsername))) return err('用户名需为 3~32 位字母/数字/_.-', 400);
    if (!(await checkCredentials(env, username ?? curUser, oldPassword))) return err('当前用户名或密码错误', 401);
    const nextUser = newUsername ? String(newUsername) : curUser;
    const hash = await sha256Hex(env.AUTH_SECRET + ':' + nextUser + ':' + String(newPassword));
    const ts = new Date().toISOString();
    await env.DB.prepare(
      "INSERT INTO settings (key, value, updated_at) VALUES ('password_hash', ?, ?), ('admin_username', ?, ?) ON CONFLICT(key) DO UPDATE SET value=excluded.value, updated_at=excluded.updated_at"
    ).bind(hash, ts, nextUser, ts).run();
    return new Response(JSON.stringify({ ok: true, username: nextUser }), {
      headers: { 'Content-Type': 'application/json', 'Set-Cookie': clearCookie() },
    });
  }

  // 小米扫码绑定：优先复用显式配置/历史设备号，避免每次扫码换号挤掉其他端登录
  if (path === '/api/auth/qr-init' && request.method === 'POST') {
    const [identity, saved] = await Promise.all([
      getState(env.DB, 'login_identity'),
      getState(env.DB, 'auth_device_id'),
    ]);
    let prevAuth = null;
    try { prevAuth = await loadAuth(env.DB, env.AUTH_SECRET); } catch { /* 凭据不可解密时忽略 */ }
    const deviceId = identity?.deviceId || saved?.deviceId || prevAuth?.deviceId || '';
    const eui = String(identity?.eui || '').trim();
    const q = await qrInit(deviceId, eui);
    await setState(env.DB, 'auth_device_id', { deviceId: q.deviceId });
    await setState(env.DB, 'qr_session', { lp: q.lp, deviceId: q.deviceId, eui, timeout: q.timeout, exp: Date.now() + q.timeout * 1000 });
    return json({ qr: q.qr, loginUrl: q.loginUrl, timeout: q.timeout, deviceId: q.deviceId });
  }
  if (path === '/api/auth/qr-poll' && request.method === 'POST') {
    const s = await getState(env.DB, 'qr_session');
    if (!s || s.exp < Date.now()) return err('二维码已过期，请刷新', 410);
    const res = await qrPoll(s.lp, s.deviceId, s.eui || '');
    if (!res.scanned) return json({ scanned: false });
    // 先加密暂存待确认凭据，待用户选择设备身份后再正式保存
    await savePendingAuth(env.DB, env.AUTH_SECRET, res.auth);
    await setState(env.DB, 'qr_session', null);
    const [devices, identity, last] = await Promise.all([
      fetchDeviceList(res.auth).catch(() => []),
      getState(env.DB, 'login_identity'),
      getState(env.DB, 'auth_device_id'),
    ]);
    return json({
      scanned: true,
      needDevice: true,
      userId: res.auth.userId,
      devices,
      pendingDeviceId: res.auth.deviceId || s.deviceId || '',
      lastDeviceId: last?.deviceId || '',
      manualDeviceId: identity?.deviceId || '',
    });
  }
  // 确认扫码后的设备身份：显式选择/手填优先；留空沿用上次设备号
  if (path === '/api/auth/confirm-device' && request.method === 'POST') {
    const buf = await request.json().catch(() => ({}));
    const pending = await loadPendingAuth(env.DB, env.AUTH_SECRET);
    if (!pending) return err('登录会话已过期，请重新扫码', 410);
    const explicitId = String(buf.deviceId || '').trim();
    const [identity, last] = await Promise.all([
      getState(env.DB, 'login_identity'),
      getState(env.DB, 'auth_device_id'),
    ]);
    let prevAuth = null;
    try { prevAuth = await loadAuth(env.DB, env.AUTH_SECRET); } catch { /* ignore */ }
    const targetId = explicitId || last?.deviceId || identity?.deviceId || prevAuth?.deviceId || pending.deviceId || '';
    const targetEui = String(identity?.eui || pending.eui || '').trim();
    const finalAuth = await bindDeviceIdentity({ ...pending, eui: targetEui }, targetId);
    if (explicitId) await setState(env.DB, 'login_identity', { deviceId: explicitId, eui: targetEui });
    await saveAuth(env.DB, env.AUTH_SECRET, finalAuth);
    await setState(env.DB, 'auth_device_id', { deviceId: finalAuth.deviceId || targetId });
    await clearPendingAuth(env.DB);
    return json({ ok: true, deviceId: finalAuth.deviceId || targetId, userId: finalAuth.userId || '' });
  }
  if (path === '/api/auth/cancel' && request.method === 'POST') {
    await clearPendingAuth(env.DB);
    await setState(env.DB, 'qr_session', null);
    return json({ ok: true });
  }
  // 非扫码手动配置设备身份：deviceId 与 EUI 必须同时填写；两项都留空则清除配置（保留上次设备号）
  if (path === '/api/auth/manual-identity' && request.method === 'POST') {
    const buf = await request.json().catch(() => ({}));
    const id = String(buf.deviceId || '').trim();
    const eui = String(buf.eui || '').trim();
    if (!id && !eui) {
      await setState(env.DB, 'login_identity', null);
      return json({ ok: true, cleared: true });
    }
    if (!id || !eui) return err('非扫码手动配置需同时填写 deviceId 与 EUI；留空请清空两项', 400);
    await setState(env.DB, 'login_identity', { deviceId: id, eui });
    let current = null;
    try { current = await loadAuth(env.DB, env.AUTH_SECRET); } catch { /* ignore */ }
    if (current?.passToken) {
      try {
        const switched = await bindDeviceIdentity({ ...current, eui }, id);
        await saveAuth(env.DB, env.AUTH_SECRET, switched);
        await setState(env.DB, 'auth_device_id', { deviceId: switched.deviceId || id });
        return json({ ok: true, saved: true, bound: true, deviceId: switched.deviceId || id });
      } catch (e) {
        return json({ ok: true, saved: true, bound: false, bindError: String(e.message || e) });
      }
    }
    return json({ ok: true, saved: true, bound: false });
  }
  if (path === '/api/auth/status') {
    const a = await loadAuth(env.DB, env.AUTH_SECRET);
    const [identity, last] = await Promise.all([
      getState(env.DB, 'login_identity'),
      getState(env.DB, 'auth_device_id'),
    ]);
    return json({
      bound: !!a,
      userId: a?.userId || null,
      cursor: await getState(env.DB, 'sync_cursor'),
      deviceId: a?.deviceId || identity?.deviceId || last?.deviceId || '',
      lastDeviceId: last?.deviceId || a?.deviceId || '',
      manualDeviceId: identity?.deviceId || '',
      manualEui: identity?.eui || '',
      hasEui: !!(a?.eui || identity?.eui),
      apiProfile: a?.apiProfile || 'web',
    });
  }

  // 同步（手动触发，分步推进，控制单次 CPU 与子请求）
  if (path === '/api/sync' && request.method === 'POST') {
    let last;
    for (let i = 0; i < 4; i++) last = await syncStep(env, i > 0);
    return json({ ok: true, cursor: last });
  }

  // 原始记录查询（分页，返回小米原格式 JSON）
  if (path === '/api/records') {
    const source = url.searchParams.get('source');
    const limit = Math.min(Number(url.searchParams.get('limit') || 50), 200);
    const offset = Number(url.searchParams.get('offset') || 0);
    const sql = source
      ? 'SELECT * FROM raw_records WHERE source=? ORDER BY id DESC LIMIT ? OFFSET ?'
      : 'SELECT * FROM raw_records ORDER BY id DESC LIMIT ? OFFSET ?';
    const stmt = env.DB.prepare(sql);
    const rows = source ? await stmt.bind(source, limit, offset).all() : await stmt.bind(limit, offset).all();
    const total = await env.DB.prepare(source
      ? 'SELECT COUNT(*) AS n FROM raw_records WHERE source=?'
      : 'SELECT COUNT(*) AS n FROM raw_records').bind(...(source ? [source] : [])).first();
    return json({ total: total?.n || 0, rows: rows.results || [] });
  }

  // 车辆列表
  if (path === '/api/vehicles') {
    const rows = await env.DB.prepare('SELECT * FROM vehicles ORDER BY vid').all();
    return json({ rows: rows.results || [] });
  }

  // 概览统计（由原始记录重算，不存衍生结果）
  if (path === '/api/stats') {
    const counts = await env.DB.prepare('SELECT source, COUNT(*) AS n FROM raw_records GROUP BY source').all();
    const total = await env.DB.prepare('SELECT COUNT(*) AS n FROM raw_records').first();
    return json({ total: total?.n || 0, bySource: counts.results || [] });
  }

  // 导入备份：兼容网页/安卓导出的 JSON（records 数组或纯数组），按 (source, biz_key) 幂等合并
  if (path === '/api/import' && request.method === 'POST') {
    const payload = await request.json().catch(() => null);
    const records = Array.isArray(payload) ? payload : (Array.isArray(payload?.records) ? payload.records : null);
    if (!records || !records.length) return err('未找到 records 记录数组', 400);
    if (records.length > 2000) return err('单次导入记录过多，请分批导入', 413);
    const ts = new Date().toISOString();
    let skipped = 0;
    let batch = [];
    const flush = async () => {
      if (batch.length) await env.DB.batch(batch.splice(0));
    };
    for (const raw of records) {
      if (!raw || typeof raw !== 'object') { skipped++; continue; }
      const source = String(raw.source ?? '').trim();
      const bizKey = String(raw.biz_key ?? raw.bizKey ?? '').trim();
      const rawEl = raw.raw_json ?? raw.rawJson;
      let rawStr = '';
      if (typeof rawEl === 'string') rawStr = rawEl;
      else if (rawEl != null) rawStr = JSON.stringify(rawEl);
      if (!source || !bizKey || !rawStr) { skipped++; continue; }
      const vid = raw.vid == null ? null : String(raw.vid);
      const occurred = raw.occurred_on ?? raw.occurredOn ?? null;
      const firstSeen = typeof raw.first_seen === 'string' && raw.first_seen ? raw.first_seen : ts;
      batch.push(env.DB.prepare(
        `INSERT INTO raw_records (source, biz_key, vid, occurred_on, raw_json, first_seen, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(source, biz_key) DO UPDATE SET
           raw_json = excluded.raw_json,
           vid = COALESCE(excluded.vid, raw_records.vid),
           occurred_on = COALESCE(excluded.occurred_on, raw_records.occurred_on),
           updated_at = excluded.updated_at`
      ).bind(source, bizKey, vid, occurred, rawStr, firstSeen, ts));
      if (batch.length >= 40) await flush();
    }
    await flush();
    const vehicles = await rebuildVehicles(env.DB);
    return json({ ok: true, received: records.length, imported: records.length - skipped, skipped, vehicles });
  }

  // 全量原格式导出（JSON 备份）
  if (path === '/api/export') {
    const rows = await env.DB.prepare('SELECT source, biz_key, vid, occurred_on, raw_json, r2_key, first_seen, updated_at FROM raw_records ORDER BY id').all();
    return new Response(JSON.stringify({ exportedAt: new Date().toISOString(), app: 'xiaomiev-cf', records: rows.results || [] }, null, 2), {
      headers: { 'Content-Type': 'application/json; charset=utf-8', 'Content-Disposition': 'attachment; filename="xiaomiev-cf-backup.json"' },
    });
  }

  // 业务视图：全部由原始 JSON 即时重算，不落衍生表
  if (path === '/api/views') {
    const take = async (source, limit = 200) => {
      const r = await env.DB.prepare(
        'SELECT biz_key, occurred_on, raw_json FROM raw_records WHERE source=? ORDER BY occurred_on DESC, id DESC LIMIT ?'
      ).bind(source, limit).all();
      return (r.results || []).map(x => ({ key: x.biz_key, date: x.occurred_on, data: JSON.parse(x.raw_json) }));
    };
    const [cars, statusRows, pageRows, monthRows, chargeRows, tripRows, spotRows] = await Promise.all([
      take('getUserCarListV3', 10),
      take('refreshResults', 1),
      take('trip/dataPage', 1),
      take('queryMonthStats', 60),
      take('charge/record', 400),
      take('trip/list', 60),
      take('parking-spot', 1),
    ]);
    const iids = statusRows[0]?.data?.iids || [];
    const numOrNull = (v) => {
      if (v == null || v === '') return null;
      const n = Number(v);
      return Number.isFinite(n) ? n : null;
    };
    const iidVal = (code) => {
      const it = iids.find(x => x.iid === code);
      return it && it.value !== undefined ? it.value : null;
    };
    const tireUnit = numOrNull(iidVal('9.5.1'));
    // 胎压统一换算为 kPa：9.5.1 中 0=KPA（实测直接返回 kPa 如 292，也兼容 Pa 量级 292000）、1=BAR、2=PSI
    const tireKpa = (v) => {
      const n = numOrNull(v);
      if (n == null) return null;
      const unit = tireUnit ?? (n > 10 ? 0 : 1);
      if (unit === 1) return Math.round(n * 100);
      if (unit === 2) return Math.round(n * 6.894757);
      return Math.round(n >= 1000 ? n / 1000 : n);
    };
    // 定时充电时间：兼容 "22:00"、"2200"、"800" 等形态，统一显示 HH:mm
    const clockText = v => {
      if (v == null || v === '') return null;
      const raw = String(v).trim();
      const m = raw.match(/^(\d{1,2}):(\d{2})$/);
      if (m && +m[1] <= 23 && +m[2] <= 59) return `${m[1].padStart(2, '0')}:${m[2]}`;
      if (/^\d{1,4}$/.test(raw)) {
        const n = Number(raw);
        if (n <= 2359 && n % 100 <= 59) return `${String(Math.floor(n / 100)).padStart(2, '0')}:${String(n % 100).padStart(2, '0')}`;
      }
      return raw;
    };
    const status = {
      batteryLevel: numOrNull(iidVal('4.4.1')),
      // 优先 CLTC 续航(4.4.18)，旧字段 4.4.3 作为 WLTC/兜底
      remainingRange: numOrNull(iidVal('4.4.18')) ?? numOrNull(iidVal('4.4.3')),
      cltcRange: numOrNull(iidVal('4.4.18')), wltcRange: numOrNull(iidVal('4.4.3')),
      totalMileage: numOrNull(iidVal('13.2.1')), speed: numOrNull(iidVal('13.3.1')),
      inTemp: numOrNull(iidVal('7.2.1')), targetTemp: numOrNull(iidVal('7.2.3')),
      gear: numOrNull(iidVal('13.6.1')),
      acOn: numOrNull(iidVal('7.1.1')), defrost: numOrNull(iidVal('7.1.4')),
      rearDefrost: numOrNull(iidVal('12.1.2')),
      maxCool: numOrNull(iidVal('7.7.13')), maxHeat: numOrNull(iidVal('7.7.12')),
      lock: numOrNull(iidVal('2.1.3')),
      frunk: numOrNull(iidVal('2.7.1')),
      trunk: numOrNull(iidVal('2.8.1')) ?? numOrNull(iidVal('2.8.3')),
      chargePort: numOrNull(iidVal('8.1.1')),
      sentry: numOrNull(iidVal('10.1.1')),
      scheduledCharge: numOrNull(iidVal('17.1.5')),
      scheduledStart: clockText(iidVal('17.1.6')), scheduledEnd: clockText(iidVal('17.1.7')),
      windows: {
        fl: numOrNull(iidVal('5.1.1')), fr: numOrNull(iidVal('5.2.1')),
        rl: numOrNull(iidVal('5.3.1')), rr: numOrNull(iidVal('5.4.1')),
      },
      tireKpa: {
        fl: tireKpa(iidVal('9.1.1')), fr: tireKpa(iidVal('9.2.1')),
        rl: tireKpa(iidVal('9.3.1')), rr: tireKpa(iidVal('9.4.1')),
      },
      tireUnit,
      remoteStart: numOrNull(iidVal('13.11.4')), lastRemoteStart: numOrNull(iidVal('13.11.5')),
      timestamp: iids[0]?.timestamp || null,
    };
    // 累计里程曲线：逐日里程来自 queryMonthStats.dayStats.dayMileages；
    // 当月月报未生成时以实时总里程（iid 13.2.1）作为末段锚点
    const dayMileage = new Map();
    for (const row of monthRows) {
      const list = row.data?.dayStats?.dayMileages || [];
      for (const d of Array.isArray(list) ? list : []) {
        const s = String(d?.date || '');
        if (!/^\d{8}$/.test(s)) continue;
        dayMileage.set(`${s.slice(0, 4)}-${s.slice(4, 6)}-${s.slice(6, 8)}`, Number(d.mileage) || 0);
      }
    }
    const days = [...dayMileage.keys()].sort();
    const mileagePoints = [];
    let cumMileage = 0;
    for (const day of days) {
      cumMileage += dayMileage.get(day);
      mileagePoints.push([day, Math.round(cumMileage * 10) / 10]);
    }
    const todayCST = new Date(Date.now() + 8 * 3600000).toISOString().slice(0, 10);
    const lastStatDay = days[days.length - 1] || null;
    const currentMileage = status.totalMileage != null && mileagePoints.length ? status.totalMileage : null;
    const mileage = {
      points: mileagePoints,
      statsThrough: lastStatDay,
      current: currentMileage,
      today: todayCST,
      tail: currentMileage != null && lastStatDay && todayCST > lastStatDay && currentMileage > mileagePoints[mileagePoints.length - 1][1]
        ? [todayCST, currentMileage] : null,
    };
    const charges = chargeRows.map(x => ({ ...x.data, key: x.key, date: x.date }))
      .sort((a, b) => Number(b.startTime || 0) - Number(a.startTime || 0));
    const trips = [];
    for (const row of tripRows) {
      const list = Array.isArray(row.data?.carTripList) ? row.data.carTripList : [];
      for (const t of list) trips.push({ ...t, dayStr: row.data.dayStr, summary: row.data.summary || null });
    }
    trips.sort((a, b) => Number(b.tripStartTime || 0) - Number(a.tripStartTime || 0));
    const counts = await env.DB.prepare('SELECT source, COUNT(*) AS n FROM raw_records GROUP BY source').all();
    return json({
      vehicle: cars[0]?.data || null,
      status,
      summary: pageRows[0]?.data || null,
      months: monthRows.map(x => ({ ...x.data, key: x.key })),
      charges,
      trips,
      parking: spotRows[0]?.data || null,
      mileage,
      counts: counts.results || [],
      cursor: await getState(env.DB, 'sync_cursor'),
    });
  }

  return err('Not Found', 404);
}

export default {
  async fetch(request, env, ctx) {
    const url = new URL(request.url);
    if (url.pathname.startsWith('/api/')) {
      try { return await handleApi(request, env, url); }
      catch (e) { return err(e.message || 'Internal Error', 500); }
    }
    return env.ASSETS.fetch(request);
  },

  // Cron：自动批量补拉缺失历史（每次推进有限步）
  async scheduled(event, env, ctx) {
    ctx.waitUntil((async () => {
      for (let i = 0; i < 4; i++) {
        try { await syncStep(env, i > 0); } catch (e) { break; }
      }
    })());
  },
};
