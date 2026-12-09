/**
 * ระบบบันทึกการมาโรงเรียนสาย และการลาของนักเรียน โรงเรียนมวกเหล็ก — Cloudflare Worker + D1
 *
 *   POST /api   { a: 'public' | 'login' | 'sync' | 'save' | 'getCode' | 'setCode', ... }
 *   อื่น ๆ      หน้าเว็บ (public/index.html สร้างด้วย node build.mjs)
 *
 * ประหยัดการอ่านฐานข้อมูล:
 *   ทุกการบันทึกเพิ่มเลขลำดับ seq 1 ครั้ง และติดเลขนี้ไว้ที่แถวที่เปลี่ยน (rows.ts) / แถวที่ลบ (dels.ts)
 *   หน้าเว็บส่ง seq ล่าสุดที่มีมา → ได้รับเฉพาะแถวที่เปลี่ยนหลังจากนั้น (ไม่มีอะไรเปลี่ยน = อ่าน 1 แถว)
 *   epoch เปลี่ยนเมื่อนำเข้าข้อมูลใหม่ทั้งหมด (backup-to-sql) → หน้าเว็บโหลดใหม่ทั้งหมด
 *
 * สิทธิ์:  ผู้ดูแล = ชื่อผู้ใช้ admin · ครู = ชื่อผู้ใช้ teacher (ใช้ร่วมกันทุกคน)
 *         รหัสผ่านเริ่มต้นตั้งเป็นค่าลับของ Worker:  wrangler secret put ADMIN_PASSWORD / TEACHER_PASSWORD
 *         ผู้ดูแลเปลี่ยนรหัสผ่านครูได้จากหน้าเว็บ (เก็บใน D1) · เปลี่ยนรหัสผ่านแล้วเครื่องเดิมต้องเข้าสู่ระบบใหม่
 *         ครูบันทึก/แก้/ยกเลิกได้เฉพาะรายการมาสายและการลาที่บันทึกจากเครื่องตัวเอง · ข้อมูลอื่นแก้ได้เฉพาะผู้ดูแล
 */
const PARTS = ['settings', 'terms', 'classes', 'students', 'teachers', 'lates', 'leaves'];
const TABLES = PARTS.slice(1);
const OWNED = ['lates', 'leaves'];  // ครูบันทึกได้ · นักเรียน 1 คนบันทึกได้วันละ 1 รายการต่อระบบ
const BRAND_KEYS = ['title', 'school', 'logo', 'theme'];
const FAIL_LIMIT = 30;            // ใส่รหัสผิดเกินจำนวนนี้ใน 10 นาที → ล็อกชั่วคราว
const CHUNK = 800000;             // ขนาดข้อมูลต่อคำสั่ง SQL (D1 จำกัดค่าละ 2 MB)
const MAX_BODY = 8 * 1024 * 1024;
const PW_TTL = 60000;             // จำรหัสผ่านไว้ในหน่วยความจำ 1 นาที (ไม่ต้องอ่านฐานข้อมูลทุกคำขอ)
const enc = new TextEncoder();
const SEQ = "(SELECT CAST(v AS INTEGER) FROM kv WHERE k='seq')";

export default {
  async fetch(req, env) {
    const url = new URL(req.url);
    if (url.pathname === '/api' || url.pathname === '/api/') {
      if (req.method === 'OPTIONS') return new Response(null, { status: 204, headers: CORS });
      if (req.method !== 'POST') return out({ ok: true, app: 'mwlate' });
      let res;
      try {
        if ((+req.headers.get('content-length') || 0) > MAX_BODY) throw E('too_large');
        let q; try { q = JSON.parse(await req.text()); } catch { throw E('bad_json'); }
        const fn = API[q && q.a];
        if (!fn) throw E('bad_action');
        res = (await fn(q, env)) || {};
        if (typeof res === 'string') return out(res);   // ข้อมูลที่ประกอบเป็น JSON ไว้แล้ว (sync)
        res.ok = true;
      } catch (x) {
        if (!x || !x.code) console.error(x);
        res = { ok: false, error: (x && x.code) || 'server', message: String((x && x.message) || x) };
      }
      return out(res);
    }
    return env.ASSETS ? env.ASSETS.fetch(req) : new Response('Not found', { status: 404 });
  },
};

