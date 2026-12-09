/**
 * ระบบบันทึกการมาโรงเรียนสาย โรงเรียนมวกเหล็ก — Cloudflare Worker + D1
 *
 *   POST /api   รับคำสั่งแบบเดียวกับ Apps Script เดิม: { a: 'public' | 'login' | 'revs' | 'load' | 'save' | 'getCode' | 'setCode', ... }
 *   อื่น ๆ      หน้าเว็บ (public/index.html สร้างด้วย node build.mjs)
 *
 * สิทธิ์:  ผู้ดูแล = ชื่อผู้ใช้ admin · ครู = ชื่อผู้ใช้ teacher (ใช้ร่วมกันทุกคน)
 *         รหัสผ่านเริ่มต้นตั้งเป็นค่าลับของ Worker:  wrangler secret put ADMIN_PASSWORD / TEACHER_PASSWORD
 *         ผู้ดูแลเปลี่ยนรหัสผ่านครูได้จากหน้าเว็บ (เก็บใน D1) · เปลี่ยนรหัสผ่านแล้วเครื่องเดิมต้องเข้าสู่ระบบใหม่
 *         ครูบันทึก/ยกเลิกได้เฉพาะรายการมาสายที่ตัวเองบันทึก · ข้อมูลอื่นแก้ได้เฉพาะผู้ดูแล
 */
const PARTS = ['settings', 'terms', 'classes', 'students', 'teachers', 'lates'];
const TABLES = PARTS.slice(1);
const BRAND_KEYS = ['title', 'school', 'logo', 'theme'];
const FAIL_LIMIT = 30;            // ใส่รหัสผิดเกินจำนวนนี้ใน 10 นาที → ล็อกชั่วคราว
const CHUNK = 800000;             // ขนาดข้อมูลต่อคำสั่ง SQL (D1 จำกัดค่าละ 2 MB)
const MAX_BODY = 8 * 1024 * 1024;
const enc = new TextEncoder();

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
        if (typeof res === 'string') return out(res);   // ข้อมูลที่ประกอบเป็น JSON ไว้แล้ว (load)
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
  async revs(q, env) { await auth(env, q.t); return { revs: await revs(env) }; },
  async load(q, env) {
    await auth(env, q.t);
    const want = (Array.isArray(q.tables) ? q.tables : PARTS).filter((k) => PARTS.includes(k));
    const rv = await revs(env);   // อ่านเลขเวอร์ชันก่อนข้อมูล เพื่อไม่พลาดการเปลี่ยนแปลงระหว่างอ่าน
    // ให้ฐานข้อมูลประกอบ JSON เอง (ไม่ต้องแปลงข้อมูลนักเรียนนับพันแถวใน Worker)
    const r = await env.DB.prepare(
      `SELECT tbl, CASE WHEN tbl='settings' THEN '{' || group_concat(json_quote(id) || ':' || data, ',') || '}'
                        ELSE '[' || group_concat(data, ',') || ']' END AS j
         FROM (SELECT tbl, id, data FROM rows WHERE tbl IN (SELECT value FROM json_each(?1)) ORDER BY tbl, rowid)
        GROUP BY tbl`).bind(JSON.stringify(want)).all();
    const got = Object.fromEntries(r.results.map((x) => [x.tbl, x.j]));
    const data = want.map((k) => JSON.stringify(k) + ':' + (got[k] || (k === 'settings' ? '{}' : '[]'))).join(',');
    return `{"ok":true,"revs":${JSON.stringify(rv)},"data":{${data}}}`;
  },
  async save(q, env) { const who = await auth(env, q.t); return save(env, who, q.ch || {}); },
  // รหัสผ่านของชื่อผู้ใช้ teacher (ผู้ดูแลดู/เปลี่ยนได้จากหน้าเว็บ)
  async getCode(q, env) { await auth(env, q.t, 'admin'); return { code: await teacherPw(env) }; },
  async setCode(q, env) {
    await auth(env, q.t, 'admin');
    const c = String(q.code || '').trim();
    if (c.length < 6) throw E('short_code');
    await kvSet(env, 'teacher_pw', c);
    return {};
  },
};

/* ---------------- kv / รหัสผ่าน / โทเค็น ---------------- */
const kvGet = (env, k) => env.DB.prepare('SELECT v FROM kv WHERE k=?').bind(k).first('v');
const kvSet = (env, k, v) => env.DB.prepare('INSERT INTO kv (k, v) VALUES (?, ?) ON CONFLICT(k) DO UPDATE SET v=excluded.v').bind(k, String(v)).run();
const adminPw = async (env) => (await kvGet(env, 'admin_pw')) || env.ADMIN_PASSWORD || '';
const teacherPw = async (env) => (await kvGet(env, 'teacher_pw')) || env.TEACHER_PASSWORD || '';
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
async function revs(env) {
  const r = await env.DB.prepare("SELECT k, v FROM kv WHERE k LIKE 'rev:%'").all();
  const m = Object.fromEntries(r.results.map((x) => [x.k.slice(4), x.v]));
  return Object.fromEntries(PARTS.map((k) => [k, m[k] || '0']));
}
const bumpStmt = (env, k) => env.DB.prepare('INSERT INTO kv (k, v) VALUES (?, ?) ON CONFLICT(k) DO UPDATE SET v=excluded.v').bind('rev:' + k, Date.now() + '-' + Math.floor(Math.random() * 1e6));

