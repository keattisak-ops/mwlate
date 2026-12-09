-- ฐานข้อมูล D1 (SQLite) ของระบบบันทึกการมาโรงเรียนสาย (ติดตั้งใหม่ใช้ไฟล์นี้ · ฐานข้อมูลที่สร้างก่อน 9 ธ.ค. 2569 ให้รัน migrations/2026-12-09-sync-leaves.sql)
--   rows : ข้อมูลทุกแผ่นงาน 1 แถว = 1 รายการ (data เป็น JSON เหมือนที่หน้าเว็บส่งมา)
--          tbl = settings | terms | classes | students | teachers | lates | leaves
--          settings: id = ชื่อการตั้งค่า, data = ค่า (JSON)
--          uk = กุญแจกันบันทึกซ้ำ (มาสาย/การลา: รหัสนักเรียน|วันที่) — นักเรียน 1 คนบันทึกได้วันละ 1 ครั้งต่อระบบ
--          ts = เลขลำดับการเปลี่ยนแปลง (seq) ครั้งที่แก้แถวนี้ล่าสุด → หน้าเว็บโหลดเฉพาะแถวที่เปลี่ยนหลังครั้งก่อน
--   dels : รายการที่ถูกลบ (เพื่อแจ้งเครื่องอื่นให้ลบตาม) พร้อมเลขลำดับ
--   kv   : seq (เลขลำดับล่าสุด), epoch (เปลี่ยนเมื่อนำเข้าข้อมูลใหม่ทั้งหมด), รหัสผ่าน, กุญแจลับ, ตัวนับรหัสผิด
CREATE TABLE IF NOT EXISTS rows (
  tbl  TEXT NOT NULL,
  id   TEXT NOT NULL,
  data TEXT NOT NULL,
  uk   TEXT,
  ts   INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (tbl, id)
);
CREATE UNIQUE INDEX IF NOT EXISTS rows_uk ON rows (tbl, uk);
CREATE INDEX IF NOT EXISTS rows_ts ON rows (ts);
CREATE TABLE IF NOT EXISTS dels (tbl TEXT NOT NULL, id TEXT NOT NULL, ts INTEGER NOT NULL, PRIMARY KEY (tbl, id));
CREATE INDEX IF NOT EXISTS dels_ts ON dels (ts);
CREATE TABLE IF NOT EXISTS kv (k TEXT PRIMARY KEY, v TEXT NOT NULL);
INSERT OR IGNORE INTO kv (k, v) VALUES ('seq', '1');
INSERT OR IGNORE INTO kv (k, v) VALUES ('epoch', lower(hex(randomblob(8))));
