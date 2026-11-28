# 🔐 Admin & Monitoring Security System

## Overview
Dokumen ini menjelaskan sistem autentikasi portal monitoring RWC Indonesia
(`jira-ticket-v2`) sebagaimana **diimplementasikan saat ini**. Versi lama dokumen
ini menyebut kredensial default (`admin/admin123`), bcrypt, dan session
in-memory/localStorage — semuanya sudah **tidak berlaku**.

## 🔑 Akun & Kredensial

- **Tidak ada akun atau password default.** Aplikasi tidak lagi membuat user
  otomatis saat startup. Seeding otomatis pernah menimpa `password_hash` user
  asli setiap restart, sehingga dihapus.
- User dikelola lewat panel admin (`/api/admin/monitoring-users`) atau diimpor
  dari dump database operasional.
- Role yang didukung: `super_admin`, `admin`, `user`.
  - `super_admin` / `admin` → akses global (semua negara).
  - `user` → hanya issue untuk `access_country_name` yang ditetapkan.
  - Hanya `super_admin` yang dapat mengelola user monitoring.
- Akun `user` yang tidak bernama akan diberi display name `NFP WDQMS <negara>`.

## 🛡️ Fitur Keamanan (aktual)

### 1. Autentikasi & Hashing
- Password di-hash dengan **`crypto.scryptSync`** (salt acak 16 byte, output
  64 byte, format `salt:hash`) — **bukan bcrypt**.
- Verifikasi memakai `crypto.timingSafeEqual`.
- `POST /api/monitoring/change-password` mewajibkan password baru minimal 8
  karakter, berbeda dari yang lama, dan memverifikasi password lama.
- Mengubah password meng-invalidasi sesi lain milik user tersebut.

### 2. Session
- Token acak 32 byte (64 hex), **disimpan sebagai SHA-256** di tabel `session`
  MySQL (`token_hash`), sehingga token mentah tidak pernah tersimpan di DB.
- Session tetap hidup setelah restart: in-memory cache + mirror MySQL, dimuat
  ulang saat boot (`PersistentSessionStore`).
- Masa berlaku **24 jam** (`SESSION_MAX_AGE_MS`).
- Cookie `monitoring_session` / `admin_session`: `HttpOnly`, `SameSite=Lax`,
  `Path=/`, `Secure` bila request HTTPS.

### 3. Endpoint terproteksi
- `POST /api/monitoring/login`, `GET /api/monitoring/session`,
  `POST /api/monitoring/logout`, `POST /api/monitoring/change-password`.
- `GET /api/issues`, `/api/summary`, `/api/countries`,
  `/api/stats/countries`, `/api/stats/countries-status` — difilter per negara
  sesuai user.
- Manajemen user (`/api/admin/monitoring-users*`) — `super_admin` saja.
- Pengelolaan `country` (`/api/admin/countries*`) — admin.
- Admin juga menerima `Authorization: Bearer <token>` di samping cookie.

### 4. Guard aturan bisnis
- Super admin terakhir tidak bisa dinonaktifkan, diturunkan role-nya, atau
  dihapus.
- Setiap request tetap divalidasi terhadap status `is_active` user.

## 📁 File Terkait
- `server/lib/auth.js` — session store, hashing, cookie, middleware.
- `server/lib/session-store.js` — `PersistentSessionStore` (MySQL mirror).
- `server/lib/monitoring-users.js` — bootstrap tabel + filter per negara.
- `server/server.js` — endpoint auth, admin, monitoring.

## 🔧 Konfigurasi untuk Production
- Set `JIRA_API_TOKEN`, kredensial DB (`DB_*`) di `.env`. **Jangan** gunakan
  kredensial DB default (`root` tanpa password).
- Sajikan di belakang HTTPS (cookie `Secure` aktif otomatis saat `X-Forwarded-Proto: https`).
- Header keamanan (`X-Frame-Options: DENY`, CSP `frame-ancestors 'none'`,
  `X-Content-Type-Options: nosniff`, `Referrer-Policy`) sudah dipasang global
  di `server.js`.

## ⚠️ Catatan Keamanan
- Rate limiting login belum diimplementasi di aplikasi ini.
- Audit logging admin belum ada di portal ini (audit ada di WDQMS v2 backend).
- CSRF: mengandalkan `SameSite=Lax` cookie; tidak ada token CSRF terpisah.
- Gunakan prepared statement (sudah diterapkan di semua query).
