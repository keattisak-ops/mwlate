-- ปรับฐานข้อมูลเดิม (ก่อนมีระบบการลาและการโหลดเฉพาะส่วนที่เปลี่ยน) — รันครั้งเดียว:
--   npx wrangler d1 execute mwlate-db --remote --file migrations/2026-12-09-sync-leaves.sql
ALTER TABLE rows ADD COLUMN ts INTEGER NOT NULL DEFAULT 0;
CREATE INDEX IF NOT EXISTS rows_ts ON rows (ts);
CREATE TABLE IF NOT EXISTS dels (tbl TEXT NOT NULL, id TEXT NOT NULL, ts INTEGER NOT NULL, PRIMARY KEY (tbl, id));
CREATE INDEX IF NOT EXISTS dels_ts ON dels (ts);
INSERT OR IGNORE INTO kv (k, v) VALUES ('seq', '1');
INSERT OR IGNORE INTO kv (k, v) VALUES ('epoch', lower(hex(randomblob(8))));
DELETE FROM kv WHERE k LIKE 'rev:%';
