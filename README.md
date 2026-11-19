# Obsidian Google Drive Sync (2-Way)

ปลั๊กอินซิงก์ข้อมูล 2 ทาง (Two-Way Sync) ระหว่าง **Obsidian Vault** กับ **Google Drive ส่วนตัว (`drive.google.com`)** รองรับทั้ง **Desktop (Windows / macOS / Linux)** และ **Mobile (iOS / Android)** โดยไม่ต้องตั้งค่า Google Cloud Console

## ฟีเจอร์หลัก (Features)
- **เชื่อมต่อ Google Drive ส่วนตัวโดยไม่ต้องใช้ Google Cloud Console**: ใช้เพียง Google Apps Script ส่วนตัวใน Drive ของคุณเอง
- **Two-Way 3-Way Diff Sync (MD5 Checksum)**: เปรียบเทียบไฟล์ด้วยค่า MD5 แม่นยำทั้งไฟล์ข้อความและรูปภาพ/PDF
- **Live Progress Bar**: แสดงหลอดความคืบหน้า เปอร์เซ็นต์ จำนวนไฟล์ และปุ่มหยุดพัก (พร้อมระบบ Auto-Checkpoint บันทึกทุก 5 ไฟล์)
- **Auto-Sync & Notification**: ตั้งเวลาซิงก์อัตโนมัติพร้อมแจ้งเตือนสรุปผลทุกครั้งที่ซิงก์เสร็จ
- **Conflict Protection**: ป้องกันข้อมูลทับกันหายด้วยการแยกไฟล์ `.conflict-YYYYMMDD-HHmmss` อัตโนมัติ
- **Multi-Vault & Mobile Auth Bundle**: คัดลอกการตั้งค่าจากคอมพิวเตอร์ไปใส่มือถือได้ในคลิกเดียว

## วิธีติดตั้งบนมือถือ (iOS / Android) ผ่าน BRAT
1. เปิดแอป Obsidian บนมือถือ &rarr; ไปที่ **Settings &rarr; Community plugins &rarr; Browse**
2. ค้นหาและติดตั้งปลั๊กอิน **BRAT** แล้วกด **Enable**
3. เปิดตั้งค่าของปลั๊กอิน **BRAT** &rarr; กด **Add Beta plugin**
4. ใส่ชื่อ Repository:
   ```text
   thanadolnar-png/obsidian-gdrive-sync
   ```
5. กด **Add Plugin** แล้วเปิดใช้งาน **Google Drive Sync (2-Way)** ได้เลย!
