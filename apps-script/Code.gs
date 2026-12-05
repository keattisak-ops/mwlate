/**
 * ระบบบันทึกการมาโรงเรียนสาย โรงเรียนมวกเหล็ก — ฐานข้อมูล Google Sheets ผ่าน Google Apps Script
 *
 * ติดตั้ง (ทำครั้งเดียว):
 *   1) วางโค้ดนี้ทับทั้งหมดใน Code.gs แล้วกดบันทึก
 *   2) ใส่รหัสผ่านที่บรรทัด INITIAL_ADMIN_PASSWORD และ INITIAL_TEACHER_PASSWORD
 *   3) เลือกฟังก์ชัน setup แล้วกด Run (อนุญาตสิทธิ์เข้าถึงชีต) → ระบบจะสร้างแผ่นงานและตั้งรหัสผ่านให้
 *   4) Deploy → Manage deployments → แก้ไข (ดินสอ) → Version: New version
 *      Execute as: Me · Who has access: Anyone → Deploy   (ลิงก์ /exec เดิมใช้ต่อได้)
 *
 * สิทธิ์:  ผู้ดูแล = ชื่อผู้ใช้ admin + ADMIN_PASSWORD · ครู = ชื่อผู้ใช้ teacher + TEACHER_PASSWORD (ใช้ร่วมกันทุกคน)
 *         เข้าสู่ระบบครั้งเดียว เครื่องนั้นอยู่ในระบบตลอด จนกว่าจะออกจากระบบหรือเปลี่ยนรหัสผ่าน
 *         ครูบันทึก/ยกเลิกได้เฉพาะรายการมาสายที่ตัวเองบันทึก · ข้อมูลอื่นแก้ได้เฉพาะผู้ดูแล
 */
var SHEET_ID = 'ใส่_ID_ของ_Google_Sheet';   // ส่วนของลิงก์ชีตระหว่าง /d/ กับ /edit
var INITIAL_ADMIN_PASSWORD = '';   // ใส่รหัสผ่านผู้ดูแลก่อนกด Run setup (หรือตั้ง Script property ADMIN_PASSWORD เอง)
var INITIAL_TEACHER_PASSWORD = '';   // รหัสผ่านของชื่อผู้ใช้ teacher (ใส่ก่อนกด Run setup)
var SEED_KEY = '';   // ใช้ชั่วคราวตอนนำเข้ารายชื่อครั้งแรก (ว่าง = ปิด)
var TABLES = ['terms', 'classes', 'students', 'teachers', 'lates'];
var PARTS = ['settings'].concat(TABLES);
var SHEETS = { settings: 'ตั้งค่า', terms: 'ภาคเรียน', classes: 'ชั้นเรียน', students: 'นักเรียน', teachers: 'ครู', lates: 'มาสาย' };
var BRAND_KEYS = ['title', 'school', 'logo', 'theme'];
var CELL_MAX = 45000;   // ความยาวสูงสุดต่อเซลล์ (Google Sheets จำกัด 50,000 ตัวอักษร)
var FAIL_LIMIT = 30;    // ใส่รหัสผิดเกินจำนวนนี้ใน 10 นาที → ล็อกชั่วคราว
var BULK = 40;          // เปลี่ยนเกินจำนวนนี้ในครั้งเดียว → เขียนทั้งแผ่นงานใหม่

/* ---------------- จุดเข้า ---------------- */
function doGet() { return out_({ ok: true, app: 'mwlate' }); }
function doPost(e) {
  var res;
  try {
    var q = JSON.parse((e && e.postData && e.postData.contents) || '{}');
    initPasswords_(false);
    var fn = API_[q.a];
    if (!fn) throw err_('bad_action');
    res = fn(q) || {};
    res.ok = true;
  } catch (x) {
    res = { ok: false, error: (x && x.code) || 'server', message: String((x && x.message) || x) };
  }
  return out_(res);
}
function setup() {
  PARTS.forEach(sheet_);
  secret_();
  initPasswords_(true);
  Logger.log(adminPw_() && teacherPw_() ? 'พร้อมใช้งาน' : 'พร้อมใช้งาน — อย่าลืมตั้งรหัสผ่าน ADMIN_PASSWORD และ TEACHER_PASSWORD');
}

