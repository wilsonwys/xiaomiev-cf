// 小米 Passport 扫码协议 + ICCC 数据接口（Cloudflare Workers Fetch 实现）
// 登录稳健性对齐安卓版米车助手：复用设备号、完整跟随跳转并累计 Cookie、
// 长 cUserId 及备用候选、静默续期（可选 clientSign）、401 恢复阶梯（Android 设备头 + loginDevice）
import {
  ICCC_BASE, ACCOUNT_BASE, SID, CALLBACK, APP_PACKAGE,
  UA_HTTP, UA_ANDROID_HTTP, UA_PASSPORT,
  DEVICE_MODEL, DEVICE_OS_VERSION, ANDROID_SDK, APP_VERSION, APP_VERSION_CODE,
  CAR_VIEW_LIST, REFRESH_IIDS,
} from './constants.js';

export class AuthExpiredError extends Error {
  constructor(message = '小米登录态失效，请重新扫码') {
    super(message);
    this.name = 'AuthExpiredError';
  }
}

export function parseXiaomi(text) {
  return JSON.parse(String(text ?? '').replace(/^\s*&&&START&&&/, '').replace('&&&START&&&', '').trim());
}

function parseSetCookieHeader(raw) {
  const out = {};
  if (!raw) return out;
  for (const part of String(raw).split(/,(?=[^;,]+=)/)) {
    const first = part.split(';')[0].trim();
    const idx = first.indexOf('=');
    if (idx > 0) out[first.slice(0, idx).trim()] = first.slice(idx + 1).trim();
  }
  return out;
}

export function collectCookies(headers) {
  const out = {};
  const raw = typeof headers.getSetCookie === 'function' ? headers.getSetCookie() : headers.get('set-cookie');
  const list = Array.isArray(raw) ? raw : (raw ? [raw] : []);
  for (const item of list) Object.assign(out, parseSetCookieHeader(item));
  return out;
}

function parseCookieHeader(raw) {
  const out = {};
  for (const part of String(raw || '').split(';')) {
    const idx = part.indexOf('=');
    if (idx > 0) out[part.slice(0, idx).trim()] = part.slice(idx + 1).trim();
  }
  return out;
}

function cookieHeader(cookies) {
  return Object.entries(cookies).map(([k, v]) => `${k}=${v}`).join('; ');
}

// 优先取账号绑定的长 cUserId（含非数字字符或更长），避免把 passToken 里的短数字 uid 当 cUserId
function pickLongId(candidates) {
  const list = (Array.isArray(candidates) ? candidates : [candidates])
    .map(v => String(v ?? '').trim()).filter(Boolean);
  if (!list.length) return '';
  return list.find(v => /[^0-9]/.test(v)) || list.slice().sort((a, b) => b.length - a.length)[0] || '';
}

// 手动跟随跳转：逐跳累计 Set-Cookie，与安卓端 OkHttp 关闭自动跳转后的行为一致
async function follow(url, headers = {}, initialCookies = {}, timeoutMs = 0) {
  const cookies = { ...initialCookies };
  const base = { ...headers };
  if (base.Cookie) {
    Object.assign(cookies, parseCookieHeader(base.Cookie));
    delete base.Cookie;
  }
  let current = url;
  for (let hop = 0; hop < 8; hop++) {
    const h = { ...base };
    if (Object.keys(cookies).length) h.Cookie = cookieHeader(cookies);
    const opts = { method: 'GET', headers: h, redirect: 'manual' };
    if (timeoutMs > 0) opts.signal = AbortSignal.timeout(timeoutMs);
    let resp;
    try {
      resp = await fetch(current, opts);
    } catch (e) {
      if (timeoutMs > 0 && (e?.name === 'TimeoutError' || e?.name === 'AbortError')) {
        return { status: 0, body: '', cookies, finalCookies: {} };
      }
      throw e;
    }
    const hopCookies = collectCookies(resp.headers);
    Object.assign(cookies, hopCookies);
    const loc = resp.headers.get('location');
    if (resp.status >= 300 && resp.status < 400 && loc) {
      try { if (resp.body) await resp.body.cancel(); } catch { /* ignore */ }
      current = new URL(loc, current).toString();
      continue;
    }
    const body = await resp.text();
    return { status: resp.status, body, cookies, finalCookies: hopCookies };
  }
  throw new Error('登录跳转过多次');
}

