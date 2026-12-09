-- ฐานข้อมูล D1 (SQLite) ของระบบบันทึกการมาโรงเรียนสาย
--   rows : ข้อมูลทุกแผ่นงาน 1 แถว = 1 รายการ (data เป็น JSON เหมือนที่หน้าเว็บส่งมา)
--          tbl = settings | terms | classes | students | teachers | lates
--          settings: id = ชื่อการตั้งค่า, data = ค่า (JSON)
--          uk = กุญแจกันบันทึกซ้ำ (มาสาย: รหัสนักเรียน|วันที่) — นักเรียน 1 คนบันทึกได้วันละ 1 ครั้ง
--   kv   : เลขเวอร์ชันของแต่ละแผ่นงาน (rev:*), รหัสผ่าน, กุญแจลับสำหรับโทเค็น, ตัวนับรหัสผิด
CREATE TABLE IF NOT EXISTS rows (
  tbl  TEXT NOT NULL,
  id   TEXT NOT NULL,
  data TEXT NOT NULL,
  uk   TEXT,
  PRIMARY KEY (tbl, id)
);
CREATE UNIQUE INDEX IF NOT EXISTS rows_uk ON rows (tbl, uk);
CREATE TABLE IF NOT EXISTS kv (k TEXT PRIMARY KEY, v TEXT NOT NULL);