var API_ = {
  // ข้อมูลหน้าใส่รหัส (ชื่อโรงเรียน โลโก้ ธีม) — ไม่ต้องเข้าสู่ระบบ
  public: function () {
    var st = readSettings_(), brand = {};
    BRAND_KEYS.forEach(function (k) { if (st[k] !== undefined) brand[k] = st[k]; });
    return { brand: brand, hasCode: !!teacherPw_() };
  },
  // เข้าสู่ระบบ: admin → ผู้ดูแล · teacher → ครู (โทเค็นไม่หมดอายุ จนกว่าจะเปลี่ยนรหัสผ่าน)
  login: function (q) {
    guard_();
    var u = String(q.u || '').trim().toLowerCase(), p = String(q.p || '');
    if (u === 'admin') {
      if (!adminPw_()) throw err_('no_admin');
      if (p === adminPw_()) return { token: issue_('admin', 'admin'), role: 'admin' };
    } else if (u === 'teacher') {
      if (!teacherPw_()) throw err_('no_code');
      if (p === teacherPw_()) return { token: issue_('teacher', Utilities.getUuid()), role: 'teacher' };
    }
    failed_(); throw err_('bad_login');
  },
  // นำเข้ารายชื่อครั้งแรก: เขียนเฉพาะแผ่นงานที่ยังว่าง (ใช้ได้เมื่อ SEED_KEY ไม่ว่างเท่านั้น)
  seed: function (q) {
    if (!SEED_KEY || String(q.key || '') !== SEED_KEY) throw err_('forbidden');
    var d = q.data || {};
    return locked_(function () {
      var res = {};
      TABLES.forEach(function (k) {
        var rows = d[k] || [], t = readTable_(k);
        if (!rows.length || t.rows.length) { res[k] = 'kept ' + t.rows.length; return; }
        writeAll_(t, rows.map(function (o) { var c = {}; Object.keys(o).forEach(function (f) { c[f] = o[f]; }); c.id = String(o.id); return c; }));
        bump_(k); res[k] = 'added ' + rows.length;
      });
      var st = readSettings_(), add = d.settings || {};
      Object.keys(add).forEach(function (k) { if (st[k] === undefined || k === 'roster' || k === 'staff') st[k] = add[k]; });
      writeSettings_(st); bump_('settings');
      return { result: res };
    });
  },
  revs: function (q) { auth_(q.t); return { revs: revs_() }; },
  load: function (q) {
    auth_(q.t);
    var want = (q.tables || PARTS).filter(function (k) { return PARTS.indexOf(k) >= 0; });
    var revs = revs_(), data = {};   // อ่านเลขเวอร์ชันก่อนข้อมูล เพื่อไม่พลาดการเปลี่ยนแปลงระหว่างอ่าน
    want.forEach(function (k) { data[k] = k === 'settings' ? readSettings_() : readTable_(k).rows; });
    return { data: data, revs: revs };
  },
  save: function (q) {
    var who = auth_(q.t);
    return locked_(function () { return save_(who, q.ch || {}); });
  },
  // รหัสผ่านของชื่อผู้ใช้ teacher (ผู้ดูแลดู/เปลี่ยนได้จากหน้าเว็บ) — เปลี่ยนแล้วครูทุกเครื่องต้องเข้าสู่ระบบใหม่
  getCode: function (q) { auth_(q.t, 'admin'); return { code: teacherPw_() }; },
  setCode: function (q) {
    auth_(q.t, 'admin');
    var c = String(q.code || '').trim();
    if (c.length < 6) throw err_('short_code');
    P_().setProperty('TEACHER_PASSWORD', c);
    return {};
  }
};

