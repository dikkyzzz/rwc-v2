# Laporan Operasional RWC Indonesia v2 — Status & Stack Teknologi

**Tanggal disusun:** 2026-11-28
**Lingkungan:** Server produksi RWC Indonesia (`192.168.15.139`)
**Penulis:** Tim pengembang / operasional RWC Indonesia (BMKG)

---

## 1. Ringkasan Eksekutif

RWC Indonesia telah bertransisi dari implementasi lama (v1, berbasis PHP) ke **RWC Indonesia v2** yang berjalan di server baru dengan arsitektur modern terpisah antara *frontend*, *backend API*, *database time-series*, dan *background worker*.

Poin penting:

- Server baru sudah **fully operational** dan menjadi satu-satunya target produksi; server lama (`192.168.15.57`) sedang dalam proses penghapusan.
- Seluruh tautan antar-aplikasi (landing page, WDQMS dashboard, portal tiket Jira) sudah diarahkan ke server ini (same-origin via reverse proxy Caddy).
- Dashboard WDQMS v2 dibangun dengan **Next.js 15 + React 19**, backend **FastAPI (Python 3.12)**, database **PostgreSQL + TimescaleDB**, dan **Redis + Celery** untuk pengambilan data otomatis dari WMO.
- Asisten cerdas **WIRA AI** (chatbot berbasis Next.js 16 + Prisma) tersedia sebagai layanan tersendiri, menjawab pertanyaan seputar WIGOS/GBON/WDQMS/Jira dengan basis pengetahuan terstruktur + RAG.
- Data historis WDQMS yang sebelumnya berupa data dummy v1 sudah **di-backfill penuh dari WMO API menggunakan token** (863 hari GBON; backfill NWP berjalan bertahap).
- Portal tiket Jira (Express + MySQL) juga sudah diamankan dan diseragamkan tampilannya dengan WDQMS.

---

## 2. Sistem Operasi & Spesifikasi Server

| Item | Keterangan |
|---|---|
| Sistem operasi | **Ubuntu 26.04.1 LTS** (codename *resolute*) |
| Kernel | Linux `7.0.0-30-generic` |
| Arsitektur | x86_64 |
| CPU | 4 vCPU |
| Memori | 7.2 GiB RAM |
| Node.js | v22.22.1 |
| npm | 9.2.0 |
| Python | 3.14.4 (host); API container memakai runtime Python 3.12 sesuai `pyproject.toml` |
| Docker | 29.10.1 |
| MySQL client | 8.4.13 (untuk portal tiket) |
| Git | Repo utama `/opt/rwc-v2` dengan submodule `wdqms-v2` |

> Catatan: aplikasi WDQMS API berjalan di dalam container Python 3.12, bukan Python 3.14 host.

---

## 3. Arsitektur Umum

```
Internet
   │
   ▼
Caddy (port 80/443)  ──── /wdqms*, /api/v1/*, /docs ──►  web (Next.js) / api (FastAPI)
   │
   ├── /monitoring/*, /api/* (kecuali /api/v1) ─────►   Portal Jira (Express, host:4100)
   ├── /api/wdqms-summary ───────────────────────────►  web (rewrite → portal)
   └── /healthz, /readyz ────────────────────────────►  api

web (Next.js) ──► api (FastAPI) ──► PostgreSQL + TimescaleDB
api ──► Redis ──► Celery worker + Beat ──► WMO API (with token)

Caddy ──► /wira* ──► wira (Next.js 16 chatbot) ──► PostgreSQL (Prisma)
```

Semua layanan dijalankan lewat **Docker Compose** (`docker-compose.prod.yml`), kecuali portal Jira yang berjalan di host via **PM2** pada port 4100.

---

## 4. Stack Teknologi (Lengkap)

### 4.1 Frontend — WDQMS Dashboard

| Komponen | Versi / Keterangan |
|---|---|
| Framework | **Next.js 15.0.4** (App Router) |
| UI library | **React 19.0.0**, React DOM 19 |
| Styling | Tailwind CSS (`clsx`, `tailwind-merge`, `class-variance-authority`), CSS landing khusus (`landing.css`) |
| Data fetching | **TanStack React Query 5.62** |
| Form & validasi | `react-hook-form` 7.54, `zod` 3.24, `@hookform/resolvers` |
| Peta | **MapLibre GL 4.7** |
| Grafik | **ECharts 5.5.1** + `echarts-for-react` |
| Ikon | `lucide-react`, Font Awesome (CDN di landing statis) |
| UI primitives | Radix UI (dialog, dropdown, label, select, slot, tabs, toast) |
| Utility | `date-fns`, `date-fns-tz` |