export function passportHeaders(deviceId, eui = '') {
  const h = {
    'User-Agent': UA_PASSPORT,
    'Content-Type': 'application/x-www-form-urlencoded',
    'Accept': '*/*',
    'Cookie': `deviceId=${deviceId}`,
  };
  if (String(eui || '').trim()) h.EUI = String(eui).trim();
  return h;
}

// 1) 生成扫码登录二维码；传入历史 deviceId 时复用，避免每次换号
export async function qrInit(deviceId = '', eui = '') {
  const id = String(deviceId || '').trim() || ('an_' + crypto.randomUUID().replace(/-/g, ''));
  const p = new URLSearchParams({
    '_qrsize': '480',
    'qs': `%3Fsid%3D${SID}%26_json%3Dtrue`,
    'callback': CALLBACK,
    '_hasLogo': 'false',
    'sid': SID,
    'serviceParam': '',
    '_locale': 'zh_CN',
    '_dc': String(Date.now()),
  });
  const r = await fetch(`https://account.xiaomi.com/longPolling/loginUrl?${p}`, { headers: passportHeaders(id, eui) });
  if (!r.ok) throw new Error(`qrInit HTTP ${r.status}`);
  const d = parseXiaomi(await r.text());
  if (!d.lp) throw new Error('qrInit 未返回长轮询地址');
  return { qr: d.qr, loginUrl: d.loginUrl, lp: d.lp, timeout: Number(d.timeout || 300), deviceId: id };
}

// 2) 长轮询等待扫码一次（约 55s，前端可循环调用）
export async function qrPoll(lpUrl, deviceId, eui = '') {
  // 长轮询响应需要累计 Cookie 并带到后续跳转
  const res = await follow(lpUrl, passportHeaders(deviceId, eui), { deviceId }, 58000);
  if (res.status !== 200) return { scanned: false };
  let d;
  try { d = parseXiaomi(res.body); } catch { return { scanned: false }; }
  const location = d?.location;
  if (!location) return { scanned: false };

  const seed = { ...res.cookies, deviceId };
  const loc = await follow(location, {
    'User-Agent': UA_PASSPORT,
    'Content-Type': 'application/x-www-form-urlencoded',
    'Accept': '*/*',
    ...(String(eui || '').trim() ? { 'EUI': String(eui).trim() } : {}),
  }, seed);
  const finalCookies = loc.finalCookies || {};
  const cookieBag = loc.cookies || {};
  let bodyObj = {};
  try { bodyObj = parseXiaomi(loc.body) || {}; } catch { /* 响应体未必是 JSON */ }
  const bodyField = (name) => {
    const v = bodyObj?.[name] || bodyObj?.data?.[name];
    return v != null && v !== '' ? String(v) : '';
  };

  const serviceToken = finalCookies[`${SID}_serviceToken`] || finalCookies.serviceToken
    || cookieBag[`${SID}_serviceToken`] || cookieBag.serviceToken
    || bodyField('serviceToken') || '';

  // cUserId 候选：最终回调 Cookie 优先，其次长轮询响应 / 响应体 / 跳转链 Cookie
  const candidates = [];
  for (const v of [
    finalCookies.cUserId, d.cUserId, bodyField('xiaomiUserId'), bodyField('cUserId'), cookieBag.cUserId,
  ]) {
    const s = String(v ?? '').trim();
    if (s && !candidates.includes(s)) candidates.push(s);
  }
  const cUserId = pickLongId(candidates);
  // 关键：业务接口鉴权需要账号绑定的长 cUserId，不能用短数字 uid
  const auth = {
    passToken: d.passToken || cookieBag.passToken || bodyField('passToken') || '',
    userId: String(d.userId || bodyField('userId') || ''),
    ssecurity: d.ssecurity || bodyField('ssecurity') || '',
    serviceToken,
    cUserId,
    xiaomiUserId: cUserId,
    cUserIdAlt: candidates.filter(v => v !== cUserId),
    ph: finalCookies[`${SID}_ph`] || cookieBag[`${SID}_ph`] || '',
    slh: finalCookies[`${SID}_slh`] || cookieBag[`${SID}_slh`] || '',
    deviceId,
    mobileId: deviceId, // 与 deviceId 保持一致，避免设备身份分裂
    apiProfile: 'web',
    eui: String(eui || '').trim(),
  };
  if (!auth.serviceToken) throw new Error('扫码成功但未拿到 serviceToken');
  if (!auth.cUserId) throw new Error('扫码成功但未拿到 cUserId，请重新扫码');
  return { scanned: true, auth };
}