/* ---------------- บันทึกการเปลี่ยนแปลง ---------------- */
// แบ่งรายการเป็นก้อน (ไม่เกิน CHUNK ตัวอักษร) เพื่อส่งเป็นพารามิเตอร์ JSON ของคำสั่ง SQL
function chunks(list) {
  const out = []; let cur = [], size = 0;
  for (const x of list) { const s = JSON.stringify(x).length; if (cur.length && size + s > CHUNK) { out.push(cur); cur = []; size = 0; } cur.push(x); size += s; }
  if (cur.length) out.push(cur);
  return out;
}
const upsertStmts = (env, tbl, list) => chunks(list).map((c) => env.DB.prepare(
  `INSERT INTO rows (tbl, id, data, uk) SELECT ?1, json_extract(value, '$[0]'), json_extract(value, '$[1]'), json_extract(value, '$[2]') FROM json_each(?2) WHERE true
   ON CONFLICT(tbl, id) DO UPDATE SET data=excluded.data, uk=excluded.uk`).bind(tbl, JSON.stringify(c)));
const deleteStmts = (env, tbl, ids) => chunks(ids).map((c) => env.DB.prepare(
  'DELETE FROM rows WHERE tbl=?1 AND id IN (SELECT value FROM json_each(?2))').bind(tbl, JSON.stringify(c)));
const dupKey = (o) => (o.studentId === undefined || !o.date ? null : o.studentId + '|' + o.date);

async function save(env, who, ch) {
  const prev = await revs(env), admin = who.role === 'admin';
  const stmts = [], bumped = new Set();
  let skipped = 0;
  if (ch.settings) {
    if (!admin) throw E('forbidden');
    const set = ch.settings.set || {}, del = (ch.settings.del || []).map(String);
    const up = Object.keys(set).filter((k) => set[k] !== null && set[k] !== undefined).map((k) => [k, JSON.stringify(set[k]), null]);
    const gone = del.concat(Object.keys(set).filter((k) => set[k] === null || set[k] === undefined));
    stmts.push(...upsertStmts(env, 'settings', up), ...deleteStmts(env, 'settings', gone));
    bumped.add('settings');
  }
  const rows = ch.rows || {};
  for (const k of TABLES) {
    if (!rows[k]) continue;
    if (!admin && k !== 'lates') throw E('forbidden');
    const r = await planTable(env, k, rows[k].up || [], rows[k].del || [], who);
    skipped += r.skipped;
    if (!r.up.length && !r.del.length) continue;
    stmts.push(...deleteStmts(env, k, r.del), ...upsertStmts(env, k, r.up));
    bumped.add(k);
  }
  if (stmts.length) {
    bumped.forEach((k) => stmts.push(bumpStmt(env, k)));
    try { await env.DB.batch(stmts); }
    catch (e) {
      // มีเครื่องอื่นบันทึกนักเรียนคนเดียวกันวันเดียวกันพร้อมกัน → ไม่บันทึกชุดนี้ ให้หน้าเว็บโหลดข้อมูลล่าสุด
      if (!/UNIQUE/i.test(String(e && e.message))) throw e;
      return { prev, revs: await revs(env), skipped: skipped + 1 };
    }
  }
  return { prev, revs: await revs(env), skipped };
}
// เทียบกับข้อมูลในฐานข้อมูล: ตรวจสิทธิ์ของครู และกันการบันทึกนักเรียนซ้ำในวันเดียวกัน
async function planTable(env, k, up, del, who) {
  const teacher = who.role !== 'admin', lates = k === 'lates';
  up = up.filter((o) => o && o.id !== undefined && o.id !== null);
  const ids = [...new Set(up.map((o) => String(o.id)).concat(del.map(String)))];
  const old = new Map(), taken = new Map();
  for (const c of chunks(ids)) {
    const r = await env.DB.prepare('SELECT id, data FROM rows WHERE tbl=?1 AND id IN (SELECT value FROM json_each(?2))').bind(k, JSON.stringify(c)).all();
    r.results.forEach((x) => old.set(x.id, JSON.parse(x.data)));
  }
  if (lates) {
    const keys = [...new Set(up.map(dupKey).filter(Boolean))];
    for (const c of chunks(keys)) {
      const r = await env.DB.prepare('SELECT id, uk FROM rows WHERE tbl=?1 AND uk IN (SELECT value FROM json_each(?2))').bind(k, JSON.stringify(c)).all();
      r.results.forEach((x) => taken.set(x.uk, x.id));
    }
  }
  let skipped = 0;
  const outDel = [], outUp = new Map();
  for (const id0 of del) {
    const id = String(id0), o = old.get(id);
    if (!o) continue;
    if (teacher && o.by !== who.dev) { skipped++; continue; }
    if (lates && taken.get(dupKey(o)) === id) taken.delete(dupKey(o));
    old.delete(id); outDel.push(id);
  }
  for (const row of up) {
    const id = String(row.id), prevRow = old.get(id), o = {};
    if (teacher && prevRow && prevRow.by !== who.dev) { skipped++; continue; }
    for (const f of Object.keys(row)) if (f !== 'by' && row[f] !== null && row[f] !== undefined && row[f] !== '') o[f] = row[f];
    o.id = id;
    let uk = null;
    if (lates) {
      o.by = prevRow ? prevRow.by : (teacher ? who.dev : 'admin');   // ผู้บันทึก (ใช้ตรวจสิทธิ์ยกเลิกของครู)
      uk = dupKey(o);
      const hit = uk && taken.get(uk);
      if (hit && hit !== id && !outDel.includes(hit)) { skipped++; continue; }   // นักเรียนคนนี้ถูกบันทึกวันนี้แล้ว
      if (prevRow && taken.get(dupKey(prevRow)) === id) taken.delete(dupKey(prevRow));
      if (uk) taken.set(uk, id);
    }
    const i = outDel.indexOf(id); if (i >= 0) outDel.splice(i, 1);
    old.set(id, o); outUp.set(id, [id, JSON.stringify(o), uk]);
  }
  return { up: [...outUp.values()], del: outDel, skipped };
}