**Halaman utama (`apps/web/src/app`)**

- `/` — landing page RWC Indonesia (hero, kartu platform WDQMS & Jira, about, services, contact)
- `/wdqms` — hub dashboard WDQMS
- `/wdqms/gbon/land-surface`, `/wdqms/gbon/upper-air`
- `/wdqms/nwp/land-surface`, `/wdqms/nwp/upper-air`
- `/wdqms/reports?dataset=gbon_synop|gbon_temp|nwp_synop|nwp_temp` — Monitoring Reports / Analytics
- `/about`, `/activities`, `/support`, `/gcos`, `/marine`
- `/login`, `/admin`, `/admin/audit`, `/admin/ingest`, `/admin/stations`, `/admin/stats`

Fitur antarmuka yang baru/terbaru:

- *Dataset switcher* pada 4 halaman observasi (GBON/NWP × surface/upper-air).
- Empat tautan Monitoring Reports di hub `/wdqms`.
- Kartu Jira di landing menampilkan **statistik tiket (total/open/closed/backlog)** hanya setelah login; sebelum login menampilkan informasi akun.
- Hero landing memakai gambar `wigos-platforms.jpg` dari `new.jpg` (2400×1792).
- Navigasi antar-aplikasi same-origin; tidak lagi mengarah ke IP server lama.

### 4.2 Backend — FastAPI

| Komponen | Versi / Keterangan |
|---|---|
| Framework | **FastAPI ≥0.115**, Uvicorn ≥0.32, Gunicorn ≥23 |
| Validasi & settings | Pydantic 2, pydantic-settings, email-validator |
| Database ORM | SQLAlchemy 2 (async), asyncpg, Alembic |
| Auth | BCrypt (passlib), PyJWT, python-jose |
| HTTP client | httpx + tenacity (retry) |
| Data processing | Polars ≥1.0, openpyxl, python-dateutil |
| Background jobs | Celery 5.4 + Redis 5 |
| Logging/monitoring | structlog, rich, prometheus-client |
| PDF | fpdf2 |

**Modul API (`wdqms_api/modules`)**

- `observations` — endpoint GBON (synop/temp), NWP (synop/temp), marine, GCOS, time series
- `reports` — snapshot, yearly/monthly reports, aggregate, PDF export
- `stations` — manajemen stasiun
- `admin` — stasiun, SSE, administrasi
- `auth` — login & token
- `documents` — dokumen pendukung

**Tipe data observasi:**

- `period`: `six_hour`, `twice_daily`, `daily`, `monthly`
- `time_period`: `00`, `06`, `12`, `18`
- `monitoring_category`: `availability`, `quality`, `timeliness`
- `variable` (surface): `pressure`, `temperature`, `zonal_wind`, `meridional_wind`, `humidity`
- `variable` (upper-air): `geopotential`, `wind` (NWP upper-air dipetakan ke satu dataset WMO "temperature")
- `center` NWP: `DWD`, `ECMWF`, `JMA`, `NCEP`
- `baseline`: `OSCAR`, `hourly`, `2-daily`

### 4.3 Database & Time-series

| Komponen | Keterangan |
|---|---|
| Database | **PostgreSQL 16**via image `timescale/timescaledb:2.27.3-pg16` |
| Extension | TimescaleDB 2.27.3 (hypertable + continuous aggregate) |
| Cache / broker | **Redis 7 Alpine** |
| Tabel utama | `stations` (~19.087 stasiun), `observations_gbon`, `observations_nwp`, `monthly_availability_gbon`, `monthly_availability_nwp`, `daily_availability_gbon` |
| Continuous aggregate | `daily_availability_gbon`, `monthly_availability_gbon`, `monthly_availability_nwp` |
| Kebijakan refresh | Window diperluas menjadi **6 tahun** agar hasil backfill historis masuk laporan |

### 4.4 Background Worker & Jadwal

Layanan: `wdqms-worker` (Celery, concurrency 1) dan `wdqms-beat`.

**Jadwal harian (02:30 WIB / Asia/Jakarta):**

- `fetch_gbon_synop_all_combos` (H-2 dan H-1)
- `fetch_gbon_temp_all_combos` (H-2)
- `fetch_nwp_synop_all_combos` (H-2)
- `fetch_nwp_temp_all_combos` (H-2)

**Backfill 30 hari terakhir** dibagi per malam (Senin–Sabtu, 05:00 WIB, 5 hari per malam) agar tetap berada dalam kuota WMO:

- Senin: H-2..H-6, Selasa: H-7..H-11, …, Sabtu: H-27..H-31.

