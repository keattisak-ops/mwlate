// สร้าง public/index.html สำหรับขึ้น Cloudflare จาก ../index.html
//   node build.mjs          → ตัดรายชื่อนักเรียน (ROSTER) รายชื่อครู (STAFF) และรหัสผ่านแอดมินออกจากไฟล์
//   node build.mjs --dev    → เก็บ ROSTER/STAFF ไว้ (ใช้เฉพาะทดสอบในเครื่อง เพื่อสร้างฐานข้อมูลเริ่มต้น) ห้าม deploy
import { readFileSync, writeFileSync, mkdirSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const here = dirname(fileURLToPath(import.meta.url));
const dev = process.argv.includes('--dev');
let html = readFileSync(join(here, '..', 'index.html'), 'utf8');

const cut = (re, name) => {
  if (!re.test(html)) throw new Error(`ไม่พบส่วน ${name} ใน index.html`);
  html = html.replace(re, '');
};
if (!dev) {
  cut(/<script>\r?\n\/\* รายชื่อนักเรียน[\s\S]*?const ROSTER=[\s\S]*?<\/script>\r?\n/, 'ROSTER');
  cut(/<script>\/\* รายชื่อครูและบุคลากร[^<]*?const STAFF=[^<]*<\/script>\r?\n/, 'STAFF');
}
const adminRe = /const ADMIN=\{[^}]*\};/;
if (!adminRe.test(html)) throw new Error('ไม่พบ const ADMIN ใน index.html');
html = html.replace(adminRe, 'const ADMIN=null; // เวอร์ชันออนไลน์ตรวจรหัสผ่านที่ Cloudflare Worker');

if (!dev) {
  for (const bad of ['const ROSTER', 'const STAFF', 'const ADMIN={']) {
    if (html.includes(bad)) throw new Error(`ยังมี ${bad} หลงเหลือในไฟล์ที่จะ deploy`);
  }
}
mkdirSync(join(here, 'public'), { recursive: true });
writeFileSync(join(here, 'public', 'index.html'), html);
console.log(`public/index.html ${(html.length / 1024).toFixed(0)} KB${dev ? ' (DEV: มีรายชื่อ ห้าม deploy)' : ''}`);
