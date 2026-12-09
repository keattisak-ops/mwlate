# ระบบบันทึกการมาโรงเรียนสาย — โรงเรียนมวกเหล็ก

เว็บแอปหน้าเดียว (`index.html`) สำหรับบันทึก ติดตาม และสรุปรายงานนักเรียนมาสาย
ข้อมูลเก็บใน **Cloudflare D1** ผ่าน **Cloudflare Worker** (`cloudflare/`)
เว็บหลัก: <https://mwlatenesstrackingsystem.keattisak.workers.dev> · นำขึ้น **Vercel** จาก repo นี้ได้ด้วย (ใช้ฐานข้อมูลเดียวกัน)

> repo นี้เป็นสาธารณะ — ไม่มีรายชื่อนักเรียน/ครู หรือรหัสผ่านอยู่ในไฟล์
> รายชื่อทั้งหมดอยู่ในฐานข้อมูล D1 และเข้าถึงได้เฉพาะผู้ที่เข้าสู่ระบบแล้วเท่านั้น

## โครงสร้าง

| ไฟล์ | หน้าที่ |
|---|---|
| `index.html` | หน้าเว็บทั้งหมด (เปิดผ่านเว็บ → ใช้ข้อมูลจาก Worker · เปิดไฟล์ในเครื่อง → เก็บในเบราว์เซอร์) |
| `cloudflare/src/worker.js` | API ที่ `/api` อ่าน/เขียน D1 ตรวจชื่อผู้ใช้และรหัสผ่าน และแสดงหน้าเว็บ |
| `cloudflare/schema.sql` | ตารางในฐานข้อมูล D1 |
| `cloudflare/backup-to-sql.mjs` | แปลงไฟล์สำรองข้อมูล (.json) เป็น SQL เพื่อนำเข้า D1 |
| `apps-script/` | ตัวกลาง Google Sheets รุ่นเดิม (ไม่ได้ใช้แล้ว) |
| `vercel.json` | ตั้งค่า Vercel (ไม่ต้อง build) |

## ติดตั้ง / อัปเดต Worker

```
cd cloudflare
npx wrangler login
npx wrangler d1 create mwlate-db                  # ครั้งแรกเท่านั้น → ใส่ database_id ใน wrangler.jsonc
npx wrangler d1 execute mwlate-db --remote --file schema.sql
npx wrangler secret put ADMIN_PASSWORD            # รหัสผ่านของชื่อผู้ใช้ admin
npx wrangler secret put TEACHER_PASSWORD          # รหัสผ่านเริ่มต้นของชื่อผู้ใช้ teacher
node build.mjs && npx wrangler deploy             # ทุกครั้งที่แก้ index.html หรือ worker.js
```

`build.mjs` สร้าง `public/index.html` จาก `index.html` ต้นฉบับ (ต้องมีไฟล์ต้นฉบับในเครื่องผู้ดูแล)

## นำข้อมูลเข้า

- จากไฟล์สำรอง: `node backup-to-sql.mjs สำรองข้อมูล.json data.sql` → `npx wrangler d1 execute mwlate-db --remote --file data.sql` (แทนที่ข้อมูลเดิมทั้งหมด) — อย่า commit ไฟล์ .json/.sql ที่มีรายชื่อ
- หรือเข้าสู่ระบบ `admin` → เมนู **สำรอง/นำเข้าข้อมูล → นำเข้าข้อมูล (JSON)**

## นำขึ้น Vercel (ไม่บังคับ)

1. เข้า <https://vercel.com> → Log in ด้วย GitHub → **Add New… → Project** → Import repo `mwlate`
2. Framework Preset: **Other** · Build Command: ว่าง · Output Directory: ว่าง → **Deploy**
3. ทุกครั้งที่ push ขึ้น `main` Vercel จะอัปเดตเว็บให้อัตโนมัติ

## สิทธิ์การใช้งาน

- **ผู้ดูแล** = ชื่อผู้ใช้ `admin`: จัดการข้อมูลทั้งหมด เปลี่ยนรหัสผ่านครู นำเข้า/ส่งออกข้อมูล
- **ครู** = ชื่อผู้ใช้ `teacher` (ใช้รหัสผ่านเดียวกันทุกคน): ดูรายชื่อและรายงาน บันทึกนักเรียนมาสาย ยกเลิกได้เฉพาะรายการที่เครื่องตัวเองบันทึก
- ติ๊ก **จดจำรหัสผ่าน** → เครื่องนั้นอยู่ในระบบตลอด · ไม่ติ๊ก → ออกจากระบบเมื่อปิดเบราว์เซอร์
- เปลี่ยนรหัสผ่านครู (หน้า **โลโก้และข้อมูลโรงเรียน**) → ครูทุกเครื่องต้องเข้าสู่ระบบใหม่
- นักเรียน 1 คนบันทึกมาสายได้วันละ 1 ครั้ง (ถ้าสองเครื่องบันทึกพร้อมกัน ระบบเก็บรายการแรก)
- ใส่รหัสผิดเกิน 30 ครั้งใน 10 นาที ระบบจะล็อกการเข้าใช้ชั่วคราว