/* ---------------- สิทธิ์และโทเค็น ---------------- */
function P_() { return PropertiesService.getScriptProperties(); }
function err_(code, msg) { var e = new Error(msg || code); e.code = code; return e; }
function out_(o) { return ContentService.createTextOutput(JSON.stringify(o)).setMimeType(ContentService.MimeType.JSON); }
function secret_() {
  var p = P_(), s = p.getProperty('SECRET');
  if (!s) { s = Utilities.getUuid() + Utilities.getUuid(); p.setProperty('SECRET', s); }
  return s;
}
function sign_(s) { return Utilities.base64EncodeWebSafe(Utilities.computeHmacSha256Signature(s, secret_())).replace(/=+$/, ''); }
// ใช้รหัสผ่านจาก INITIAL_* เมื่อค่าในโค้ดเปลี่ยน (ครั้งเดียว) — หลังจากนั้นผู้ดูแลเปลี่ยนรหัสผ่านครูจากหน้าเว็บได้ตามปกติ
function initPasswords_(force) {
  var p = P_(), sig = sign_('init:' + INITIAL_ADMIN_PASSWORD + '|' + INITIAL_TEACHER_PASSWORD);
  if (!force && p.getProperty('INIT_SIG') === sig) return;
  if (INITIAL_ADMIN_PASSWORD) p.setProperty('ADMIN_PASSWORD', String(INITIAL_ADMIN_PASSWORD));
  if (INITIAL_TEACHER_PASSWORD) p.setProperty('TEACHER_PASSWORD', String(INITIAL_TEACHER_PASSWORD));
  p.setProperty('INIT_SIG', sig);
}
function adminPw_() { return P_().getProperty('ADMIN_PASSWORD') || INITIAL_ADMIN_PASSWORD || ''; }
function teacherPw_() { return P_().getProperty('TEACHER_PASSWORD') || INITIAL_TEACHER_PASSWORD || ''; }
function adminVer_() { return sign_('pw:' + adminPw_()).slice(0, 12); }   // เปลี่ยนรหัสผ่าน → โทเค็นเดิมใช้ไม่ได้ // เปลี่ยนรหัสผ่าน → โทเค็นเดิมใช้ไม่ได้
function codeVer_() { return sign_('tpw:' + teacherPw_()).slice(0, 12); }
function issue_(role, dev) {
  var exp = Date.now() + 100 * 365 * 864e5;   // อยู่ในระบบตลอด (จนกว่าจะออกจากระบบ/เปลี่ยนรหัสผ่าน)
  var body = [role, dev, exp, role === 'admin' ? adminVer_() : codeVer_()].join('.');
  return body + '.' + sign_(body);
}
function auth_(t, need) {
  var p = String(t || '').split('.');
  if (p.length !== 5 || sign_(p.slice(0, 4).join('.')) !== p[4] || +p[2] < Date.now()) throw err_('auth');
  if (p[0] === 'admin') { if (p[3] !== adminVer_()) throw err_('auth'); }
  else if (p[0] === 'teacher') { if (!teacherPw_() || p[3] !== codeVer_()) throw err_('auth'); }
  else throw err_('auth');
  if (need === 'admin' && p[0] !== 'admin') throw err_('forbidden');
  return { role: p[0], dev: p[1] };
}
function guard_() { if (+(CacheService.getScriptCache().get('fails') || 0) >= FAIL_LIMIT) throw err_('locked'); }
function failed_() { var c = CacheService.getScriptCache(); c.put('fails', String(+(c.get('fails') || 0) + 1), 600); }
function locked_(fn) {
  var lock = LockService.getScriptLock();
  lock.waitLock(30000);
  try { var r = fn(); SpreadsheetApp.flush(); return r; } finally { lock.releaseLock(); }
}
function revs_() {
  var p = P_().getProperties(), r = {};
  PARTS.forEach(function (k) { r[k] = p['REV_' + k] || '0'; });
  return r;
}
function bump_(k) { P_().setProperty('REV_' + k, Date.now() + '-' + Math.floor(Math.random() * 1e6)); }