// 续期签名：Base64(SHA1("nonce=<nonce>&<ssecurity>"))
export async function computeClientSign(nonce, ssecurity) {
  const digest = await crypto.subtle.digest('SHA-1', new TextEncoder().encode(`nonce=${nonce}&${ssecurity}`));
  let s = '';
  for (const b of new Uint8Array(digest)) s += String.fromCharCode(b);
  return btoa(s);
}

// 3) 用 passToken 静默续期 serviceToken（默认网页版配置不带 clientSign，Android 配置带）
export async function refreshAuth(auth, withClientSign = false) {
  const p = new URLSearchParams({
    '_json': 'true', 'appName': APP_PACKAGE, 'sid': SID, '_locale': 'zh_CN',
  });
  const refreshDeviceId = auth.deviceId || '';
  const cookie = `passToken=${auth.passToken}; userId=${auth.userId || ''}; deviceId=${refreshDeviceId}`;
  const headers = { ...passportHeaders(refreshDeviceId, auth.eui), Cookie: cookie };
  const first = await follow(`${ACCOUNT_BASE}/serviceLogin?${p}`, headers);
  const d = parseXiaomi(first.body);
  const code = Number(d?.code ?? 0);
  let location = d?.location;
  if (code !== 0 || !location) throw new Error(`passToken 失效(code=${code})，需重新扫码`);

  const nonce = d.nonce || '';
  const ssecurity = d.ssecurity || auth.ssecurity || '';
  if (withClientSign && nonce && ssecurity) {
    try {
      const u = new URL(location);
      u.searchParams.set('clientSign', await computeClientSign(nonce, ssecurity));
      location = u.toString();
    } catch { /* 保持原跳转地址 */ }
  }
  const loc = await follow(location, headers);
  const c = Object.keys(loc.finalCookies || {}).length ? loc.finalCookies : (loc.cookies || {});
  const newToken = c[`${SID}_serviceToken`] || c.serviceToken
    || loc.cookies?.[`${SID}_serviceToken`] || loc.cookies?.serviceToken
    || auth.serviceToken;
  const candidate = [c.cUserId, d.cUserId].map(v => String(v ?? '').trim()).filter(Boolean);
  const newCUserId = auth.cUserId || candidate[0] || '';
  const mergedAlt = [...new Set([
    ...(auth.cUserIdAlt || []), ...candidate,
    ...(auth.cUserId ? [auth.cUserId] : []),
  ].filter(v => v && v !== newCUserId))];
  return {
    ...auth,
    passToken: d.passToken || c.passToken || loc.cookies?.passToken || auth.passToken,
    serviceToken: newToken,
    ssecurity: d.ssecurity || auth.ssecurity,
    cUserId: newCUserId,
    xiaomiUserId: auth.xiaomiUserId || newCUserId,
    cUserIdAlt: mergedAlt,
    ph: c[`${SID}_ph`] || loc.cookies?.[`${SID}_ph`] || auth.ph,
    slh: c[`${SID}_slh`] || loc.cookies?.[`${SID}_slh`] || auth.slh,
  };
}

export function profileOf(auth) {
  return auth?.apiProfile === 'android' ? 'android' : 'web';
}

// 账号常用设备列表：扫码拿到 passToken 后调用，供用户选择与小米汽车 App 一致的手机设备号
export async function fetchDeviceList(auth) {
  if (!auth?.passToken || !auth?.userId) return [];
  const p = new URLSearchParams({
    userId: String(auth.userId), page: '1', pageSize: '50', _locale: 'zh_CN',
  });
  const url = `https://account.xiaomi.com/v3/device/user/list?${p}`;
  const headers = {
    ...passportHeaders(auth.deviceId || '', auth.eui),
    Cookie: `passToken=${auth.passToken}; userId=${auth.userId}; deviceId=${auth.deviceId || ''}`,
  };
  try {
    const res = await follow(url, headers);
    if (res.status !== 200) return [];
    const d = parseXiaomi(res.body);
    const records = d?.data?.records || d?.records || [];
    if (!Array.isArray(records)) return [];
    const out = [];
    const seen = new Set();
    for (const rec of records) {
      const id = String(rec?.deviceId || '').trim();
      if (!id || seen.has(id)) continue;
      seen.add(id);
      const name = [rec.deviceName, rec.name, rec.alias, rec.modelName, rec.model]
        .map(v => String(v || '').trim()).find(Boolean) || '未知设备';
      const model = String(rec.modelName || rec.model || '').trim();
      const online = ['isOnline', 'online', 'status', 'active'].some(k => String(rec?.[k] ?? '') === '1');
      out.push({ deviceId: id, name, model, online });
    }
    return out;
  } catch {
    return [];
  }
}