**Backfill historis manual (selesai/berjalan):**

- GBON: **863 hari selesai** (2024-01-01 s/d 2026-05-12) — menggantikan data dummy v1 dengan data asli WMO (memakai `WMO_API_TOKEN`, `Authorization: Token`).
- NWP: periode kosong 2026-01..02 (synop) dan 2026-01..05 (temp) sedang di-backfill otomatis setelah GBON selesai — **39 hari telah selesai saat laporan ini ditulis**, berjalan bertahap & resumable (setiap variabel independent).
- Skrip: `apps/api/scripts/backfill_wmo_history.py`, `backfill_nwp_history.py`, `nwp_backfill_queue.sh` (resumable, rate-limit aware).

### 4.5 Reverse Proxy & Routing

**Caddy 2 Alpine** (`infra/caddy/Caddyfile`), port 80/443, ditambah `extra_hosts: host.docker.internal:host-gateway` untuk menjangkau portal Express di host.

Aturan utama:

| Path | Tujuan |
|---|---|
| `/api/v1/*`, `/docs*`, `/openapi.json`, `/healthz`, `/readyz` | FastAPI (`api:8000`) |
| `/api/wdqms-summary` | Web → rewrite ke portal (agregat WDQMS publik) |
| `/api/*` lainnya | Portal Jira Express (`host.docker.internal:4100`) |
| `/monitoring*` | Portal Jira Express |
| `/wira/api/*`, `/wira`, `/wira/*` | WIRA AI chatbot (`wira:3000`) — aturan ditempatkan sebelum `/api/*` |
| `/` dan selainnya | Web Next.js (`web:3000`) |

Endpoint penting portal:

- `GET /api/wdqms-summary` — agregat WDQMS publik (untuk kartu landing)
- `GET /api/ticket-summary` — agregat tiket (**butuh login**, untuk kartu Jira)
- `GET /api/monitoring/session` — sesi monitoring **atau** admin
- `POST /api/admin/login`, `POST /api/monitoring/login`
- CRUD `/api/admin/monitoring-users`, `/api/admin/countries`
- `GET /api/admin/audit-log`, `POST /api/admin/monthly-report`

### 4.6 Portal Tiket Jira (Jira Ticket Monitoring)

| Komponen | Keterangan |
|---|---|
| Runtime | Node.js di host, **PM2** (`jira-dashboard`) |
| Port | 4100 (diakses publik lewat Caddy path `/monitoring`) |
| Framework | **Express 5.1** |
| Database | MySQL 8.4 (`jira`), tabel `monitoring_user`, `country`, `admin_audit_log` |
| HTTP client | axios |
| DOCX/ZIP | `adm-zip`, template `template_with_placeholder.docx` |
| Chart rendering | **Puppeteer 24.10** + `chrome-headless-shell` |
| Auth | Cookie httpOnly (`admin_session`, `monitoring_session`), scrypt password hash (`salt:hash`), sesi persisten di MySQL |
| Dashboard user | `/monitoring/issues`, `/monitoring/reports`, `/monitoring/stats`, `/monitoring/about`, `/monitoring/contact` |
| Admin | `/monitoring/admin` (summary, countries, users, audit log, logs, monthly report, chart export) |

Perbaikan keamanan & admin baru:

- Password field `type=password` + toggle; validasi minimal 8 karakter (client & server).
- Rate limit login: 10 percobaan/menit/IP → 429 + `Retry-After`.
- Audit log (`admin_audit_log`) untuk create/update/delete user & country, lengkap dengan actor, IP, waktu.
- Hapus country dicegah bila masih dipakai user (409).
- Pencarian + pagination user; `escapeHtml` di tabel country (XSS).
- Warna UI admin diseragamkan ke palet brand RWC (`#1e4f9c`, `#13315f`, `#5f738d`, dll).
- Footer admin diperbaiki (grid 4 kolom, ikon Bootstrap Icons, ukuran logo).

**Monthly Report Generation:**

- Template DOCX diisi ulang (placeholder `$bulan`, `$tahun`, tabel issues).
- 9 grafik dibuat dengan Puppeteer → PNG → disisipkan ke `word/media/chartN.png`.
- Librari Chrome yang hilang (`libatk`, `libatspi`, `libXdamage`, `libasound`, `libcups`, `libXRes`) disediakan lokal di `server/chrome-libs/` dan di-inject via `LD_LIBRARY_PATH` (tanpa perlu sudo/apt install).
- Relasi DOCX dibersihkan: `ooxWord://` external → internal, relasi rusak dibuang → tidak ada lagi pesan *"the linked image can't be displayed"*.
- Urutan status chart dibuat tetap & warna negara deterministik (sebelumnya acak).

