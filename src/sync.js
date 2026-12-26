// 增量同步引擎：按小米真实 ICCC 协议逐条原格式保存，自动补拉缺失历史
// 单次执行受 Workers Free 限制（10ms CPU / 50 子请求），靠游标分步推进
import {
  api, decodeVid, refreshAuth, recoverAuthCandidates, loginDevice,
  AuthExpiredError, profileOf,
} from './xiaomi.js';
import { saveRaw, saveRawBatch, exists, getState, setState, loadAuth, saveAuth, saveVehicle } from './store.js';
import { SYNC_BATCH } from './constants.js';

const CURSOR_KEY = 'sync_cursor';
const emptyCursor = () => ({
  phase: 'cars', vid: '', months: [], monthIdx: 0,
  chargeMonths: [], chargeIdx: 0, doneChargeMonths: [],
  activeDays: [], dayIdx: 0, pendingTrips: [],
  emptyDays: [],
  lastRun: null, lastOk: null, lastError: null, records: 0,
});

// 行程明细（trip/list、trip/detail、trip/track）小米服务端仅保留近 365 天，更早日期返回空
const TRIP_DETAIL_RETENTION_DAYS = 365;

async function validAuth(env, skipRefresh = false) {
  let auth = await loadAuth(env.DB, env.AUTH_SECRET);
  if (!auth) throw new Error('未绑定小米账号，请先在设置页扫码登录');
  if (skipRefresh) return auth;
  // 优先静默续期；passToken 因其他端登录被顶掉时，保留现有 serviceToken 继续尝试
  try {
    auth = await refreshAuth(auth);
    await saveAuth(env.DB, env.AUTH_SECRET, auth);
  } catch { /* 业务接口若 401 会走恢复阶梯 */ }
  return auth;
}

function pad2(n) { return String(n).padStart(2, '0'); }

function expandTripMonths(list) {
  const out = [];
  for (const y of Array.isArray(list) ? list : []) {
    if (!y || !y.year) continue;
    for (const m of Array.isArray(y.months) ? y.months : []) {
      out.push(`${y.year}${pad2(m)}`);
    }
  }
  return [...new Set(out)].sort();
}

function expandChargeMonths(d) {
  if (!d?.beginYear || !d?.endYear) return [];
  const begin = Number(d.beginYear) * 12 + Number(d.beginMonth || 1);
  const end = Number(d.endYear) * 12 + Number(d.endMonth || 12);
  const out = [];
  for (let v = Math.min(begin, end); v <= Math.max(begin, end); v++) {
    const y = Math.floor((v - 1) / 12);
    const m = ((v - 1) % 12) + 1;
    out.push(`${y}${pad2(m)}`);
  }
  return out.reverse(); // 最新月份优先
}

function recentDays(count = 7) {
  const out = [];
  const base = new Date();
  for (let i = 0; i < count; i++) {
    const d = new Date(base.getTime() - i * 86400000);
    out.push(`${d.getUTCFullYear()}${pad2(d.getUTCMonth() + 1)}${pad2(d.getUTCDate())}`);
  }
  return out;
}

// 北京时间的 YYYYMMDD（offsetDays 可为负），与服务端窗口按自然日对齐
function cstDay(offsetDays = 0) {
  const d = new Date(Date.now() + offsetDays * 86400000 + 8 * 3600000);
  return `${d.getUTCFullYear()}${pad2(d.getUTCMonth() + 1)}${pad2(d.getUTCDate())}`;
}

// 从月度统计的每日里程中筛出活跃日，精准补拉行程明细
function activeDaysFromStats(monthRows) {
  const out = [];
  for (const row of monthRows) {
    const list = row?.dayStats?.dayMileages || [];
    for (const d of list) {
      if (Number(d?.mileage || 0) > 0 && /^\d{8}$/.test(String(d.date))) out.push(String(d.date));
    }
  }
  return out;
}