/* ---------------- แผ่นงาน ---------------- */
var ss__ = null;
function ss_() { return ss__ || (ss__ = SpreadsheetApp.openById(SHEET_ID)); }
function sheet_(k) {
  var ss = ss_(), sh = ss.getSheetByName(SHEETS[k]);
  if (!sh) {
    sh = ss.insertSheet(SHEETS[k]);
    var head = k === 'settings' ? ['key', 'value'] : ['id'];
    var rg = sh.getRange(1, 1, 1, head.length);
    rg.setNumberFormat('@'); rg.setValues([head]);
    sh.setFrozenRows(1);
  }
  return sh;
}
// ค่าในเซลล์: ข้อความเก็บเป็นข้อความล้วน (ไม่ให้ชีตแปลงเป็นวันที่/ตัวเลข/สูตร) · อ็อบเจกต์เก็บเป็น JSON
function enc_(v) {
  if (v === null || v === undefined) return '';
  if (typeof v === 'object') return 'JSON' + JSON.stringify(v);
  if (typeof v === 'string' && (v.charAt(0) === '=' || v.slice(0, 4) === 'JSON')) return 'JSON' + JSON.stringify(v);
  return v;
}
function dec_(v) {
  if (v === '' || v === null || v === undefined) return undefined;
  if (typeof v === 'string' && v.slice(0, 4) === 'JSON') { try { return JSON.parse(v.slice(4)); } catch (e) { return v; } }
  if (v instanceof Date) return Utilities.formatDate(v, Session.getScriptTimeZone(), 'yyyy-MM-dd');
  return v;
}
function fmtOf_(c) { return typeof c === 'string' ? '@' : '0.###############'; }
function readTable_(k) {
  var sh = sheet_(k), lr = sh.getLastRow(), lc = Math.max(1, sh.getLastColumn());
  var all = sh.getRange(1, 1, Math.max(1, lr), lc).getValues();
  var head = all[0].map(String), rows = [], idx = {};
  for (var i = 1; i < all.length; i++) {
    var r = all[i], o = {};
    if (r[0] === '' || r[0] === null) continue;
    for (var j = 0; j < head.length; j++) {
      if (!head[j]) continue;
      var v = dec_(r[j]);
      if (v !== undefined) o[head[j]] = v;
    }
    o.id = String(o.id);
    rows.push(o); idx[o.id] = i + 1;
  }
  return { sh: sh, head: head[0] ? head : ['id'], rows: rows, idx: idx, last: Math.max(1, lr) };
}
function rowOf_(head, o) { return head.map(function (h) { return enc_(o[h]); }); }
function put_(sh, r, c, vals) {
  var rg = sh.getRange(r, c, vals.length, vals[0].length);
  rg.setNumberFormats(vals.map(function (row) { return row.map(fmtOf_); }));
  rg.setValues(vals);
}
function writeAll_(t, rows) {
  var head = t.head.slice();
  rows.forEach(function (o) { Object.keys(o).forEach(function (f) { if (head.indexOf(f) < 0) head.push(f); }); });
  t.sh.clearContents();
  put_(t.sh, 1, 1, [head].concat(rows.map(function (o) { return rowOf_(head, o); })));
}
function saveTable_(k, up, del, who) {
  var teacher = who.role !== 'admin';
  if (teacher && k !== 'lates') throw err_('forbidden');
  var t = readTable_(k), byId = {}, order = [], skipped = 0, n = 0;
  t.rows.forEach(function (o) { byId[o.id] = o; order.push(o.id); });
  var dupKey = function (o) { return o.studentId + '|' + o.date; }, taken = {};
  if (k === 'lates') t.rows.forEach(function (o) { taken[dupKey(o)] = o.id; });
  var gone = {}, touched = {}, added = [];
  (del || []).forEach(function (id) {
    id = String(id); var o = byId[id];
    if (!o) return;
    if (teacher && o.by !== who.dev) { skipped++; return; }
    if (k === 'lates' && taken[dupKey(o)] === id) delete taken[dupKey(o)];
    delete byId[id]; gone[id] = 1; n++;
  });
  (up || []).forEach(function (row) {
    if (!row || row.id === undefined || row.id === null) return;
    var id = String(row.id), old = byId[id], o = {};
    if (teacher && old && old.by !== who.dev) { skipped++; return; }
    Object.keys(row).forEach(function (f) { if (f !== 'by') o[f] = row[f]; });
    o.id = id;
    if (k === 'lates') {
      o.by = old ? old.by : (teacher ? who.dev : 'admin');   // ผู้บันทึก (ใช้ตรวจสิทธิ์ยกเลิกของครู)
      var hit = taken[dupKey(o)];
      if (hit && hit !== id) { skipped++; return; }          // นักเรียนคนนี้ถูกบันทึกวันนี้แล้ว (จากอีกเครื่อง)
      if (old && taken[dupKey(old)] === id) delete taken[dupKey(old)];
      taken[dupKey(o)] = id;
    }
    if (!old) { added.push(id); if (gone[id]) delete gone[id]; }
    byId[id] = o; touched[id] = 1; n++;
  });
  if (!n) return { changed: false, skipped: skipped };
  var head = t.head.slice(), grow = false;
  Object.keys(touched).forEach(function (id) { Object.keys(byId[id]).forEach(function (f) { if (head.indexOf(f) < 0) { head.push(f); grow = true; } }); });
  var goneIds = Object.keys(gone).filter(function (id) { return t.idx[id]; });
  if (n > BULK || goneIds.length > 10) {
    var rows = order.filter(function (id) { return byId[id]; }).map(function (id) { return byId[id]; });
    added.forEach(function (id) { if (order.indexOf(id) < 0) rows.push(byId[id]); });
    t.head = head; writeAll_(t, rows);
    return { changed: true, skipped: skipped };
  }
  if (grow) put_(t.sh, 1, 1, [head]);
  Object.keys(touched).forEach(function (id) { if (t.idx[id] && byId[id]) put_(t.sh, t.idx[id], 1, [rowOf_(head, byId[id])]); });
  var fresh = added.filter(function (id) { return !t.idx[id] && byId[id]; });
  if (fresh.length) put_(t.sh, t.last + 1, 1, fresh.map(function (id) { return rowOf_(head, byId[id]); }));
  goneIds.map(function (id) { return t.idx[id]; }).sort(function (a, b) { return b - a; }).forEach(function (r) { t.sh.deleteRow(r); });
  return { changed: true, skipped: skipped };
}
function readSettings_() {
  var sh = sheet_('settings'), lr = sh.getLastRow();
  if (lr < 2) return {};
  var parts = {}, o = {};
  sh.getRange(2, 1, lr - 1, 2).getValues().forEach(function (r) {
    var k = String(r[0]); if (!k) return;
    var m = k.match(/^(.*)#(\d+)$/), name = m ? m[1] : k, i = m ? +m[2] : 0;
    (parts[name] = parts[name] || [])[i] = String(r[1]);
  });
  Object.keys(parts).forEach(function (k) { try { o[k] = JSON.parse(parts[k].join('')); } catch (e) { } });
  return o;
}
function writeSettings_(st) {
  var sh = sheet_('settings'), rows = [['key', 'value']];
  Object.keys(st).sort().forEach(function (k) {
    var s = JSON.stringify(st[k]); if (s === undefined) return;
    for (var i = 0; i === 0 || i * CELL_MAX < s.length; i++) rows.push([i ? k + '#' + i : k, s.substr(i * CELL_MAX, CELL_MAX)]);
  });
  sh.clearContents();
  var rg = sh.getRange(1, 1, rows.length, 2);
  rg.setNumberFormat('@'); rg.setValues(rows);
}
function save_(who, ch) {
  var prev = revs_(), skipped = 0;
  if (ch.settings) {
    if (who.role !== 'admin') throw err_('forbidden');
    var st = readSettings_(), set = ch.settings.set || {};
    Object.keys(set).forEach(function (k) { st[k] = set[k]; });
    (ch.settings.del || []).forEach(function (k) { delete st[k]; });
    writeSettings_(st); bump_('settings');
  }
  var rows = ch.rows || {};
  TABLES.forEach(function (k) {
    if (!rows[k]) return;
    var r = saveTable_(k, rows[k].up, rows[k].del, who);
    skipped += r.skipped;
    if (r.changed) bump_(k);
  });
  return { prev: prev, revs: revs_(), skipped: skipped };
}
