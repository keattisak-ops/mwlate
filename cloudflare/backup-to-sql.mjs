// แปลงไฟล์สำรองข้อมูล (.json จากหน้า "สำรอง/นำเข้าข้อมูล") เป็นคำสั่ง SQL สำหรับนำเข้า D1 (แทนที่ข้อมูลเดิมทั้งหมด)
//   node backup-to-sql.mjs <ไฟล์สำรอง.json> <ไฟล์ผลลัพธ์.sql>
//   npx wrangler d1 execute mwlate-db --remote --file <ไฟล์ผลลัพธ์.sql>
// ไฟล์ .sql มีรายชื่อนักเรียนจริง — อย่าเก็บไว้ใน repo
import { readFileSync, writeFileSync } from 'node:fs';
const [src, dst] = process.argv.slice(2);
if (!src || !dst) { console.error('ใช้: node backup-to-sql.mjs <backup.json> <out.sql>'); process.exit(1); }
const j = JSON.parse(readFileSync(src, 'utf8').replace(/^﻿/, ''));
const db = j.data || j;
if (!db.settings || !Array.isArray(db.students) || !Array.isArray(db.lates)) throw new Error('ไม่ใช่ไฟล์สำรองข้อมูลของระบบนี้');
const q = (s) => (s === null || s === undefined ? 'NULL' : "'" + String(s).replace(/'/g, "''") + "'");
const tidy = (o) => Object.fromEntries(Object.entries(o).filter(([, v]) => v !== null && v !== undefined && v !== ''));
const sql = ['DELETE FROM rows;', 'DELETE FROM dels;'], count = {};
for (const [k, v] of Object.entries(db.settings)) {
  if (v === null || v === undefined) continue;
  sql.push(`INSERT INTO rows (tbl, id, data, uk) VALUES ('settings', ${q(k)}, ${q(JSON.stringify(v))}, NULL);`);
  count.settings = (count.settings || 0) + 1;
}
let dup = 0;
for (const t of ['terms', 'classes', 'students', 'teachers', 'lates', 'leaves']) {
  const seen = new Set(), taken = new Set();
  for (const r of db[t] || []) {
    if (!r || r.id === undefined || r.id === null) continue;
    const o = tidy({ ...r, id: String(r.id) });
    if (seen.has(o.id)) continue; seen.add(o.id);
    let uk = null;
    if (t === 'lates' || t === 'leaves') {
      if (!o.by) o.by = 'admin';
      uk = o.studentId !== undefined && o.date ? o.studentId + '|' + o.date : null;
      if (uk && taken.has(uk)) { dup++; continue; }   // นักเรียนคนเดียวกันวันเดียวกัน เก็บรายการแรก
      if (uk) taken.add(uk);
    }
    sql.push(`INSERT INTO rows (tbl, id, data, uk) VALUES ('${t}', ${q(o.id)}, ${q(JSON.stringify(o))}, ${q(uk)});`);
    count[t] = (count[t] || 0) + 1;
  }
}
// เปลี่ยน epoch → ทุกเครื่องโหลดข้อมูลใหม่ทั้งหมด (แถวที่นำเข้ามี ts = seq ปัจจุบัน)
sql.push("INSERT INTO kv (k, v) VALUES ('seq', '1') ON CONFLICT(k) DO UPDATE SET v=CAST(v AS INTEGER)+1;");
sql.push("UPDATE rows SET ts=(SELECT CAST(v AS INTEGER) FROM kv WHERE k='seq');");
sql.push("INSERT INTO kv (k, v) VALUES ('epoch', lower(hex(randomblob(8)))) ON CONFLICT(k) DO UPDATE SET v=excluded.v;");
writeFileSync(dst, sql.join('\n') + '\n');
console.log(JSON.stringify(count), dup ? `ข้ามรายการซ้ำ ${dup}` : '', '→', dst);
