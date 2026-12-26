// 存储层：D1 原格式逐条入库 + 游标/凭据（纯 D1，无 R2 依赖）
import { encryptJson, decryptJson } from './crypto.js';
import { decodeVid } from './xiaomi.js';

const now = () => new Date().toISOString();

export function formatDate(raw) {
  if (raw == null || raw === '') return null;
  if (typeof raw === 'number' && raw > 1e11) {
    return new Date(raw).toISOString().slice(0, 10);
  }
  const s = String(raw);
  if (/^\d{8}$/.test(s)) return `${s.slice(0, 4)}-${s.slice(2, 4)}-${s.slice(4, 6)}`;
  if (/^\d{6}$/.test(s)) return `${s.slice(0, 4)}-${s.slice(2, 4)}`;
  if (/^\d{4}-\d{2}-\d{2}/.test(s)) return s.slice(0, 10);
  if (/^\d{4}-\d{2}$/.test(s)) return s.slice(0, 7);
  return null;
}

// 按接口来源提取稳定业务主键与业务日期（保留小米原始字段，不臆造）
export function metaFor(source, obj, vid) {
  const o = obj && typeof obj === 'object' ? obj : {};
  const d = o.data && typeof o.data === 'object' ? o.data : o;
  let bizKey = '';
  let occurredOn = null;

  switch (source) {
    case 'getUserCarListV3':
      bizKey = decodeVid(o) || o.carPlate || o.carName || '';
      break;
    case 'queryTripMonths':
      bizKey = 'catalog';
      break;
    case 'queryMonthStats':
      bizKey = String(o.month || d.month || vid || '');
      occurredOn = formatDate(bizKey);
      break;
    case 'trip/dataPage':
      bizKey = 'summary';
      break;
    case 'trip/list':
      bizKey = String(o.dayStr || o.tripId || '');
      occurredOn = formatDate(o.dayStr || o.tripStartTime || o.startTime);
      break;
    case 'trip/detail':
    case 'trip/track':
      bizKey = String(o.tripId || d.tripId || '');
      occurredOn = formatDate(o.tripStartTime || o.startTime || o.createTime);
      break;
    case 'queryChargeMonths':
      bizKey = 'months';
      break;
    case 'charge/month':
      bizKey = String(o.month || '');
      occurredOn = formatDate(o.month);
      break;
    case 'charge/record':
      bizKey = String(o.chargeId || `${o.startTime}_${o.energy}`);
      occurredOn = formatDate(o.startTime);
      break;
    case 'parking-spot':
      bizKey = 'parking';
      break;
    case 'refreshResults':
      bizKey = 'latest';
      break;
    default:
      for (const k of ['tripId', 'chargeId', 'id', 'recordId', 'month', 'date']) {
        if (o[k] != null) { bizKey = String(o[k]); break; }
      }
      occurredOn = formatDate(o.date || o.startTime || o.day || o.month || o.statisticsMonth);
  }
  if (!bizKey) bizKey = `${vid || ''}:${occurredOn || crypto.randomUUID()}`;
  return { bizKey, occurredOn };
}

const UPSERT = `INSERT INTO raw_records (source, biz_key, vid, occurred_on, raw_json, first_seen, updated_at)
 VALUES (?, ?, ?, ?, ?, ?, ?)
 ON CONFLICT(source, biz_key) DO UPDATE SET
   raw_json = excluded.raw_json,
   vid = COALESCE(excluded.vid, raw_records.vid),
   occurred_on = COALESCE(excluded.occurred_on, raw_records.occurred_on),
   updated_at = excluded.updated_at`;

// 逐条保存一个原始对象（UPSERT，幂等去重，raw_json 不裁剪任何字段）
export async function saveRaw(db, source, obj, vid = null) {
  const { bizKey, occurredOn } = metaFor(source, obj, vid);
  const ts = now();
  await db.prepare(UPSERT).bind(source, bizKey, vid, occurredOn, JSON.stringify(obj), ts, ts).run();
  return bizKey;
}

// 批量保存同一接口的原始对象（单次 batch 控制体量）
export async function saveRawBatch(db, source, items, vid = null) {
  if (!Array.isArray(items) || !items.length) return 0;
  const ts = now();
  for (let i = 0; i < items.length; i += 40) {
    const stmts = items.slice(i, i + 40).map(obj => {
      const { bizKey, occurredOn } = metaFor(source, obj, vid);
      return db.prepare(UPSERT).bind(source, bizKey, vid, occurredOn, JSON.stringify(obj), ts, ts);
    });
    await db.batch(stmts);
  }
  return items.length;
}

export async function exists(db, source, bizKey) {
  const r = await db.prepare('SELECT 1 FROM raw_records WHERE source=? AND biz_key=? LIMIT 1').bind(source, bizKey).first();
  return !!r;
}

export async function getState(db, key, fallback = null) {
  const r = await db.prepare('SELECT value FROM sync_state WHERE key = ?').bind(key).first();
  return r?.value ? JSON.parse(r.value) : fallback;
}

export async function setState(db, key, value) {
  await db.prepare(
    `INSERT INTO sync_state (key, value, updated_at) VALUES (?, ?, ?)
     ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at`
  ).bind(key, JSON.stringify(value), now()).run();
}

export async function loadAuth(db, secret) {
  const r = await db.prepare('SELECT cipher FROM auth_state WHERE id = 1').first();
  if (!r?.cipher) return null;
  return decryptJson(r.cipher, secret);
}

export async function saveAuth(db, secret, auth) {
  const cipher = await encryptJson(auth, secret);
  await db.prepare(
    `INSERT INTO auth_state (id, cipher, updated_at) VALUES (1, ?, ?)
     ON CONFLICT(id) DO UPDATE SET cipher = excluded.cipher, updated_at = excluded.updated_at`
  ).bind(cipher, now()).run();
}

// 扫码成功但尚未确认设备身份时的临时凭据（加密保存，10 分钟后过期）
export async function savePendingAuth(db, secret, auth) {
  const cipher = await encryptJson(auth, secret);
  await setState(db, 'pending_auth', { cipher, exp: Date.now() + 10 * 60 * 1000 });
}

export async function loadPendingAuth(db, secret) {
  const s = await getState(db, 'pending_auth');
  if (!s?.cipher || !s.exp || s.exp < Date.now()) return null;
  try { return await decryptJson(s.cipher, secret); } catch { return null; }
}

export async function clearPendingAuth(db) {
  await setState(db, 'pending_auth', null);
}

// 从已入库的车辆列表原始记录重建 vehicles 快照（导入备份后调用）
export async function rebuildVehicles(db) {
  const rows = await db.prepare("SELECT raw_json FROM raw_records WHERE source='getUserCarListV3' ORDER BY id").all();
  let count = 0;
  for (const row of rows.results || []) {
    try {
      const car = JSON.parse(row.raw_json);
      const vid = await saveVehicle(db, car);
      if (vid) count++;
    } catch { /* 跳过损坏记录 */ }
  }
  return count;
}

export async function saveVehicle(db, car) {
  const vid = decodeVid(car);
  await db.prepare(
    `INSERT INTO vehicles (vid, car_model, car_plate, vin, raw_json, updated_at)
     VALUES (?, ?, ?, ?, ?, ?)
     ON CONFLICT(vid) DO UPDATE SET
       car_model=excluded.car_model, car_plate=excluded.car_plate,
       vin=excluded.vin, raw_json=excluded.raw_json, updated_at=excluded.updated_at`
  ).bind(
    vid, car.carModel || '', car.carPlate || '', car.vin || '',
    JSON.stringify(car), now()
  ).run();
  return vid;
}