### 4.7 WMO API Integration

- Endpoint: `https://wdqms.wmo.int/wdqmsapi/v1/download/...`
- Autentikasi: **token** (`Authorization: Token <WMO_API_TOKEN>`) — mencegah limit anonim 429.
- Jaringan yang diambil: `gbon/synop`, `gbon/temp`, `nwp/synop`, `nwp/temp`.
- Perbaikan penting:
  - NWP upper-air tidak punya filter Variable di WMO → dropdown Variable dihapus.
  - `period=daily/monthly` NWP sekarang menjumlah **semua slot** (bukan hanya tengah malam).
  - Validasi `time_period` diperlonggar (`00|06|12|18`) untuk menghilangkan 422.

---

### 4.8 WIRA AI — Chatbot Asisten RWC Indonesia

**WIRA AI** (dari **WI**-GOS + **RA**-Regional Association) adalah asisten cerdas berbasis web untuk portal RWC Indonesia di lingkup WMO RA-V (South-West Pacific). Menjawab pertanyaan seputar WIGOS, GBON, WDQMS, kepatuhan stasiun, prosedur Jira ticketing, dan layanan pengamatan lintas negara anggota.

| Komponen | Keterangan |
|---|---|
| Sumber kode | `chatbot-wira-upstream/` (repo terpisah, dipasang sebagai layanan) |
| Framework | **Next.js 16.3** (App Router, Route Handlers) + **React 19.2** |
| Bahasa | TypeScript |
| Database | **PostgreSQL via Prisma 5.22** (`provider = postgresql`), DB terpisah dari WDQMS (env `WIRA_DATABASE_URL`/`WIRA_DIRECT_URL`) |
| LLM generasi teks | **the model 4.5** via gateway OpenAI-compatible (`/chat/completions`) — satu-satunya model generasi, tanpa fallback ke provider lain |
| Embedding / RAG | **Google Gemini `gemini-embedding-2`** (768 dimensi), khusus embedding & indexing |
| Pencarian cadangan | PostgreSQL **Full-Text Search** (GIN `idx_knowledge_fts`) + keyword JSONB bila embedding tidak tersedia |
| Auth admin | bcrypt + JWT (`jose`), rate limit per menit |
| Dokumen | `pdf-parse`, `mammoth` (DOCX), `xlsx`, `cheerio` (scraping), `react-markdown` |
| UI | `lucide-react`, `recharts`, `react-hot-toast` |
| Container | `wdqms-wira` (profile `wira`), diakses via Caddy path `/wira*` → `wira:3000` |

**Model data (Prisma):** `Knowledge`, `ChatSession`, `ChatMessage`, `Setting`, `AuditLog`, `Guest`, `RateLimit`.

**Basis pengetahuan:** JSON terstruktur di `knowledge/` — GBON Surface, GBON Upper Air, Near-Real-Time NWP Surface, NWP Upper Air, Knowledge Base hasil scraping RWC Indonesia, plus versi dengan embeddings.

**Halaman & API:**

- Chatbot publik: `/wira`
- Admin: `/wira/admin` (analytics, audit, guests, history, knowledge, settings) dan `/wira/login`
- API: `/wira/api/chat`, `/wira/api/config`, `/wira/api/register`, `/wira/api/admin/*`, `/wira/api/health`

**Prinsip penting:**

- Angka operasional (jumlah stasiun, % kepatuhan GBON/NWP) dihitung **deterministik oleh backend** dari arsip data resmi, bukan hasil tebakan LLM.
- Isolasi ketat provider LLM: kegagalan the model 4.5 tidak dialihkan ke model lain.
- Ekspor CSV aman dari formula injection; pencarian memakai prepared statement.

**Integrasi:** landing page/portal menautkan `/wira`; Caddy merutekan `/wira/api/*`, `/wira`, dan `/wira/*` ke container wira (aturan ini ditempatkan **sebelum** `handle /api/*` agar tidak tertangkap portal Express).

---

## 5. Perubahan Signifikan dibanding v1