const CORS = { 'access-control-allow-origin': '*', 'access-control-allow-methods': 'POST, GET, OPTIONS', 'access-control-allow-headers': 'content-type', 'access-control-max-age': '86400' };
const out = (o) => new Response(typeof o === 'string' ? o : JSON.stringify(o), { headers: { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store', ...CORS } });
const E = (code, msg) => Object.assign(new Error(msg || code), { code });

/* ---------------- คำสั่ง ---------------- */
const API = {
  // ข้อมูลหน้าเข้าสู่ระบบ (ชื่อโรงเรียน โลโก้ ธีม) — ไม่ต้องเข้าสู่ระบบ
  async public(q, env) {
    const r = await env.DB.prepare(`SELECT id, data FROM rows WHERE tbl='settings' AND id IN (${BRAND_KEYS.map(() => '?').join(',')})`).bind(...BRAND_KEYS).all();
    const brand = {};
    for (const x of r.results) { try { brand[x.id] = JSON.parse(x.data); } catch { } }
    return { brand, hasCode: !!(await teacherPw(env)) };
  },
  async login(q, env) {
    await guard(env);
    const u = String(q.u || '').trim().toLowerCase(), p = String(q.p || '');
    if (u === 'admin') {
      const pw = await adminPw(env);
      if (!pw) throw E('no_admin');
      if (same(p, pw)) return { token: await issue(env, 'admin', 'admin'), role: 'admin' };
    } else if (u === 'teacher') {
      const pw = await teacherPw(env);
      if (!pw) throw E('no_code');
      if (same(p, pw)) return { token: await issue(env, 'teacher', crypto.randomUUID()), role: 'teacher' };
    }
    await failed(env); throw E('bad_login');
  },
  // รับข้อมูล: since = seq ล่าสุดที่หน้าเว็บมี (0 = ทั้งหมด), epoch = รุ่นของฐานข้อมูลที่หน้าเว็บมี
  async sync(q, env) { await auth(env, q.t); return pull(env, Math.max(0, +q.since || 0), String(q.epoch || '')); },
  async save(q, env) { const who = await auth(env, q.t); return save(env, who, q.ch || {}); },
  // รหัสผ่านของชื่อผู้ใช้ teacher (ผู้ดูแลดู/เปลี่ยนได้จากหน้าเว็บ)
  async getCode(q, env) { await auth(env, q.t, 'admin'); return { code: await teacherPw(env) }; },
  async setCode(q, env) {
    await auth(env, q.t, 'admin');
    const c = String(q.code || '').trim();
    if (c.length < 6) throw E('short_code');
    await kvSet(env, 'teacher_pw', c);
    PWC = null;
    return {};
  },
  // หน้าเว็บรุ่นเก่าที่ยังเปิดค้างไว้ (ก่อนรองรับ sync) — ตอบแบบเดิมเพื่อไม่ให้ค้าง จนกว่าจะรีเฟรชหน้า
  async revs(q, env) { await auth(env, q.t); const s = String((await head(env)).seq); return { revs: Object.fromEntries(PARTS.map((k) => [k, s])) }; },
  async load(q, env) {
    await auth(env, q.t);
    const j = JSON.parse(await pull(env, 0, ''));
    return { revs: Object.fromEntries(PARTS.map((k) => [k, String(j.seq)])), data: j.data };
  },
};

/* ---------------- รับข้อมูล (เฉพาะที่เปลี่ยน) ---------------- */
const head = async (env) => {
  const r = await env.DB.prepare("SELECT (SELECT v FROM kv WHERE k='seq') AS seq, (SELECT v FROM kv WHERE k='epoch') AS epoch").first();
  return { seq: +(r && r.seq) || 0, epoch: (r && r.epoch) || '' };
};
// ให้ฐานข้อมูลประกอบ JSON เอง (ไม่ต้องแปลงข้อมูลนักเรียนนับพันแถวใน Worker)
const ROWS_JSON = (where) => `SELECT tbl, CASE WHEN tbl='settings' THEN '{' || group_concat(json_quote(id) || ':' || data, ',') || '}'
                    ELSE '[' || group_concat(data, ',') || ']' END AS j
    FROM (SELECT tbl, id, data FROM rows ${where} ORDER BY tbl, rowid) GROUP BY tbl`;
const HEAD_SQL = "SELECT (SELECT v FROM kv WHERE k='seq') AS seq, (SELECT v FROM kv WHERE k='epoch') AS epoch";
async function pull(env, since, epoch) {
  const DB = env.DB;
  let full = !since || !epoch, res;
  if (!full) {
    // อ่านเลขลำดับ + แถวที่เปลี่ยน + แถวที่ลบ ในชุดเดียว (ข้อมูลตรงกัน ณ เวลาเดียว) · epoch ไม่ตรง → ไม่อ่านแถว
    const ok = "AND (SELECT v FROM kv WHERE k='epoch') = ?2";
    res = await DB.batch([
      DB.prepare(HEAD_SQL),
      DB.prepare(ROWS_JSON(`WHERE ts > ?1 ${ok}`)).bind(since, epoch),
      DB.prepare(`SELECT tbl, json_group_array(id) AS j FROM dels WHERE ts > ?1 ${ok} GROUP BY tbl`).bind(since, epoch),
    ]);
    if ((res[0].results[0] || {}).epoch !== epoch) full = true;
  }
  if (full) res = await DB.batch([DB.prepare(HEAD_SQL), DB.prepare(ROWS_JSON(''))]);
  const h = res[0].results[0] || {};
  const got = Object.fromEntries(res[1].results.map((x) => [x.tbl, x.j]));
  const data = (full ? PARTS : PARTS.filter((k) => got[k])).map((k) => JSON.stringify(k) + ':' + (got[k] || (k === 'settings' ? '{}' : '[]'))).join(',');
  const dels = full ? '' : res[2].results.map((x) => JSON.stringify(x.tbl) + ':' + x.j).join(',');
  return `{"ok":true,"seq":${+h.seq || 0},"epoch":${JSON.stringify(h.epoch || '')},"full":${full},"data":{${data}},"dels":{${dels}}}`;
}

/* ---------------- kv / รหัสผ่าน / โทเค็น ---------------- */
const kvGet = (env, k) => env.DB.prepare('SELECT v FROM kv WHERE k=?').bind(k).first('v');
const kvSet = (env, k, v) => env.DB.prepare('INSERT INTO kv (k, v) VALUES (?, ?) ON CONFLICT(k) DO UPDATE SET v=excluded.v').bind(k, String(v)).run();
let PWC = null;
async function pws(env) {
  if (PWC && Date.now() - PWC.at < PW_TTL) return PWC;
  const r = await env.DB.prepare("SELECT k, v FROM kv WHERE k IN ('admin_pw', 'teacher_pw')").all();
  const m = Object.fromEntries(r.results.map((x) => [x.k, x.v]));
  return (PWC = { at: Date.now(), admin: m.admin_pw || env.ADMIN_PASSWORD || '', teacher: m.teacher_pw || env.TEACHER_PASSWORD || '' });
}
const adminPw = async (env) => (await pws(env)).admin;
const teacherPw = async (env) => (await pws(env)).teacher;
let SECRET = null;
async function secret(env) {
  if (SECRET) return SECRET;
  const fresh = [...crypto.getRandomValues(new Uint8Array(32))].map((b) => b.toString(16).padStart(2, '0')).join('');
  await env.DB.prepare('INSERT OR IGNORE INTO kv (k, v) VALUES (?, ?)').bind('secret', fresh).run();
  return (SECRET = await kvGet(env, 'secret'));
}
async function sign(env, s) {
  const key = await crypto.subtle.importKey('raw', enc.encode(await secret(env)), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
  const b = new Uint8Array(await crypto.subtle.sign('HMAC', key, enc.encode(s)));
  return btoa(String.fromCharCode(...b)).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}
function same(a, b) { // เทียบแบบใช้เวลาคงที่
  a = String(a); b = String(b);
  let d = a.length ^ b.length;
  for (let i = 0; i < Math.max(a.length, b.length); i++) d |= (a.charCodeAt(i) || 0) ^ (b.charCodeAt(i) || 0);
  return d === 0;
}
// เลขรุ่นรหัสผ่านในโทเค็น: เปลี่ยนรหัสผ่าน → โทเค็นเดิมใช้ไม่ได้
const pwVer = async (env, role) => (await sign(env, (role === 'admin' ? 'pw:' : 'tpw:') + (role === 'admin' ? await adminPw(env) : await teacherPw(env)))).slice(0, 12);
async function issue(env, role, dev) {
  const exp = Date.now() + 100 * 365 * 864e5;   // อยู่ในระบบตลอด (จนกว่าจะออกจากระบบ/เปลี่ยนรหัสผ่าน)
  const body = [role, dev, exp, await pwVer(env, role)].join('.');
  return body + '.' + (await sign(env, body));
}
async function auth(env, t, need) {
  const p = String(t || '').split('.');
  if (p.length !== 5 || !['admin', 'teacher'].includes(p[0]) || +p[2] < Date.now()) throw E('auth');
  if (!same(await sign(env, p.slice(0, 4).join('.')), p[4])) throw E('auth');
  if (p[0] === 'teacher' && !(await teacherPw(env))) throw E('auth');
  if (p[3] !== (await pwVer(env, p[0]))) throw E('auth');
  if (need === 'admin' && p[0] !== 'admin') throw E('forbidden');
  return { role: p[0], dev: p[1] };
}
async function guard(env) {
  const f = JSON.parse((await kvGet(env, 'fails')) || '{"n":0,"t":0}');
  if (f.n >= FAIL_LIMIT && Date.now() - f.t < 600000) throw E('locked');
}
async function failed(env) {
  const f = JSON.parse((await kvGet(env, 'fails')) || '{"n":0,"t":0}');
  await kvSet(env, 'fails', JSON.stringify(Date.now() - f.t > 600000 ? { n: 1, t: Date.now() } : { n: f.n + 1, t: f.t }));
}

/* ---------------- บันทึกการเปลี่ยนแปลง ---------------- */
// แบ่งรายการเป็นก้อน (ไม่เกิน CHUNK ตัวอักษร) เพื่อส่งเป็นพารามิเตอร์ JSON ของคำสั่ง SQL
function chunks(list) {
  const out = []; let cur = [], size = 0;
  for (const x of list) { const s = JSON.stringify(x).length; if (cur.length && size + s > CHUNK) { out.push(cur); cur = []; size = 0; } cur.push(x); size += s; }
  if (cur.length) out.push(cur);
  return out;
}
const upsertStmts = (env, tbl, list) => chunks(list).map((c) => env.DB.prepare(
  `INSERT INTO rows (tbl, id, data, uk, ts) SELECT ?1, json_extract(value, '$[0]'), json_extract(value, '$[1]'), json_extract(value, '$[2]'), ${SEQ} FROM json_each(?2) WHERE true
   ON CONFLICT(tbl, id) DO UPDATE SET data=excluded.data, uk=excluded.uk, ts=excluded.ts`).bind(tbl, JSON.stringify(c)));
// ลบแถว + จดไว้ในตาราง dels เพื่อให้เครื่องอื่นลบตาม
const deleteStmts = (env, tbl, ids) => chunks(ids).flatMap((c) => [
  env.DB.prepare(`INSERT INTO dels (tbl, id, ts) SELECT ?1, value, ${SEQ} FROM json_each(?2) WHERE true ON CONFLICT(tbl, id) DO UPDATE SET ts=excluded.ts`).bind(tbl, JSON.stringify(c)),
  env.DB.prepare('DELETE FROM rows WHERE tbl=?1 AND id IN (SELECT value FROM json_each(?2))').bind(tbl, JSON.stringify(c)),
]);
const dupKey = (o) => (o.studentId === undefined || !o.date ? null : o.studentId + '|' + o.date);

async function save(env, who, ch) {
  const admin = who.role === 'admin';
  const stmts = [], fix = {};
  let skipped = 0;
  if (ch.settings) {
    if (!admin) throw E('forbidden');
    const set = ch.settings.set || {}, del = (ch.settings.del || []).map(String);
    const up = Object.keys(set).filter((k) => set[k] !== null && set[k] !== undefined).map((k) => [k, JSON.stringify(set[k]), null]);
    const gone = del.concat(Object.keys(set).filter((k) => set[k] === null || set[k] === undefined));
    stmts.push(...upsertStmts(env, 'settings', up), ...deleteStmts(env, 'settings', gone));
  }
  const rows = ch.rows || {};
  for (const k of TABLES) {
    if (!rows[k]) continue;
    if (!admin && !OWNED.includes(k)) throw E('forbidden');
    const r = await planTable(env, k, rows[k].up || [], rows[k].del || [], who);
    skipped += r.rej.length;
    // รายการที่ไม่ได้บันทึก → ส่งค่าในฐานข้อมูลกลับไปให้หน้าเว็บแก้ให้ตรง
    if (r.rej.length) fix[k] = { up: r.rej.map(([, o]) => o).filter(Boolean), del: r.rej.filter(([, o]) => !o).map(([id]) => id) };
    stmts.push(...deleteStmts(env, k, r.del), ...upsertStmts(env, k, r.up));
  }
  if (!stmts.length) { const h = await head(env); return { seq: h.seq, base: h.seq, skipped, fix }; }
  stmts.unshift(
    env.DB.prepare("INSERT OR IGNORE INTO kv (k, v) VALUES ('seq', '0')"),
    env.DB.prepare("UPDATE kv SET v = CAST(v AS INTEGER) + 1 WHERE k='seq' RETURNING v"));
  let seq;
  try { seq = +(await env.DB.batch(stmts))[1].results[0].v; }
  catch (e) {
    // มีเครื่องอื่นบันทึกนักเรียนคนเดียวกันวันเดียวกันพร้อมกัน → ไม่บันทึกชุดนี้ ให้หน้าเว็บโหลดข้อมูลใหม่
    if (!/UNIQUE/i.test(String(e && e.message))) throw e;
    return { again: true, skipped: skipped + 1 };
  }
  // base = seq ก่อนการบันทึกนี้ (หน้าเว็บที่มี seq = base อยู่แล้ว ไม่ต้องโหลดอะไรเพิ่ม)
  const legacy = (v) => Object.fromEntries(PARTS.map((k) => [k, String(v)]));
  return { seq, base: seq - 1, skipped, fix, prev: legacy(seq - 1), revs: legacy(seq) };
}
// เทียบกับข้อมูลในฐานข้อมูล: ตรวจสิทธิ์ของครู และกันการบันทึกนักเรียนซ้ำในวันเดียวกัน
async function planTable(env, k, up, del, who) {
  const teacher = who.role !== 'admin', owned = OWNED.includes(k);
  up = up.filter((o) => o && o.id !== undefined && o.id !== null);
  const ids = [...new Set(up.map((o) => String(o.id)).concat(del.map(String)))];
  const old = new Map(), taken = new Map();
  for (const c of chunks(ids)) {
    const r = await env.DB.prepare('SELECT id, data FROM rows WHERE tbl=?1 AND id IN (SELECT value FROM json_each(?2))').bind(k, JSON.stringify(c)).all();
    r.results.forEach((x) => old.set(x.id, JSON.parse(x.data)));
  }
  if (owned) {
    const keys = [...new Set(up.map(dupKey).filter(Boolean))];
    for (const c of chunks(keys)) {
      const r = await env.DB.prepare('SELECT id, uk FROM rows WHERE tbl=?1 AND uk IN (SELECT value FROM json_each(?2))').bind(k, JSON.stringify(c)).all();
      r.results.forEach((x) => taken.set(x.uk, x.id));
    }
  }
  const server = new Map(old);   // ค่าก่อนแก้ (ใช้ส่งกลับเมื่อไม่ได้บันทึก)
  const rej = [], outDel = [], outUp = new Map();
  const reject = (id) => rej.push([id, server.get(id) || null]);
  for (const id0 of del) {
    const id = String(id0), o = old.get(id);
    if (!o) continue;
    if (teacher && o.by !== who.dev) { reject(id); continue; }
    if (owned && taken.get(dupKey(o)) === id) taken.delete(dupKey(o));
    old.delete(id); outDel.push(id);
  }
  for (const row of up) {
    const id = String(row.id), prevRow = old.get(id), o = {};
    if (teacher && (owned ? prevRow && prevRow.by !== who.dev : true)) { reject(id); continue; }
    for (const f of Object.keys(row)) if (f !== 'by' && row[f] !== null && row[f] !== undefined && row[f] !== '') o[f] = row[f];
    o.id = id;
    let uk = null;
    if (owned) {
      o.by = prevRow ? prevRow.by : (teacher ? who.dev : 'admin');   // ผู้บันทึก (ใช้ตรวจสิทธิ์แก้/ยกเลิกของครู)
      uk = dupKey(o);
      const hit = uk && taken.get(uk);
      if (hit && hit !== id && !outDel.includes(hit)) { reject(id); continue; }   // นักเรียนคนนี้ถูกบันทึกวันนี้แล้ว
      if (prevRow && taken.get(dupKey(prevRow)) === id) taken.delete(dupKey(prevRow));
      if (uk) taken.set(uk, id);
    }
    const i = outDel.indexOf(id); if (i >= 0) outDel.splice(i, 1);
    old.set(id, o); outUp.set(id, [id, JSON.stringify(o), uk]);
  }
  return { up: [...outUp.values()], del: outDel, rej };
}