// 用给定凭据推进一批同步；每次从数据库读取最新游标，便于 401 恢复时安全重试
async function runWith(env, auth) {
  const db = env.DB;
  const cur = await getState(db, CURSOR_KEY, emptyCursor());
  let steps = 0;
  const budget = () => steps < SYNC_BATCH;
  const commit = async (phase) => {
    const now = new Date().toISOString();
    cur.phase = phase;
    cur.lastError = null;
    cur.lastOk = now; // 最近一次成功同步时间（失败不覆盖）
    cur.lastRun = now;
    await setState(db, CURSOR_KEY, cur);
    return cur;
  };

  // 阶段 1：车辆列表（vid 由 encodeVin 解码）
  if (cur.phase === 'cars') {
    const resp = await api.getCarList(auth);
    const cars = [...(resp?.data?.ownCarList || []), ...(resp?.data?.authorizedCarList || [])];
    await saveRawBatch(db, 'getUserCarListV3', cars);
    const vids = [];
    for (const c of cars) {
      const vid = await saveVehicle(db, c);
      if (vid) vids.push(vid);
    }
    if (!vids.length) throw new Error('账号下未找到车辆');
    cur.vid = vids[0];
    steps += 2;
    return await commit('months');
  }

  const vid = cur.vid;

  // 阶段 2：有数据的月份目录
  if (cur.phase === 'months') {
    const resp = await api.getTripMonths(auth, vid);
    await saveRaw(db, 'queryTripMonths', resp.data || resp, vid);
    cur.months = expandTripMonths(resp?.data?.list);
    cur.monthIdx = 0;
    steps += 2;
    return await commit('month_stats');
  }

  // 阶段 3：逐月补拉月度统计（每日里程、能耗、智驾）
  if (cur.phase === 'month_stats') {
    while (budget() && cur.monthIdx < cur.months.length) {
      const month = cur.months[cur.monthIdx++];
      if (!(await exists(db, 'queryMonthStats', month))) {
        const resp = await api.getMonthStats(auth, vid, month);
        if (resp?.data) {
          await saveRaw(db, 'queryMonthStats', { month, ...resp.data }, vid);
          cur.records++;
        }
        steps++;
      }
    }
    if (cur.monthIdx >= cur.months.length) {
      const rows = await db.prepare("SELECT raw_json FROM raw_records WHERE source='queryMonthStats'").all();
      const active = activeDaysFromStats((rows.results || []).map(r => JSON.parse(r.raw_json)));
      cur.activeDays = [...new Set([...active, ...recentDays(7)])].sort();
      cur.dayIdx = 0;
    }
    return await commit(cur.monthIdx < cur.months.length ? 'month_stats' : 'data_page');
  }

  // 阶段 4：总览统计 + 停车位
  if (cur.phase === 'data_page') {
    const resp = await api.getDataPage(auth, vid);
    if (resp?.data) await saveRaw(db, 'trip/dataPage', resp.data, vid);
    steps++;
    try {
      const spot = await api.getParkingSpot(auth, vid);
      if (spot?.data) await saveRaw(db, 'parking-spot', spot.data, vid);
      steps++;
    } catch { /* 停车位非核心，忽略 */ }
    return await commit('charge_months');
  }

  // 阶段 5：充电月份范围
  if (cur.phase === 'charge_months') {
    const resp = await api.getChargeMonths(auth, vid);
    if (resp?.data) await saveRaw(db, 'queryChargeMonths', resp.data, vid);
    cur.chargeMonths = expandChargeMonths(resp?.data);
    cur.chargeIdx = 0;
    cur.doneChargeMonths = [];
    steps += 2;
    return await commit('charges');
  }

  // 阶段 6：逐月补拉充电记录（一次可返回多个月，逐条原格式保存）
  if (cur.phase === 'charges') {
    while (budget() && cur.chargeIdx < cur.chargeMonths.length) {
      const month = cur.chargeMonths[cur.chargeIdx++];
      if (cur.doneChargeMonths.includes(month) || (await exists(db, 'charge/month', month))) continue;
      const resp = await api.getChargeList(auth, vid, month, 1);
      for (const m of Array.isArray(resp?.data) ? resp.data : []) {
        if (!m?.month) continue;
        await saveRaw(db, 'charge/month', m, vid);
        cur.doneChargeMonths.push(m.month);
        if (Array.isArray(m.list)) {
          await saveRawBatch(db, 'charge/record', m.list, vid);
          cur.records += m.list.length;
        }
      }
      steps++;
    }
    return await commit(cur.chargeIdx < cur.chargeMonths.length ? 'charges' : 'status');
  }

  // 阶段 7：实时车况快照
  if (cur.phase === 'status') {
    const resp = await api.getRefreshResults(auth, vid);
    if (resp?.data) await saveRaw(db, 'refreshResults', resp.data, vid);
    steps++;
    return await commit('trip_days');
  }

  // 阶段 8：按月度统计中的活跃日逐日补拉行程列表
  if (!Array.isArray(cur.activeDays)) cur.activeDays = recentDays(7);
  if (!Array.isArray(cur.emptyDays)) cur.emptyDays = [];
  if (cur.phase === 'trip_days') {
    const cutoff = cstDay(-TRIP_DETAIL_RETENTION_DAYS);
    while (budget() && cur.dayIdx < cur.activeDays.length) {
      const day = cur.activeDays[cur.dayIdx++];
      const expired = day < cutoff;
      // 超出保留期且此前已确认无明细：不再请求
      if (expired && cur.emptyDays.includes(day)) continue;
      if (!(await exists(db, 'trip/list', day))) {
        const resp = await api.getTripList(auth, vid, day, 1);
        const list = Array.isArray(resp?.data) ? resp.data : [];
        for (const d of list) {
          await saveRaw(db, 'trip/list', d, vid);
          for (const t of d?.carTripList || []) {
            if (t?.tripId) cur.pendingTrips.push(String(t.tripId));
          }
        }
        // 超窗日期空响应即确认无明细，记入游标避免后续每次同步重复请求
        if (expired && !list.length) cur.emptyDays.push(day);
        steps++;
      }
    }
    cur.pendingTrips = [...new Set(cur.pendingTrips || [])];
    return await commit(cur.dayIdx < cur.activeDays.length ? 'trip_days' : 'details');
  }

  // 阶段 9：逐条补拉缺失的行程详情与轨迹
  if (cur.phase === 'details') {
    while (budget() && cur.pendingTrips.length) {
      const tripId = cur.pendingTrips.shift();
      if (!(await exists(db, 'trip/detail', tripId))) {
        const d = await api.getTripDetail(auth, tripId, vid);
        if (d?.data) await saveRaw(db, 'trip/detail', { tripId, ...d.data }, vid);
        steps++;
      }
      if (!(await exists(db, 'trip/track', tripId))) {
        const t = await api.getTripTrack(auth, tripId, vid);
        if (t?.data) await saveRaw(db, 'trip/track', { tripId, ...t.data }, vid);
        steps++;
      }
    }
    return await commit(cur.pendingTrips.length ? 'details' : 'done');
  }

  // 完成态：下次触发时重回 cars，靠主键去重做增量检查
  const now = new Date().toISOString();
  cur.lastRun = now;
  cur.lastOk = now;
  cur.lastError = null;
  cur.activeDays = [];
  cur.dayIdx = 0;
  cur.phase = 'cars';
  await setState(db, CURSOR_KEY, cur);
  return cur;
}