| Aspek | v1 (lama) | v2 (server ini) |
|---|---|---|
| OS / host | server lama `192.168.15.57` | **Ubuntu 26.04.1 LTS** di `192.168.15.139` |
| Frontend | PHP / landing statis | **Next.js 15 + React 19** (App Router) |
| Backend | PHP | **FastAPI + Pydantic** |
| Database | MySQL | **PostgreSQL 16 + TimescaleDB** (hypertable & continuous aggregate) |
| Background job | cron | **Celery + Redis + Beat** (jadwal WIB, kuota WMO aman) |
| Data historis | data dummy/sampling v1 | **backfill penuh dari WMO API ber-token** |
| Reverse proxy | langsung per port | **Caddy** same-origin (`/monitoring/*`, `/api/*`, `/api/v1/*`) |
| Auth portal | token localStorage | **httpOnly cookie + sesi MySQL**, scrypt, rate-limit, audit log |
| Grafik laporan | Puppeteer gagal (library hilang) | **Puppeteer + chrome-headless-shell + libs lokal**, gambar tertanam valid |
| Tampilan admin | warna-warni, footer berantakan | **palet brand seragam**, footer rapi, search/pagination, audit log |
| Landing cards | statis, IP lama | **kartu dinamis**, statistik WDQMS & tiket (gating login), hero baru |
| Chatbot / asisten | — | **WIRA AI** (Next.js 16 + Prisma + RAG) sebagai layanan baru |

---

## 6. Status Operasional Saat Ini

| Layanan | Status |
|---|---|
| `wdqms-caddy` | ✅ running (80/443) |
| `wdqms-web` | ✅ running (Next.js) |
| `wdqms-api` | ✅ running, healthy |
| `wdqms-worker` / `wdqms-beat` | ✅ running |
| `wdqms-postgres` (TimescaleDB 2.27.3-pg16) | ✅ running, healthy |
| `wdqms-redis` | ✅ running, healthy |
| `wdqms-wira` (WIRA AI chatbot) | ✅ running |
| Portal Jira (`jira-dashboard`, PM2 :4100) | ✅ online |
| Backfill GBON historis | ✅ selesai (863 hari) |
| Backfill NWP historis | 🔄 berjalan bertahap (resumable) |
| Server lama `.57` | ⚠️ masih hidup, akan dihapus — **semua tautan produksi sudah tidak bergantung padanya** |

**Prasyarat sebelum server lama dimatikan:**

- `landingpage/assets/materi/` (materi training, git-ignored) sudah disalin ke server ini.
- Portal Express (`jira-ticket-v2`) dan `server/chrome-libs/` harus tetap ada di server ini.
- `WMO_API_TOKEN` harus tetap terkonfigurasi di `.env.prod` dan `.env` portal.

---

## 7. Alamat Akses

| Layanan | URL |
|---|---|
| Landing page | `http://192.168.15.139/` |
| WDQMS hub | `http://192.168.15.139/wdqms` |
| GBON Surface | `http://192.168.15.139/wdqms/gbon/land-surface` |
| GBON Upper-Air | `http://192.168.15.139/wdqms/gbon/upper-air` |
| NWP Surface | `http://192.168.15.139/wdqms/nwp/land-surface` |
| NWP Upper-Air | `http://192.168.15.139/wdqms/nwp/upper-air` |
| Monitoring Reports / Analytics | `http://192.168.15.139/wdqms/reports?dataset=gbon_synop` |
| Portal tiket (login) | `http://192.168.15.139/monitoring/login` |
| Portal tiket (dashboard) | `http://192.168.15.139/monitoring/issues` |
| Admin portal tiket | `http://192.168.15.139/monitoring/admin` |
| WIRA AI chatbot | `http://192.168.15.139/wira` |
| WIRA AI admin | `http://192.168.15.139/wira/admin` |
| API docs | `http://192.168.15.139/docs` |

---

## 8. Kesimpulan

RWC Indonesia v2 di server `192.168.15.139` sudah **siap operasional**. Stack yang digunakan modern, terpisah, dan dapat diskalakan: Next.js untuk tampilan, FastAPI + TimescaleDB untuk data observasi, Celery + Redis untuk otomasi WMO, Caddy untuk routing same-origin, Express + MySQL untuk monitoring tiket, serta **WIRA AI** (Next.js 16 + Prisma + RAG) sebagai asisten cerdas.

Seluruh bug yang ditemukan selama transisi (data dummy, 422 NWP, 404 login, gambar DOCX rusak, kartu landing statis, warna admin, rate limit, audit log) sudah diperbaiki dan diverifikasi. Backfill NWP historis masih berjalan otomatis dan tidak mengganggu operasional harian.

---

*Dokumen ini merupakan ringkasan satu halaman acuan untuk laporan ke atasan. Detail teknis tambahan tersedia di `docs/CHANGES.md`, `jira-ticket-v2/ADMIN_SECURITY.md`, dan `jira-ticket-v2/ALUR_DATA_JIRA_MONITORING.md` di dalam repo.*