// 以选中的设备身份重新换取 serviceToken，确保登录、续期与业务会话使用同一个 deviceId/mobileId
export async function bindDeviceIdentity(auth, targetDeviceId) {
  const finalId = String(targetDeviceId || '').trim() || auth.deviceId || '';
  if (!finalId) return auth;
  if (finalId === auth.deviceId && finalId === auth.mobileId) return auth;
  const switched = { ...auth, deviceId: finalId, mobileId: finalId };
  if (finalId === auth.deviceId) return switched; // 仅对齐 mobileId，无需续期
  const refreshed = await refreshAuth(switched, false);
  return { ...refreshed, deviceId: finalId, mobileId: finalId };
}

// 业务请求头：两套配置各自内部一致，混用会被 ICCC 网关判定异常返回 401
export function buildApiHeaders(auth, profile = profileOf(auth)) {
  const cUserId = auth.xiaomiUserId || auth.cUserId;
  if (profile === 'android') {
    const mobileId = auth.mobileId || auth.deviceId || '';
    const cookie = [
      `serviceToken=${auth.serviceToken}`, `cUserId=${cUserId}`,
      mobileId ? `mobileId=${mobileId}` : '',
      auth.ph ? `ph=${auth.ph}` : '',
      auth.slh ? `slh=${auth.slh}` : '',
      auth.ssecurity ? `ssecurity=${auth.ssecurity}` : '',
    ].filter(Boolean).join(';');
    return {
      'Content-Type': 'application/json; charset=UTF-8',
      'User-Agent': UA_ANDROID_HTTP,
      'Accept': 'application/json, text/plain, */*',
      'Accept-Language': 'zh-CN',
      'Cookie': cookie,
      'request-source': 'app',
      'mobileid': mobileId,
      'deviceostype': 'android',
      'devicevendor': 'Xiaomi',
      'devicemodel': DEVICE_MODEL,
      'deviceosversion': DEVICE_OS_VERSION,
      'androidsdkversion': ANDROID_SDK,
      'deviceappversion': APP_VERSION,
      'deviceappversionname': APP_VERSION,
      'deviceappversioncode': APP_VERSION_CODE,
      'devicereleasechannel': '1',
      'devicepackagetype': '1',
    };
  }
  return {
    'Content-Type': 'application/json; charset=UTF-8',
    'User-Agent': UA_HTTP,
    'Cookie': `serviceToken=${auth.serviceToken};cUserId=${cUserId}`,
  };
}

// 4) 调用 ICCC 业务接口（401 抛 AuthExpiredError，由恢复阶梯或前端处理）
export async function apiCall(path, body, auth, profileOverride = '') {
  if (!auth?.serviceToken) throw new AuthExpiredError('未登录小米账号');
  const cUserId = auth.xiaomiUserId || auth.cUserId;
  if (!cUserId) throw new Error('缺少 cUserId，请重新扫码绑定设备');
  const profile = profileOverride || profileOf(auth);
  const r = await fetch(ICCC_BASE + path, {
    method: 'POST',
    headers: buildApiHeaders(auth, profile),
    body: JSON.stringify(body),
  });
  if (r.status === 401) throw new AuthExpiredError('小米登录态失效（HTTP 401），请重新扫码');
  if (!r.ok) throw new Error(`ICCC ${path} HTTP ${r.status}`);
  const d = await r.json();
  if (Number(d?.code) === 401) throw new AuthExpiredError('小米登录态失效（code=401），请重新扫码');
  return d;
}