async function markError(env, message) {
  const cur = await getState(env.DB, CURSOR_KEY, emptyCursor());
  cur.lastError = String(message);
  cur.lastRun = new Date().toISOString();
  await setState(env.DB, CURSOR_KEY, cur);
}

// 401 恢复阶梯：按候选凭据依次重试当前同步，成功后保存新凭据
async function recoverFrom401(env, current, original) {
  let candidates = [];
  try {
    candidates = await recoverAuthCandidates(current, original);
  } catch { return null; }
  for (const cand of candidates) {
    // Android 配置按公开实现要求先注册本会话独立设备
    if (profileOf(cand) === 'android') await loginDevice(cand);
    try {
      const cur = await runWith(env, cand);
      await saveAuth(env.DB, env.AUTH_SECRET, cand);
      return cur;
    } catch (e) {
      if (e instanceof AuthExpiredError) continue;
      // 单候选的其他异常也继续尝试下一个，避免网络抖动直接放弃恢复
    }
  }
  return null;
}

export async function syncStep(env, skipRefresh = false) {
  const original = await loadAuth(env.DB, env.AUTH_SECRET);
  if (!original) throw new Error('未绑定小米账号，请先在设置页扫码登录');
  const auth = await validAuth(env, skipRefresh);
  try {
    return await runWith(env, auth);
  } catch (e) {
    if (!(e instanceof AuthExpiredError)) {
      await markError(env, e.message || e);
      throw e;
    }
    const recovered = await recoverFrom401(env, auth, original);
    if (!recovered) {
      const msg = '小米登录态失效，自动恢复失败，请重新扫码';
      await markError(env, msg);
      throw new Error(msg);
    }
    return recovered;
  }
}