export const api = {
  getCarList: (a) => apiCall('/clientbusiness/IcccUserAuthService/getUserCarListV3', { viewList: CAR_VIEW_LIST }, a),
  getTripMonths: (a, vid) => apiCall('/trip/queryTripMonths', { vid }, a),
  getMonthStats: (a, vid, month) => apiCall('/trip/queryMonthStats', { vid, month }, a),
  getDataPage: (a, vid) => apiCall('/trip/dataPage', { vid }, a),
  getTripList: (a, vid, beginDate, direction = 1) => apiCall('/trip/list', {
    vid, direction, ...(beginDate ? { beginDate } : {}),
  }, a),
  getTripDetail: (a, tripId, vid) => apiCall('/trip/detail', { tripId, vid }, a),
  getTripTrack: (a, tripId, vid) => apiCall('/trip/track', { tripId, vid }, a),
  getChargeMonths: (a, vid) => apiCall('/data-stats/charging/queryMonths', { vid }, a),
  getChargeList: (a, vid, beginMonth, direction = 1) => apiCall('/data-stats/charging/chargeList', {
    vid, direction, ...(beginMonth ? { beginMonth } : {}),
  }, a),
  getParkingSpot: (a, vid) => apiCall('/datasync/widget/parking-spot/query', { vid }, a),
  getRefreshResults: (a, vid) => apiCall('/clientbusiness/IcccCarControlService/refreshResults', {
    vid, iids: REFRESH_IIDS,
  }, a),
};

// 注册本次扫码的独立设备（Android 配置下部分接口要求先注册）
export async function loginDevice(auth) {
  try {
    const resp = await apiCall('/clientbusiness/IcccUserDeviceService/loginDevice', {
      infoBoxGroups: ['interact', 'notice', 'car', 'chosen'],
      pushType: '',
      regId: '',
      supportDuration: 1,
      deviceAppVersion: APP_VERSION,
      deviceModel: DEVICE_MODEL,
      deviceOsType: 'android',
      deviceOsVersion: DEVICE_OS_VERSION,
      deviceVendor: 'Xiaomi',
    }, { ...auth, apiProfile: 'android' });
    return Number(resp?.code ?? 0) === 0;
  } catch {
    return false;
  }
}

// 401 恢复候选阶梯：
// 1) 另一套一致请求配置重试当前凭据（成本最低）
// 2) 分别按 Android（带 clientSign）/ 网页配置静默续期
// 3) 逐个尝试备用 cUserId 候选（两套配置各一次）
export async function recoverAuthCandidates(current, original = {}) {
  const candidates = [];
  const add = (a) => {
    if (!a?.serviceToken || !(a.xiaomiUserId || a.cUserId)) return;
    const dup = candidates.some(c =>
      c.serviceToken === a.serviceToken &&
      (c.xiaomiUserId || c.cUserId) === (a.xiaomiUserId || a.cUserId) &&
      profileOf(c) === profileOf(a));
    if (!dup) candidates.push(a);
  };
  const curProfile = profileOf(current);
  const otherProfile = curProfile === 'web' ? 'android' : 'web';

  add({ ...current, apiProfile: otherProfile });

  for (const profile of [...new Set([otherProfile, curProfile])]) {
    try {
      const r = await refreshAuth(current, profile === 'android');
      const mergedAlt = [...new Set([
        ...(current.cUserIdAlt || []), ...(r.cUserIdAlt || []),
        ...(current.cUserId ? [current.cUserId] : []), ...(r.cUserId ? [r.cUserId] : []),
      ].filter(Boolean))];
      add({ ...r, cUserIdAlt: mergedAlt, apiProfile: profile });
    } catch { /* 该配置续期失败，继续下一个候选 */ }
  }

  const alts = [...new Set([
    ...(current.cUserIdAlt || []), ...(original.cUserIdAlt || []),
    original.cUserId, original.xiaomiUserId, current.cUserId, current.xiaomiUserId,
  ].map(v => String(v ?? '').trim()).filter(Boolean))];
  for (const alt of alts) {
    for (const profile of [...new Set([otherProfile, curProfile])]) {
      add({ ...current, cUserId: alt, xiaomiUserId: alt, apiProfile: profile });
    }
  }
  return candidates.slice(0, 6);
}

// getCarList 的 vid 由 encodeVin Base64 解码得到
export function decodeVid(car) {
  if (car?.vid) return String(car.vid);
  if (car?.encodeVin) {
    try {
      const bytes = Uint8Array.from(atob(car.encodeVin), c => c.charCodeAt(0));
      return new TextDecoder().decode(bytes);
    } catch { /* ignore */ }
  }
  return '';
}
