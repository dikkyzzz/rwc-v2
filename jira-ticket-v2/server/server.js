// server/server.js
require('dotenv').config({ path: require('path').join(__dirname, '..', '.env') });
const express = require('express');
const fs = require('fs');
const path = require('path');
const CHARTJS_CONTENT = fs.readFileSync(path.join(__dirname, 'chart.min.js'), 'utf8');
const crypto = require('crypto');
const db = require('./config/database'); // Update ke MySQL config
const {
    sessions,
    monitoringSessions,
    SESSION_MAX_AGE_MS,
    generateToken,
    createPasswordHash,
    verifyPassword,
    setMonitoringSessionCookie,
    clearMonitoringSessionCookie,
    setAdminSessionCookie,
    clearAdminSessionCookie,
    parseCookies,
    ADMIN_SESSION_COOKIE,
    hasGlobalMonitoringAccess,
    getMonitoringSessionFromRequest,
    authenticateMonitoring,
    monitoringPageAuth,
    authenticateAdmin,
    requireSuperAdmin,
    getAdminSessionFromRequest,
} = require('./lib/auth');
const { hashToken, ensureSessionTable } = require('./lib/session-store');
const {
    getCountryRows,
    buildCountryMatchers,
    extractCountryFromSummary,
    readIssuesData,
    filterIssuesForMonitoringUser,
    filterCountryRowsForMonitoringUser,
    initializeMonitoringUsers,
} = require('./lib/monitoring-users');
const pagesRouter = require('./routes/pages');
const wdqmsRouter = require('./routes/wdqms');
const { router: monitoringRouter } = require('./routes/monitoring');
const AdmZip = require('adm-zip');
const puppeteer = require('puppeteer');

// Panjang minimum password untuk user monitoring (create/update/reset).
const MIN_PASSWORD_LENGTH = 8;

// Each request gets its own browser — simple and reliable
//
// Chart rendering uses Puppeteer. On this host the system is missing several
// Chromium shared libraries (libatk, libatspi, libXdamage, ...). Instead of
// requiring root to apt-install them, we ship the needed .so files under
// server/chrome-libs and point LD_LIBRARY_PATH at them for the browser
// process. The headless shell binary is lighter than full Chrome.
const CHROME_LIBS_DIR = path.join(__dirname, 'chrome-libs');

// Resolve a headless Chromium binary. Prefer an explicit env override, then the
// puppeteer-managed cache (version-agnostic glob), so a puppeteer upgrade does
// not break chart rendering.
function resolvePuppeteerExecutable() {
    if (process.env.PUPPETEER_EXECUTABLE_PATH) {
        return process.env.PUPPETEER_EXECUTABLE_PATH;
    }
    const cacheRoot = path.join(process.env.HOME || '/home/rwc', '.cache', 'puppeteer');
    for (const kind of ['chrome-headless-shell', 'chrome']) {
        const base = path.join(cacheRoot, kind);
        try {
            const versions = fs.readdirSync(base).sort().reverse();
            for (const ver of versions) {
                const candidates = [
                    path.join(base, ver, 'chrome-headless-shell-linux64', 'chrome-headless-shell'),
                    path.join(base, ver, 'chrome-linux64', 'chrome')
                ];
                for (const c of candidates) {
                    if (fs.existsSync(c)) return c;
                }
            }
        } catch (_) { /* ignore missing dir */ }
    }
    return null;
}

const PUPPETEER_EXECUTABLE = resolvePuppeteerExecutable();

async function launchBrowserSafe() {
    const env = { ...process.env };
    // Prepend our bundled libs so the browser can resolve missing .so files.
    env.LD_LIBRARY_PATH = env.LD_LIBRARY_PATH
        ? `${CHROME_LIBS_DIR}:${env.LD_LIBRARY_PATH}`
        : CHROME_LIBS_DIR;

    const launchOptions = {
        headless: true,
        protocolTimeout: 120000,
        env,
        args: ['--no-sandbox', '--disable-setuid-sandbox', '--disable-dev-shm-usage', '--disable-gpu']
    };

    // Use the resolved headless-shell if found; otherwise let Puppeteer resolve
    // its own bundled browser.
    if (PUPPETEER_EXECUTABLE) {
        launchOptions.executablePath = PUPPETEER_EXECUTABLE;
    }

    return puppeteer.launch(launchOptions);
}
function releaseBrowser(browser) {}

const app = express();
const PORT = process.env.PORT || 7000;

// WDQMS v2 (FastAPI + Next.js) menggantikan aplikasi PHP v1.
const WDQMS_V2_API_URL = (process.env.WDQMS_V2_API_URL || 'http://localhost:8000').replace(/\/+$/, '');
const WDQMS_V2_WEB_URL = (process.env.WDQMS_V2_WEB_URL || 'http://localhost:3000').replace(/\/+$/, '');

let monthlyReportGenerationInProgress = false;

function isSecureRequest(req) {
    if (req.secure || req.protocol === 'https') {
        return true;
    }

    const forwardedProto = String(req.headers['x-forwarded-proto'] || '').toLowerCase();
    if (forwardedProto === 'https') {
        return true;
    }

    return !!(req.connection && req.connection.encrypted);
}

// Middleware
app.use((req, res, next) => {
    res.setHeader('X-Frame-Options', 'DENY');
    res.setHeader('Content-Security-Policy', "frame-ancestors 'none'; object-src 'none'; base-uri 'self'");
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('Referrer-Policy', 'strict-origin-when-cross-origin');
    next();
});
app.use(express.json());
app.use('/logowmo.png', express.static(path.join(__dirname, '../logowmo.png')));
app.use('/logo-bmkg.webp', express.static(path.join(__dirname, '../logo-bmkg.webp')));
app.use('/logo-update.svg', express.static(path.join(__dirname, '../logo-update.svg')));
app.use('/logofull.svg', express.static(path.join(__dirname, '../logo-update.svg')));
app.use('/logo-full.svg', express.static(path.join(__dirname, '../logo-update.svg')));
app.use('/logo-icon.svg', express.static(path.join(__dirname, '../logo-icon.svg')));
app.use('/logo-bmkg.png', express.static(path.join(__dirname, '../logo-bmkg.webp')));
app.use('/', express.static(path.join(__dirname, '../../landingpage')));
app.use('/monitoring', monitoringPageAuth, monitoringRouter);
// Static assets (js, images) still come straight from public/.
app.use('/monitoring', express.static(path.join(__dirname, '../public')));
app.use('/', pagesRouter);
app.use('/', wdqmsRouter);
// Aplikasi WDQMS v1 (PHP) sudah dipindahkan ke WDQMS v2. Arahkan semua
// permintaan /wdqms/* ke frontend v2 (Next.js).
app.use('/wdqms', (req, res) => {
    const suffix = req.originalUrl.replace(/^\/wdqms/, '') || '/';
    // /wdqms dan /wdqms/ langsung ke halaman dashboard v2
    const target = (suffix === '/' || suffix === '') ? '/wdqms' : suffix;
    res.redirect(302, WDQMS_V2_WEB_URL + target);
});

// === AUTHENTICATION SYSTEM ===

// Simple in-memory session store (untuk production, gunakan Redis atau database)
function mapMonitoringUserRow(row) {
    return {
        id: row.id,
        email: row.email,
        role: row.role,
        displayName: row.display_name,
        accessCountryName: row.access_country_name,
        accessCountryCode: row.access_country_code,
        isActive: !!row.is_active,
        createdAt: row.created_at,
        updatedAt: row.updated_at
    };
}

function buildMonitoringUserDefaults({ role, displayName, accessCountryName, accessCountryCode }) {
    const normalizedRole = ['super_admin', 'admin', 'user'].includes(role) ? role : 'user';
    const normalizedCountryName = accessCountryName ? String(accessCountryName).trim() : null;
    const normalizedCountryCode = accessCountryCode ? String(accessCountryCode).trim() : null;

    let resolvedDisplayName = String(displayName || '').trim();
    if (!resolvedDisplayName) {
        if (normalizedRole === 'user' && normalizedCountryName) {
            resolvedDisplayName = `NFP WDQMS ${normalizedCountryName}`;
        } else if (normalizedRole === 'super_admin') {
            resolvedDisplayName = 'Super Admin';
        } else if (normalizedRole === 'admin') {
            resolvedDisplayName = 'Admin User';
        }
    }

    return {
        role: normalizedRole,
        displayName: resolvedDisplayName,
        accessCountryName: normalizedRole === 'user' ? normalizedCountryName : null,
        accessCountryCode: normalizedRole === 'user' ? normalizedCountryCode : null
    };
}

async function countMonitoringUsersByRole(role) {
    const rows = await db.query(
        `SELECT COUNT(*) AS total FROM monitoring_user WHERE role = ? AND is_active = 1`,
        [role]
    );
    return Number(rows[0]?.total || 0);
}

// --- Simple in-memory login rate limiter --------------------------------
// No extra dependency: track failed attempts per IP in a Map, reset after a
// window. Successful logins clear the counter. Protects both admin and
// monitoring login endpoints from brute-force.
const LOGIN_RATE_LIMIT = 10;          // attempts per window
const LOGIN_RATE_WINDOW_MS = 60_000;  // 1 minute
const loginAttempts = new Map();      // ip -> { count, resetAt }

function loginRateLimiter(req, res, next) {
    const ip = req.ip || req.socket?.remoteAddress || 'unknown';
    const now = Date.now();
    let entry = loginAttempts.get(ip);

    if (!entry || now >= entry.resetAt) {
        entry = { count: 0, resetAt: now + LOGIN_RATE_WINDOW_MS };
        loginAttempts.set(ip, entry);
    }

    if (entry.count >= LOGIN_RATE_LIMIT) {
        const retryAfter = Math.ceil((entry.resetAt - now) / 1000);
        res.setHeader('Retry-After', String(retryAfter));
        return res.status(429).json({
            message: `Terlalu banyak percobaan login. Coba lagi dalam ${retryAfter} detik.`
        });
    }
    next();
}

function recordLoginFailure(req) {
    const ip = req.ip || req.socket?.remoteAddress || 'unknown';
    const entry = loginAttempts.get(ip);
    if (entry) entry.count += 1;
}

function clearLoginFailures(req) {
    const ip = req.ip || req.socket?.remoteAddress || 'unknown';
    loginAttempts.delete(ip);
}

// --- Admin audit log -----------------------------------------------------
// Record destructive / sensitive admin actions (user & country mutations)
// for accountability. Best-effort: a logging failure never blocks the action.
async function logAdminAction(req, action, targetType, targetId, detail) {
    try {
        const actor = req.admin || {};
        const ip = req.ip || req.socket?.remoteAddress || null;
        await db.execute(
            `INSERT INTO admin_audit_log (actor_email, actor_id, action, target_type, target_id, detail, ip)
             VALUES (?, ?, ?, ?, ?, ?, ?)`,
            [
                actor.email || 'unknown',
                actor.id || null,
                action,
                targetType,
                targetId != null ? String(targetId) : null,
                detail ? JSON.stringify(detail) : null,
                ip
            ]
        );
    } catch (error) {
        console.error('Failed to write admin audit log:', error.message);
    }
}

// Login endpoint
app.post('/api/admin/login', loginRateLimiter, async (req, res) => {
    const identifier = String(req.body?.username || req.body?.email || '').trim().toLowerCase();
    const password = String(req.body?.password || '');

    if (!identifier || !password) {
        return res.status(400).json({ message: 'Email dan password diperlukan' });
    }

    try {
        const rows = await db.query(
            `SELECT id, email, password_hash, role, display_name, access_country_name, access_country_code, is_active
             FROM monitoring_user
             WHERE LOWER(email) = ?
               AND role IN ('super_admin', 'admin')
             LIMIT 1`,
            [identifier]
        );

        if (!rows.length || !rows[0].is_active || !verifyPassword(password, rows[0].password_hash)) {
            recordLoginFailure(req);
            return res.status(401).json({ message: 'Email or password is incorrect' });
        }

        clearLoginFailures(req);
        const token = generateToken();
        const user = mapMonitoringUserRow(rows[0]);
        sessions.set(token, {
            user,
            createdAt: Date.now()
        });

        // Store the admin token in an httpOnly cookie too, so the browser does
        // not need to keep it in localStorage where any XSS could read it.
        // `token` is still returned for non-browser clients and for the
        // Bearer header the existing pages send.
        setAdminSessionCookie(req, res, token, isSecureRequest);

        res.json({
            message: 'Login berhasil',
            token,
            user
        });
    } catch (error) {
        console.error('Admin login error:', error);
        res.status(500).json({ message: 'Gagal melakukan login admin' });
    }
});

// Verify token endpoint
app.get('/api/admin/verify', authenticateAdmin, (req, res) => {
    res.json({
        message: 'Token valid',
        user: req.admin
    });
});

// Disable legacy public log page route


// Reports — list UI, monthly/yearly PDF downloads (multi-language: EN / ID), HTML detail for yearly.
//
// STRUKTUR FOLDER PDF (statis, di-serve via /assets/REPORT/...):
//   landingpage/assets/REPORT/<year>/<LANG>/<mm>-<monthname>.pdf   (bulanan)
//   landingpage/assets/REPORT/<year>/<LANG>/13-yearly.pdf          (tahunan)
//   LANG = EN | ID
//
// STRUKTUR DATA:
//   reportYears[year] = {
//     months: { '01': { EN?: filename, ID?: filename }, ... },
//     yearly: { html: 'report-YYYY-yearly.html'|null, pdf: { EN?: '13-yearly.pdf', ID?: '13-yearly.pdf' } }
//   }
//   Key bulan yg tidak ada / null akan di-skip.
//
// CARA TAMBAH LAPORAN:
//   A. Tahun baru YYYY: buat folder landingpage/assets/REPORT/YYYY/EN (dan ID bila ada),
//      simpan PDF bulanan & 13-yearly.pdf, lalu tambah entry di reportYears.
//   B. Menambah versi bahasa: taruh PDF di folder LANG terkait & tambahkan key di map bulan.
const MONTH_PDF_FILES = {
    '01': { EN: '01-january.pdf', ID: '01-january.pdf' },
    '02': { EN: '02-february.pdf', ID: '02-february.pdf' },
    '03': { EN: '03-march.pdf', ID: '03-march.pdf' },
    '04': { EN: '04-april.pdf', ID: '04-april.pdf' },
    '05': { EN: '05-may.pdf', ID: '05-may.pdf' },
    '06': { EN: '06-june.pdf', ID: '06-june.pdf' },
    '07': { EN: '07-july.pdf', ID: '07-july.pdf' },
    '08': { EN: '08-august.pdf', ID: '08-august.pdf' },
    '09': { EN: '09-september.pdf', ID: '09-september.pdf' },
    '10': { EN: '10-october.pdf', ID: '10-october.pdf' },
    '11': { EN: '11-november.pdf', ID: '11-november.pdf' },
    '12': { EN: '12-december.pdf', ID: '12-december.pdf' },
};

// Helper: ambil hanya bahasa yg benar-benar tersedia (EN-only utk tahun tanpa versi ID).
const enOnly = mm => ({ EN: MONTH_PDF_FILES[mm].EN });

const reportYears = {
    '2024': {
        months: Object.assign({}, MONTH_PDF_FILES), // EN + ID lengkap
        yearly: { html: 'report-2024-yearly.html', pdf: { EN: '13-yearly.pdf' } },
    },
    '2025': {
        months: Object.assign({}, MONTH_PDF_FILES), // EN + ID lengkap
        yearly: { html: 'report-2025-yearly.html', pdf: { EN: '13-yearly.pdf' } },
    },
    '2026': {
        // EN tersedia untuk Jan-Agustus; versi ID menyusul untuk Mar & Jun.
        months: {
            '01': { EN: '01-january.pdf', ID: '01-january.pdf' },
            '02': { EN: '02-february.pdf', ID: '02-february.pdf' },
            '03': enOnly('03'),
            '04': { EN: '04-april.pdf', ID: '04-april.pdf' },
            '05': { EN: '05-may.pdf', ID: '05-may.pdf' },
            '06': enOnly('06'),
            '07': { EN: '07-july.pdf', ID: '07-july.pdf' },
            '08': { EN: '08-august.pdf', ID: '08-august.pdf' },
        },
        yearly: null,
    },
};

// Index endpoint — dipakai reports.html untuk render daftar tahun & bulan.
app.get('/api/reports/index', (req, res) => {
    const years = Object.keys(reportYears).sort().reverse();
    res.json({
        years: years.map(y => {
            const entry = reportYears[y] || {};
            const monthsObj = entry.months || {};
            // months: { '01': ['EN','ID'], ... } — hanya bulan yang punya minimal 1 bahasa
            const months = {};
            Object.keys(monthsObj).forEach(mm => {
                const langs = monthsObj[mm];
                if (!langs) return;
                const available = (typeof langs === 'string')
                    ? ['EN']  // kompatibilitas data lama
                    : Object.keys(langs).filter(l => langs[l]);
                if (available.length) months[mm] = available;
            });
            const yearlyPdfLangs = entry.yearly && entry.yearly.pdf
                ? (typeof entry.yearly.pdf === 'string'
                    ? ['EN']
                    : Object.keys(entry.yearly.pdf).filter(l => entry.yearly.pdf[l]))
                : [];
            return {
                year: y,
                months: months,
                hasYearly: Boolean(entry.yearly && entry.yearly.html),
                yearlyPdfLangs: yearlyPdfLangs,
            };
        }),
    });
});

app.get('/reports', (req, res) => {
    res.sendFile(path.join(__dirname, '../../landingpage/reports.html'));
});

// Yearly HTML page: /reports/2024/yearly
app.get('/reports/:year/yearly', (req, res) => {
    const entry = reportYears[req.params.year];
    if (!entry || !entry.yearly || !entry.yearly.html) {
        return res.status(404).send('Not Found');
    }
    res.sendFile(path.join(__dirname, '../../landingpage', entry.yearly.html));
});

// Quell Chrome DevTools probe request and common favicon 404 noise
app.get('/.well-known/appspecific/com.chrome.devtools.json', (req, res) => {
    res.setHeader('Content-Type', 'application/json');
    res.send(JSON.stringify({ status: 'ok' }));
});

app.get('/favicon.ico', (req, res) => {
    res.status(204).end();
});

// Logout endpoint
app.post('/api/admin/logout', (req, res) => {
    const authHeader = req.headers.authorization;

    if (authHeader && authHeader.startsWith('Bearer ')) {
        sessions.delete(authHeader.substring(7));
    }

    // Also drop the httpOnly cookie session, if that is how this client
    // authenticated.
    const cookies = parseCookies(req);
    if (cookies[ADMIN_SESSION_COOKIE]) {
        sessions.delete(cookies[ADMIN_SESSION_COOKIE]);
    }
    clearAdminSessionCookie(req, res, isSecureRequest);

    res.json({ message: 'Logout berhasil' });
});

// Current admin session, used by the pages to restore state after a reload
// without reading the token from localStorage.
app.get('/api/admin/session', authenticateAdmin, (req, res) => {
    res.json({ user: req.admin });
});

app.post('/api/monitoring/login', loginRateLimiter, async (req, res) => {
    const email = String(req.body?.email || '').trim().toLowerCase();
    const password = String(req.body?.password || '');

    if (!email || !password) {
        return res.status(400).json({ message: 'Email dan password diperlukan' });
    }

    try {
        const rows = await db.query(
            `SELECT id, email, password_hash, role, display_name, access_country_name, access_country_code, is_active
             FROM monitoring_user
             WHERE email = ?
             LIMIT 1`,
            [email]
        );

        if (!rows.length || !rows[0].is_active || !verifyPassword(password, rows[0].password_hash)) {
            recordLoginFailure(req);
            return res.status(401).json({ message: 'Email atau password salah' });
        }

        clearLoginFailures(req);
        const user = mapMonitoringUserRow(rows[0]);

        const token = generateToken();
        monitoringSessions.set(token, {
            user,
            createdAt: Date.now()
        });

        setMonitoringSessionCookie(req, res, token, isSecureRequest);
        res.json({
            message: 'Monitoring login successful',
            user
        });
    } catch (error) {
        console.error('Monitoring login error:', error);
        res.status(500).json({ message: 'Failed to log in to monitoring' });
    }
});

app.get('/api/monitoring/session', (req, res) => {
    // A user may be signed in either through the monitoring login OR the admin
    // panel. Both are portal staff, so the landing page should treat either as
    // "signed in" (previously only the monitoring cookie was checked, so an
    // admin-panel login still showed "Requires a monitoring account").
    const monitoringInfo = getMonitoringSessionFromRequest(req);
    if (monitoringInfo) {
        return res.json({ user: monitoringInfo.session.user });
    }

    const adminInfo = getAdminSessionFromRequest(req);
    if (adminInfo) {
        return res.json({ user: adminInfo.session.user });
    }

    return res.status(401).json({ message: 'Not signed in' });
});

app.post('/api/monitoring/change-password', authenticateMonitoring, async (req, res) => {
    const currentPassword = String(req.body?.currentPassword || '');
    const newPassword = String(req.body?.newPassword || '');

    if (!currentPassword || !newPassword) {
        return res.status(400).json({ message: 'Current password and new password are required' });
    }

    if (newPassword.length < 8) {
        return res.status(400).json({ message: 'New password must be at least 8 characters' });
    }

    if (currentPassword === newPassword) {
        return res.status(400).json({ message: 'New password must be different from the current password' });
    }

    try {
        const rows = await db.query(
            `SELECT id, email, password_hash, role, display_name, access_country_name, access_country_code, is_active
             FROM monitoring_user
             WHERE id = ?
             LIMIT 1`,
            [req.monitoringUser.id]
        );

        if (!rows.length || !rows[0].is_active) {
            monitoringSessions.delete(req.monitoringSessionToken);
            clearMonitoringSessionCookie(req, res, isSecureRequest);
            return res.status(401).json({ message: 'Monitoring user is inactive or was not found' });
        }

        if (!verifyPassword(currentPassword, rows[0].password_hash)) {
            return res.status(400).json({ message: 'Current password is incorrect' });
        }

        await db.execute(
            `UPDATE monitoring_user
             SET password_hash = ?
             WHERE id = ?`,
            [createPasswordHash(newPassword), req.monitoringUser.id]
        );

        const user = mapMonitoringUserRow(rows[0]);
        // Invalidate this user's other sessions; the current one is refreshed
        // below so the user stays logged in where they changed the password.
        monitoringSessions.deleteByUserId(user.id, hashToken(req.monitoringSessionToken));

        monitoringSessions.set(req.monitoringSessionToken, {
            user,
            createdAt: Date.now()
        });

        res.json({
            message: 'Password updated successfully',
            user
        });
    } catch (error) {
        console.error('Monitoring change password error:', error);
        res.status(500).json({ message: 'Failed to update password' });
    }
});

app.post('/api/monitoring/logout', (req, res) => {
    const sessionInfo = getMonitoringSessionFromRequest(req);
    if (sessionInfo) {
        monitoringSessions.delete(sessionInfo.token);
    }

    clearMonitoringSessionCookie(req, res, isSecureRequest);
    res.json({ message: 'Monitoring logout successful' });
});

// Endpoint untuk ambil data JSON
app.get('/api/issues', authenticateMonitoring, async (req, res) => {
    try {
        const countryRows = await getCountryRows();
        const countryMatchers = buildCountryMatchers(countryRows);
        const issues = await readIssuesData();
        const filteredIssues = filterIssuesForMonitoringUser(issues, req.monitoringUser, countryMatchers);
        res.json(filteredIssues);
    } catch (error) {
        console.error("Error reading issues.json:", error);
        res.status(500).json({ error: "Gagal baca file" });
    }
});

app.get('/api/summary', authenticateMonitoring, async (req, res) => {
    try {
        const countryRows = await getCountryRows();
        const countryMatchers = buildCountryMatchers(countryRows);
        const issues = await readIssuesData();
        const filteredIssues = filterIssuesForMonitoringUser(issues, req.monitoringUser, countryMatchers);
        const total = filteredIssues.length;
        const closed = filteredIssues.filter(i => {
            const status = (i.status || '').toLowerCase().trim();
            return status === 'closed';
        }).length;
        const backlog = total - closed;
        res.json({ total, closed, backlog });
    } catch (error) {
        console.error("Error building summary:", error);
        res.status(500).json({ error: "Gagal baca file" });
    }
});


// Endpoint untuk waktu pembaruan terakhir
app.get('/api/last-updated', authenticateMonitoring, (req, res) => {
    fs.stat(path.join(__dirname, '../issues.json'), (err, stats) => {
        if (err) return res.status(500).json({ error: "File tidak ditemukan" });
        res.json({
            lastUpdated: new Date(stats.mtime).toLocaleString('id-ID', { timeZone: 'Asia/Jakarta' })
        });
    });
});

// === LOGS API ENDPOINTS ===
// GET logs/scrape.log (last N lines)
app.get('/api/logs/scrape', authenticateAdmin, async (req, res) => {
    const linesParam = parseInt(req.query.lines, 10);
    const maxLines = Number.isFinite(linesParam) && linesParam > 0 ? Math.min(linesParam, 5000) : 1000;
    const logPath = path.join(__dirname, '../logs/scrape.log');

    try {
        const content = await fs.promises.readFile(logPath, 'utf8');
        const allLines = content.split(/\r?\n/);
        const result = allLines.slice(-maxLines);
        res.json({
            totalLines: allLines.length,
            returnedLines: result.length,
            lines: result
        });
    } catch (err) {
        console.error('Error reading scrape.log:', err);
        res.status(500).json({ error: 'Gagal membaca log', message: err.message });
    }
});

// === PUBLIC API ENDPOINTS ===

// GET semua countries (public endpoint untuk filter)
app.get('/api/countries', authenticateMonitoring, async (req, res) => {
    try {
        const rows = await getCountryRows();
        res.json(filterCountryRowsForMonitoringUser(rows, req.monitoringUser));
    } catch (err) {
        console.error("Error fetching countries:", err);
        res.status(500).json({ error: err.message });
    }
});

// === ADMIN API ENDPOINTS ===

app.get('/api/admin/monitoring-users', authenticateAdmin, requireSuperAdmin, async (req, res) => {
    try {
        const rows = await db.query(
            `SELECT id, email, role, display_name, access_country_name, access_country_code, is_active, created_at, updated_at
             FROM monitoring_user
             ORDER BY FIELD(role, 'super_admin', 'admin', 'user'), display_name ASC, email ASC`
        );
        res.json(rows.map(mapMonitoringUserRow));
    } catch (error) {
        console.error('Error fetching monitoring users:', error);
        res.status(500).json({ message: 'Gagal mengambil data user monitoring' });
    }
});

app.post('/api/admin/monitoring-users', authenticateAdmin, requireSuperAdmin, async (req, res) => {
    const email = String(req.body?.email || '').trim().toLowerCase();
    const password = String(req.body?.password || '');
    const isActive = req.body?.isActive !== false;
    const defaults = buildMonitoringUserDefaults({
        role: req.body?.role,
        displayName: req.body?.displayName,
        accessCountryName: req.body?.accessCountryName,
        accessCountryCode: req.body?.accessCountryCode
    });

    if (!email || !password) {
        return res.status(400).json({ message: 'Email dan password wajib diisi' });
    }

    if (password.length < MIN_PASSWORD_LENGTH) {
        return res.status(400).json({ message: `Password minimal ${MIN_PASSWORD_LENGTH} karakter` });
    }

    if (!defaults.displayName) {
        return res.status(400).json({ message: 'Display name wajib diisi' });
    }

    if (defaults.role === 'user' && !defaults.accessCountryName) {
        return res.status(400).json({ message: 'Country wajib dipilih untuk user biasa' });
    }

    try {
        const result = await db.execute(
            `INSERT INTO monitoring_user (email, password_hash, role, display_name, access_country_name, access_country_code, is_active)
             VALUES (?, ?, ?, ?, ?, ?, ?)`,
            [
                email,
                createPasswordHash(password),
                defaults.role,
                defaults.displayName,
                defaults.accessCountryName,
                defaults.accessCountryCode,
                isActive ? 1 : 0
            ]
        );

        const rows = await db.query(
            `SELECT id, email, role, display_name, access_country_name, access_country_code, is_active, created_at, updated_at
             FROM monitoring_user
             WHERE id = ?
             LIMIT 1`,
            [result.insertId]
        );

        await logAdminAction(req, 'create', 'monitoring_user', result.insertId, {
            email, role: defaults.role, displayName: defaults.displayName,
            accessCountryName: defaults.accessCountryName
        });

        res.json({
            message: 'User monitoring berhasil dibuat',
            user: mapMonitoringUserRow(rows[0])
        });
    } catch (error) {
        if (error.code === 'ER_DUP_ENTRY') {
            return res.status(400).json({ message: 'Email sudah digunakan' });
        }
        console.error('Error creating monitoring user:', error);
        res.status(500).json({ message: 'Gagal membuat user monitoring' });
    }
});

app.put('/api/admin/monitoring-users/:id', authenticateAdmin, requireSuperAdmin, async (req, res) => {
    const userId = Number(req.params.id);
    const email = String(req.body?.email || '').trim().toLowerCase();
    const password = String(req.body?.password || '');
    const isActive = req.body?.isActive !== false;
    const defaults = buildMonitoringUserDefaults({
        role: req.body?.role,
        displayName: req.body?.displayName,
        accessCountryName: req.body?.accessCountryName,
        accessCountryCode: req.body?.accessCountryCode
    });

    if (!userId || !email) {
        return res.status(400).json({ message: 'ID user dan email wajib diisi' });
    }

    if (!defaults.displayName) {
        return res.status(400).json({ message: 'Display name wajib diisi' });
    }

    if (defaults.role === 'user' && !defaults.accessCountryName) {
        return res.status(400).json({ message: 'Country wajib dipilih untuk user biasa' });
    }

    if (password && password.length < MIN_PASSWORD_LENGTH) {
        return res.status(400).json({ message: `Password minimal ${MIN_PASSWORD_LENGTH} karakter` });
    }

    try {
        const existingRows = await db.query(
            `SELECT id, role, email FROM monitoring_user WHERE id = ? LIMIT 1`,
            [userId]
        );
        if (!existingRows.length) {
            return res.status(404).json({ message: 'User monitoring tidak ditemukan' });
        }

        if (existingRows[0].role === 'super_admin' && defaults.role !== 'super_admin') {
            const totalSuperAdmins = await countMonitoringUsersByRole('super_admin');
            if (totalSuperAdmins <= 1) {
                return res.status(400).json({ message: 'Minimal harus ada satu super admin aktif' });
            }
        }

        if (existingRows[0].role === 'super_admin' && !isActive) {
            const totalSuperAdmins = await countMonitoringUsersByRole('super_admin');
            if (totalSuperAdmins <= 1) {
                return res.status(400).json({ message: 'Super admin terakhir tidak boleh dinonaktifkan' });
            }
        }

        if (password) {
            await db.execute(
                `UPDATE monitoring_user
                 SET email = ?, password_hash = ?, role = ?, display_name = ?, access_country_name = ?, access_country_code = ?, is_active = ?
                 WHERE id = ?`,
                [
                    email,
                    createPasswordHash(password),
                    defaults.role,
                    defaults.displayName,
                    defaults.accessCountryName,
                    defaults.accessCountryCode,
                    isActive ? 1 : 0,
                    userId
                ]
            );
        } else {
            await db.execute(
                `UPDATE monitoring_user
                 SET email = ?, role = ?, display_name = ?, access_country_name = ?, access_country_code = ?, is_active = ?
                 WHERE id = ?`,
                [
                    email,
                    defaults.role,
                    defaults.displayName,
                    defaults.accessCountryName,
                    defaults.accessCountryCode,
                    isActive ? 1 : 0,
                    userId
                ]
            );
        }

        const rows = await db.query(
            `SELECT id, email, role, display_name, access_country_name, access_country_code, is_active, created_at, updated_at
             FROM monitoring_user
             WHERE id = ?
             LIMIT 1`,
            [userId]
        );

        await logAdminAction(req, 'update', 'monitoring_user', userId, {
            email, role: defaults.role, displayName: defaults.displayName,
            accessCountryName: defaults.accessCountryName,
            passwordChanged: Boolean(password)
        });

        res.json({
            message: 'User monitoring berhasil diperbarui',
            user: mapMonitoringUserRow(rows[0])
        });
    } catch (error) {
        if (error.code === 'ER_DUP_ENTRY') {
            return res.status(400).json({ message: 'Email sudah digunakan' });
        }
        console.error('Error updating monitoring user:', error);
        res.status(500).json({ message: 'Gagal memperbarui user monitoring' });
    }
});

app.delete('/api/admin/monitoring-users/:id', authenticateAdmin, requireSuperAdmin, async (req, res) => {
    const userId = Number(req.params.id);
    if (!userId) {
        return res.status(400).json({ message: 'ID user tidak valid' });
    }

    try {
        const rows = await db.query(
            `SELECT id, role FROM monitoring_user WHERE id = ? LIMIT 1`,
            [userId]
        );
        if (!rows.length) {
            return res.status(404).json({ message: 'User monitoring tidak ditemukan' });
        }

        if (rows[0].role === 'super_admin') {
            const totalSuperAdmins = await countMonitoringUsersByRole('super_admin');
            if (totalSuperAdmins <= 1) {
                return res.status(400).json({ message: 'Super admin terakhir tidak boleh dihapus' });
            }
        }

        await db.execute(`DELETE FROM monitoring_user WHERE id = ?`, [userId]);
        await logAdminAction(req, 'delete', 'monitoring_user', userId, { role: rows[0].role });
        res.json({ message: 'User monitoring berhasil dihapus' });
    } catch (error) {
        console.error('Error deleting monitoring user:', error);
        res.status(500).json({ message: 'Gagal menghapus user monitoring' });
    }
});

// GET admin audit log (super admin only), terbaru dulu.
app.get('/api/admin/audit-log', authenticateAdmin, requireSuperAdmin, async (req, res) => {
    const limit = Math.min(Math.max(parseInt(req.query.limit, 10) || 100, 1), 500);
    try {
        // LIMIT tidak bisa dipakai sebagai placeholder di mysql2 prepared
        // statement (menyebabkan "Incorrect arguments to mysqld_stmt_execute").
        // `limit` sudah di-clamp ke integer 1..500 sehingga aman diinterpolasi.
        const rows = await db.query(
            `SELECT id, actor_email, actor_id, action, target_type, target_id, detail, ip, created_at
             FROM admin_audit_log
             ORDER BY id DESC
             LIMIT ${limit}`
        );
        res.json(rows);
    } catch (error) {
        console.error('Error fetching audit log:', error);
        res.status(500).json({ message: 'Gagal mengambil audit log' });
    }
});

// GET semua countries (admin endpoint)
app.get('/api/admin/countries', authenticateAdmin, async (req, res) => {
    try {
        const rows = await db.query("SELECT * FROM country ORDER BY name");
        res.json(rows);
    } catch (err) {
        console.error("Error fetching countries:", err);
        res.status(500).json({ error: err.message });
    }
});

// POST tambah country baru
app.post('/api/admin/countries', authenticateAdmin, async (req, res) => {
    const { name, country_code } = req.body;

    if (!name || !country_code) {
        return res.status(400).json({ error: 'Name and country_code are required' });
    }

    try {
        const result = await db.execute("INSERT INTO country (name, country_code) VALUES (?, ?)", [name, country_code]);
        await logAdminAction(req, 'create', 'country', result.insertId, { name, country_code });
        res.json({ id: result.insertId, name, country_code });
    } catch (err) {
        if (err.code === 'ER_DUP_ENTRY') {
            return res.status(400).json({ error: 'Country code already exists' });
        }
        console.error("Error inserting country:", err);
        res.status(500).json({ error: err.message });
    }
});

// DELETE country
app.delete('/api/admin/countries/:id', authenticateAdmin, async (req, res) => {
    const id = req.params.id;

    try {
        // Jangan hapus negara yang masih dipakai user (role 'user' memakai
        // access_country_name untuk membatasi data). Cegah agar user tidak
        // kehilangan akses datanya secara diam-diam.
        const countryRows = await db.query(
            'SELECT id, name, country_code FROM country WHERE id = ? LIMIT 1',
            [id]
        );
        if (!countryRows.length) {
            return res.status(404).json({ error: 'Country not found' });
        }
        const country = countryRows[0];

        const usage = await db.query(
            `SELECT COUNT(*) AS total FROM monitoring_user
             WHERE access_country_name = ? OR access_country_code = ?`,
            [country.name, country.country_code]
        );
        const usedBy = Number(usage[0]?.total || 0);
        if (usedBy > 0) {
            return res.status(409).json({
                error: `Country masih dipakai oleh ${usedBy} user. Ubah negara user tersebut terlebih dahulu.`,
                usedBy
            });
        }

        const result = await db.execute("DELETE FROM country WHERE id = ?", [id]);
        if (result.affectedRows === 0) {
            return res.status(404).json({ error: 'Country not found' });
        }
        await logAdminAction(req, 'delete', 'country', id, {
            name: country.name, country_code: country.country_code
        });
        res.json({ message: 'Country deleted successfully' });
    } catch (err) {
        console.error("Error deleting country:", err);
        res.status(500).json({ error: err.message });
    }
});

// Test endpoint for debugging
app.get('/api/admin/test', authenticateAdmin, (req, res) => {
    res.json({ message: 'Admin routes are working' });
});

// GET list available charts for a month/year
app.get('/api/admin/charts/:bulan/:tahun', authenticateAdmin, async (req, res) => {
    const { bulan, tahun } = req.params;
    if (!bulan || !tahun) {
        return res.status(400).json({ error: 'Bulan dan tahun diperlukan' });
    }

    try {
        const chartDir = path.join(__dirname, '..', 'charts');
        const chartTypes = ['Status_Vertical', 'Status_Horizontal', 'Status_Pie', 'StatusAll_Vertical', 'StatusAll_Horizontal', 'StatusAll_Pie', 'Country', 'CountryStatus', 'Category'];
        const availableCharts = [];

        for (const type of chartTypes) {
            const fileName = `Laporan_Chart_${type}_${bulan}_${tahun}.png`;
            const filePath = path.join(chartDir, fileName);
            try {
                await fs.promises.access(filePath);
                availableCharts.push({ type, fileName });
            } catch (err) {
                // File doesn't exist, skip
            }
        }

        res.json({ charts: availableCharts, bulan, tahun });
    } catch (err) {
        console.error('Error listing charts:', err);
        res.status(500).json({ error: 'Gagal mendapatkan daftar chart' });
    }
});

// GET download all charts as ZIP
app.get('/api/admin/download-all-charts/:bulan/:tahun', authenticateAdmin, async (req, res) => {
    const { bulan, tahun } = req.params;
    if (!bulan || !tahun) {
        return res.status(400).json({ error: 'Bulan dan tahun diperlukan' });
    }

    try {
        const chartDir = path.join(__dirname, '..', 'charts');
        const chartTypes = ['Status_Vertical', 'Status_Horizontal', 'Status_Pie', 'StatusAll_Vertical', 'StatusAll_Horizontal', 'StatusAll_Pie', 'Country', 'CountryStatus', 'Category'];
        const zip = new AdmZip();
        let addedCount = 0;

        for (const type of chartTypes) {
            const fileName = `Laporan_Chart_${type}_${bulan}_${tahun}.png`;
            const filePath = path.join(chartDir, fileName);
            try {
                await fs.promises.access(filePath);
                const fileBuffer = await fs.promises.readFile(filePath);
                zip.addFile(fileName, fileBuffer);
                addedCount++;
            } catch (err) {
                // File doesn't exist, skip
            }
        }

        if (addedCount === 0) {
            return res.status(404).json({
                error: 'Tidak ada chart yang tersedia',
                message: 'Silakan generate monthly report terlebih dahulu.'
            });
        }

        const zipBuffer = zip.toBuffer();
        const zipFileName = `Laporan_Charts_${bulan}_${tahun}.zip`;

        res.setHeader('Content-Type', 'application/zip');
        res.setHeader('Content-Disposition', `attachment; filename="${zipFileName}"`);
        res.setHeader('Content-Length', zipBuffer.length);
        res.send(zipBuffer);
    } catch (err) {
        console.error('Error creating charts ZIP:', err);
        res.status(500).json({ error: 'Gagal membuat ZIP chart', message: err.message });
    }
});

// GET download specific chart image (with type)
app.get('/api/admin/download-chart/:bulan/:tahun/:type', authenticateAdmin, async (req, res) => {
    const { bulan, tahun, type } = req.params;

    if (!bulan || !tahun) {
        return res.status(400).json({ error: 'Bulan dan tahun diperlukan' });
    }

    try {
        const chartDir = path.join(__dirname, '..', 'charts');
        const chartFileName = `Laporan_Chart_${type}_${bulan}_${tahun}.png`;
        const chartPath = path.join(chartDir, chartFileName);

        // Check if file exists
        try {
            await fs.promises.access(chartPath);
        } catch (err) {
            return res.status(404).json({
                error: 'Chart tidak ditemukan',
                message: `File ${chartFileName} belum dibuat. Silakan generate monthly report terlebih dahulu.`
            });
        }

        // Send file
        res.setHeader('Content-Type', 'image/png');
        res.setHeader('Content-Disposition', `attachment; filename="${chartFileName}"`);

        const fileStream = fs.createReadStream(chartPath);
        fileStream.pipe(res);
    } catch (err) {
        console.error('Error downloading chart:', err);
        res.status(500).json({ error: 'Gagal mengunduh chart', message: err.message });
    }
});

// GET download chart image (backward compatibility - without type)
app.get('/api/admin/download-chart/:bulan/:tahun', authenticateAdmin, async (req, res) => {
    const { bulan, tahun } = req.params;

    if (!bulan || !tahun) {
        return res.status(400).json({ error: 'Bulan dan tahun diperlukan' });
    }

    try {
        const chartDir = path.join(__dirname, '..', 'charts');

        // Try old format first for backward compatibility
        let chartFileName = `Laporan_Chart_${bulan}_${tahun}.png`;
        let chartPath = path.join(chartDir, chartFileName);

        try {
            await fs.promises.access(chartPath);
        } catch (err) {
            // Old format doesn't exist, try Status chart
            chartFileName = `Laporan_Chart_Status_${bulan}_${tahun}.png`;
            chartPath = path.join(chartDir, chartFileName);
        }

        // Check if file exists
        try {
            await fs.promises.access(chartPath);
        } catch (err) {
            return res.status(404).json({
                error: 'Chart tidak ditemukan',
                message: `File ${chartFileName} belum dibuat. Silakan generate monthly report terlebih dahulu.`
            });
        }

        // Send file
        res.setHeader('Content-Type', 'image/png');
        res.setHeader('Content-Disposition', `attachment; filename="${chartFileName}"`);

        const fileStream = fs.createReadStream(chartPath);
        fileStream.pipe(res);
    } catch (err) {
        console.error('Error downloading chart:', err);
        res.status(500).json({ error: 'Gagal mengunduh chart', message: err.message });
    }
});

// POST generate monthly report
app.post('/api/admin/monthly-report', authenticateAdmin, async (req, res) => {
    let { bulan, tahun } = req.body;

    if (!bulan) {
        return res.status(400).json({ error: 'Bulan diperlukan' });
    }
    if (!tahun) {
        return res.status(400).json({ error: 'Tahun diperlukan' });
    }

    // Translate Indonesian month to English
    const monthTranslation = {
        'Januari': 'January', 'Februari': 'February', 'Maret': 'March', 'April': 'April',
        'Mei': 'May', 'Juni': 'June', 'Juli': 'July', 'Agustus': 'August',
        'September': 'September', 'Oktober': 'October', 'November': 'November', 'Desember': 'December'
    };
    const bulanEnglish = monthTranslation[bulan] || bulan;

    if (monthlyReportGenerationInProgress) {
        return res.status(429).json({ error: 'Laporan sedang diproses', message: 'Monthly report generation is already running. Please wait until it finishes.' });
    }

    monthlyReportGenerationInProgress = true;

    try {
        const templatePath = path.join(__dirname, '../template_with_placeholder.docx');
        const templateBuffer = await fs.promises.readFile(templatePath);

        // Open docx as zip and replace placeholders across all relevant XML parts
        const zip = new AdmZip(templateBuffer);
        const entries = zip.getEntries();
        if (!entries || entries.length === 0) {
            return res.status(500).json({ error: 'Template DOCX tidak valid' });
        }

        const interleavedBulan = new RegExp(
            '\\$\\s*(?:<[^>]+>\\s*)*b\\s*(?:<[^>]+>\\s*)*u\\s*(?:<[^>]+>\\s*)*l\\s*(?:<[^>]+>\\s*)*a\\s*(?:<[^>]+>\\s*)*n',
            'gi'
        );
        const interleavedTahun = new RegExp(
            '\\$\\s*(?:<[^>]+>\\s*)*t\\s*(?:<[^>]+>\\s*)*a\\s*(?:<[^>]+>\\s*)*h\\s*(?:<[^>]+>\\s*)*u\\s*(?:<[^>]+>\\s*)*n',
            'gi'
        );
        // Fix common template typo: "14s" -> "14" even if split across runs
        const interleaved14s = new RegExp(
            '1(?:<[^>]+>\\s*)*4(?:<[^>]+>\\s*)*s',
            'gi'
        );

        entries.forEach((entry) => {
            const name = entry.entryName;
            if (!name.startsWith('word/') || !name.endsWith('.xml')) return;
            const content = entry.getData().toString('utf8');
            let patched = content
                .replace(/\$bulan/g, bulanEnglish)
                .replace(/\$tahun/g, tahun)
                .replace(interleavedBulan, bulanEnglish)
                .replace(interleavedTahun, tahun)
                .replace(/14s/g, '14')
                .replace(interleaved14s, '14');
            if (patched !== content) {
                zip.updateFile(name, Buffer.from(patched, 'utf8'));
            }
        });

        // Read issues and prepare Tabel 1 rows (Surface issues of selected month/year)
        const issuesPath = path.join(__dirname, '../issues.json');
        try {
            const issuesData = await fs.promises.readFile(issuesPath, 'utf8');
            const issues = JSON.parse(issuesData);

            // Map English month to 3-letter abbreviation used in issues.json
            const mapEngToAbbr = {
                'January': 'Jan', 'February': 'Feb', 'March': 'Mar', 'April': 'Apr', 'May': 'May', 'June': 'Jun', 'July': 'Jul', 'August': 'Aug', 'September': 'Sep', 'October': 'Oct', 'November': 'Nov', 'December': 'Dec'
            };
            const engMon = mapEngToAbbr[bulanEnglish] || bulanEnglish;
            const yy = ('' + tahun).slice(-2);

            const filtered = issues.filter(it => {
                const cat = (it.wigosIssueCategory || '').toLowerCase();
                const summary = (it.summary || '').toLowerCase();
                const created = (it.created || ''); // e.g., 08/Jul/25
                const isSurface = cat.includes('surface') || (!cat && summary.includes('surface'));
                return isSurface && created.includes(`/${engMon}/`) && created.endsWith(yy);
            });

            // Escape helper
            const esc = (s) => String(s || '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
            // We'll decide cell builder later after we inspect table structure
            let rowsXml = '';
            // Helpers to enforce 8pt font and optional italic in generated cells
            const runPr = (italic) => italic
                ? '<w:rPr><w:i/><w:sz w:val="16"/><w:szCs w:val="16"/></w:rPr>'
                : '<w:rPr><w:sz w:val="16"/><w:szCs w:val="16"/></w:rPr>';
            const cell = (text, italic = false) => `
                <w:tc>
                  <w:tcPr><w:vAlign w:val="center"/></w:tcPr>
                  <w:p>
                    <w:pPr><w:jc w:val="center"/></w:pPr>
                    <w:r>${runPr(italic)}<w:t>${esc(text)}</w:t></w:r>
                  </w:p>
                </w:tc>
            `.replace(/\n\s+/g, '');
            const extractParams = (s) => {
                const terms = ['pressure', 'temperature', 'zonal wind', 'meridional wind', 'relative humidity'];
                const lower = String(s || '').toLowerCase();
                const found = terms.filter(t => lower.includes(t));
                return found.join(', ');
            };
            const monthMap = { Jan: 0, Feb: 1, Mar: 2, Apr: 3, May: 4, Jun: 5, Jul: 6, Aug: 7, Sep: 8, Oct: 9, Nov: 10, Dec: 11 };
            const monthNames = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
            const formatDateNice = (created, summary) => {
                const c = String(created || '').trim();
                // Pattern: dd/Mon/yy (e.g., 03/Jun/25)
                let m = c.match(/^(\d{2})\/([A-Za-z]{3})\/(\d{2})$/);
                if (m) {
                    const dd = m[1];
                    const mon = m[2].slice(0, 1).toUpperCase() + m[2].slice(1, 3).toLowerCase();
                    const yy = parseInt(m[3], 10);
                    const yyyy = yy >= 70 ? 1900 + yy : 2000 + yy;
                    return `${dd} ${mon} ${yyyy}`;
                }
                // Fallback: summary starts with ddMMyyyy (e.g., 17102025-...)
                const s = String(summary || '');
                m = s.match(/^(\d{2})(\d{2})(\d{4})\b/);
                if (m) {
                    const dd = m[1];
                    const mm = parseInt(m[2], 10) - 1;
                    const yyyy = parseInt(m[3], 10);
                    const mon = monthNames[Math.max(0, Math.min(11, mm))];
                    return `${dd} ${mon} ${yyyy}`;
                }
                // As-is if unrecognized
                return c || '';
            };
            const extractCountry = (s) => {
                const str = String(s || '');
                const m = str.match(/^[^\-]*-\s*([^\-]+?)\s*-+/);
                if (!m) return '';

                let country = m[1].trim();

                // Map country codes to full names (case-insensitive)
                const countryMap = {
                    'SIN': 'Singapore',
                    'PNG': 'Papua New Guinea',
                    'ID': 'Indonesia',
                    'IDN': 'Indonesia',
                    'INDONESIA': 'Indonesia',
                    'SINGAPORE': 'Singapore',
                    'MALAYSIA': 'Malaysia',
                    'MYS': 'Malaysia',
                    'PHILIPPINES': 'Philippines',
                    'PHL': 'Philippines',
                    'THAILAND': 'Thailand',
                    'THA': 'Thailand',
                    'VIETNAM': 'Vietnam',
                    'VNM': 'Vietnam',
                    'BRUNEI': 'Brunei',
                    'BRN': 'Brunei',
                    'CAMBODIA': 'Cambodia',
                    'KHM': 'Cambodia',
                    'LAOS': 'Laos',
                    'LAO': 'Laos',
                    'MYANMAR': 'Myanmar',
                    'MMR': 'Myanmar',
                    'TIMOR LESTE': 'Timor Leste',
                    'TLS': 'Timor Leste'
                };

                // Check if country is a code that needs mapping (case-insensitive)
                const upperCountry = country.toUpperCase();
                if (countryMap[upperCountry]) {
                    return countryMap[upperCountry];
                }

                // Normalize to Title Case for consistent grouping
                // This handles cases like "INDONESIA" -> "Indonesia", "indonesia" -> "Indonesia"
                return country.split(/\s+/).map(word =>
                    word.charAt(0).toUpperCase() + word.slice(1).toLowerCase()
                ).join(' ');
            };
            const extractStation = (s) => {
                const parts = String(s || '').split('-').map(t => t.trim()).filter(Boolean);
                if (parts.length < 3) return '';
                // parts[0]=date, parts[1]=country, parts[2]=maybe 'GBON' or station
                let idx = 2;
                if ((parts[2] || '').toLowerCase() === 'gbon') idx = 3;
                return (parts[idx] || '').trim();
            };

            // Set debug headers for inspection
            res.setHeader('X-Table1-Rows', String(filtered.length));
            res.setHeader('X-Table1-Month', engMon);

            {
                // Inject into document.xml: locate the table after "Tabel 1" heading (robust search)
                const docEntry2 = zip.getEntry('word/document.xml');
                if (docEntry2) {
                    let xmlDoc = docEntry2.getData().toString('utf8');

                    // Regex that matches 'Tabel' and '1' across interleaved XML tags/runs
                    // More specific: look for "Tabel 1" followed by "Surface" or "surface"
                    const tabel1SurfaceRegex = new RegExp(
                        'T' + '(?:<[^>]+>\\s*)*' + 'a' + '(?:<[^>]+>\\s*)*' + 'b' + '(?:<[^>]+>\\s*)*' + 'e' + '(?:<[^>]+>\\s*)*' + 'l' +
                        '(?:<[^>]+>\\s*|[^<])*?' + '1' + '(?:<[^>]+>\\s*|[^<])*?' + '(?:[\u002E\uFF0E])?' +
                        '(?:<[^>]+>\\s*|[^<])*?' +
                        's' + '(?:<[^>]+>\\s*)*' + 'u' + '(?:<[^>]+>\\s*)*' + 'r' + '(?:<[^>]+>\\s*)*' + 'f' + '(?:<[^>]+>\\s*)*' + 'a' + '(?:<[^>]+>\\s*)*' + 'c' + '(?:<[^>]+>\\s*)*' + 'e',
                        'i'
                    );

                    const tabel1Regex = new RegExp(
                        'T' + '(?:<[^>]+>\\s*)*' + 'a' + '(?:<[^>]+>\\s*)*' + 'b' + '(?:<[^>]+>\\s*)*' + 'e' + '(?:<[^>]+>\\s*)*' + 'l' +
                        '(?:<[^>]+>\\s*|[^<])*?' + '1' + '(?:<[^>]+>\\s*|[^<])*?' + '(?:[\u002E\uFF0E])?',
                        'i'
                    );

                    let matchIdx = -1;
                    // Try surface-specific match first
                    const m1Surface = tabel1SurfaceRegex.exec(xmlDoc);
                    if (m1Surface && typeof m1Surface.index === 'number') {
                        matchIdx = m1Surface.index;
                    } else {
                        // Fallback to general Tabel 1
                        const m1 = tabel1Regex.exec(xmlDoc);
                        if (m1 && typeof m1.index === 'number') {
                            matchIdx = m1.index;
                        } else {
                            // Try plain text fallback
                            matchIdx = xmlDoc.indexOf('Table 1');
                            if (matchIdx === -1) matchIdx = xmlDoc.indexOf('Tabel 1');
                        }
                    }

                    if (matchIdx === -1) {
                        console.warn('Tabel 1 heading not found in document.xml');
                        res.setHeader('X-Table1-Error', 'Heading not found');
                    } else {
                        // Find target table by scanning tables after heading and picking FIRST one with >=7 cells
                        let startTbl = -1;
                        let scanPos = matchIdx;
                        let selectedCols = 0;
                        let tabel1EndPos = -1;

                        while (true) {
                            const cand = xmlDoc.indexOf('<w:tbl', scanPos);
                            if (cand === -1) break;
                            const tblOpenEnd = xmlDoc.indexOf('>', cand) + 1;
                            const tblEnd = xmlDoc.indexOf('</w:tbl>', tblOpenEnd);
                            if (tblEnd === -1) break;
                            const firstTrStart = xmlDoc.indexOf('<w:tr', tblOpenEnd);
                            const firstTrEnd = firstTrStart !== -1 ? xmlDoc.indexOf('</w:tr>', firstTrStart) : -1;
                            if (firstTrStart !== -1 && firstTrEnd !== -1 && firstTrEnd < tblEnd) {
                                const headerRow = xmlDoc.slice(firstTrStart, firstTrEnd);
                                const colCount = (headerRow.match(/<w:tc\b/g) || []).length;
                                if (colCount >= 7) {
                                    startTbl = cand;
                                    selectedCols = colCount;
                                    tabel1EndPos = tblEnd + 8; // Save end position for Tabel 2 search
                                    break;
                                }
                            }
                            scanPos = tblEnd + 8;
                        }

                        if (startTbl !== -1) {
                            const endStartTbl = xmlDoc.indexOf('>', startTbl) + 1;
                            const endTbl = xmlDoc.indexOf('</w:tbl>', endStartTbl);
                            if (endTbl !== -1) {
                                // Keep the first (header) row, remove subsequent rows, insert data rows after header
                                const firstTrStart = xmlDoc.indexOf('<w:tr', endStartTbl);
                                const firstTrEnd = firstTrStart !== -1 ? xmlDoc.indexOf('</w:tr>', firstTrStart) : -1;
                                if (firstTrStart !== -1 && firstTrEnd !== -1 && firstTrEnd < endTbl) {
                                    const afterFirstTr = firstTrEnd + '</w:tr>'.length;
                                    const xmlBefore = xmlDoc.slice(0, afterFirstTr);
                                    let between = xmlDoc.slice(afterFirstTr, endTbl);
                                    // Remove all existing data rows after header
                                    between = between.replace(/<w:tr[\s\S]*?<\/w:tr>/g, '');

                                    // Build data rows (8pt font on all cells, italic on columns 3, 6, 7)
                                    let rowsXml = '';
                                    if (filtered.length === 0) {
                                        rowsXml += `<w:tr>${cell('No data')}${cell(' ')}${cell(' ', true)}${cell(' ')}${cell(' ')}${cell(' ', true)}${cell(' ', true)}</w:tr>`;
                                    } else {
                                        filtered.forEach((it, idx) => {
                                            const no = String(idx + 1);
                                            const created = it.created || '';
                                            const summary = it.summary || '';
                                            const category = it.wigosIssueCategory || '';
                                            const status = it.status || '';
                                            const wigosId = it.wigosId || '';
                                            const param = extractParams(summary);
                                            const country = extractCountry(summary);
                                            const station = extractStation(summary);
                                            const stationWithWigos = wigosId ? `${station} / ${wigosId}` : station;
                                            const niceDate = formatDateNice(created, summary);
                                            rowsXml += `<w:tr>${cell(no)}${cell(niceDate)}${cell(param, true)}${cell(stationWithWigos)}${cell(country)}${cell(category, true)}${cell(status, true)}</w:tr>`;
                                        });
                                    }

                                    const xmlAfter = xmlDoc.slice(endTbl);
                                    xmlDoc = xmlBefore + rowsXml + between + xmlAfter;

                                    const insertedCount = Math.max(1, filtered.length);
                                    res.setHeader('X-Table1-Inserted', String(insertedCount));
                                } else {
                                    // If header not found, append before end of table
                                    let rowsXml = '';
                                    if (filtered.length === 0) {
                                        rowsXml += `<w:tr>${cell('No data')}${cell(' ')}${cell(' ', true)}${cell(' ')}${cell(' ')}${cell(' ', true)}${cell(' ', true)}</w:tr>`;
                                    } else {
                                        filtered.forEach((it, idx) => {
                                            const no = String(idx + 1);
                                            const created = it.created || '';
                                            const summary = it.summary || '';
                                            const category = it.wigosIssueCategory || '';
                                            const status = it.status || '';
                                            const param = extractParams(summary);
                                            const country = extractCountry(summary);
                                            rowsXml += `<w:tr>${cell(no)}${cell(created)}${cell(param, true)}${cell(summary)}${cell(country)}${cell(category, true)}${cell(status, true)}</w:tr>`;
                                        });
                                    }
                                    xmlDoc = xmlDoc.slice(0, endTbl) + rowsXml + xmlDoc.slice(endTbl);
                                }
                            }
                            zip.updateFile('word/document.xml', Buffer.from(xmlDoc, 'utf8'));
                            if (selectedCols) {
                                res.setHeader('X-Table1-Cols', String(selectedCols));
                            }

                            // Store the end position for Tabel 2 search to start after Tabel 1
                            res.locals = res.locals || {};
                            res.locals.tabel1EndPos = tabel1EndPos;
                        } else {
                            console.warn('Tabel 1 table not found after heading');
                            res.setHeader('X-Table1-Error', 'Table not found');
                        }
                    }
                }
            }
            // === Inject Tabel 2 (Upper-air) in document.xml AFTER Tabel 1 ===
            {
                const tabel2Regex = new RegExp(
                    'T' + '(?:<[^>]+>\\s*)*' + 'a' + '(?:<[^>]+>\\s*)*' + 'b' + '(?:<[^>]+>\\s*)*' + 'e' + '(?:<[^>]+>\\s*)*' + 'l' +
                    '(?:<[^>]+>\\s*|[^<])*?' + '2' + '(?:<[^>]+>\\s*|[^<])*?' + '(?:[\u002E\uFF0E])?',
                    'i'
                );
                // Stronger heading match: contains 'upper'/'upper air' near the heading line
                const tabel2UpperRegex = new RegExp(
                    'T' + '(?:<[^>]+>\\s*)*' + 'a' + '(?:<[^>]+>\\s*)*' + 'b' + '(?:<[^>]+>\\s*)*' + 'e' + '(?:<[^>]+>\\s*)*' + 'l' +
                    '(?:<[^>]+>\\s*|[^<])*?' + '2' + '(?:<[^>]+>\\s*|[^<])*?' +
                    '(?:[\u002E\uFF0E])?' + '(?:<[^>]+>\\s*|[^<])*?' +
                    'u' + '(?:<[^>]+>\\s*)*' + 'p' + '(?:<[^>]+>\\s*)*' + 'p' + '(?:<[^>]+>\\s*)*' + 'e' + '(?:<[^>]+>\\s*)*' + 'r',
                    'i'
                );

                const filteredUA = issues.filter(it => {
                    const catRaw = (it.wigosIssueCategory || '').toLowerCase();
                    const sumRaw = (it.summary || '').toLowerCase();
                    const cat = catRaw.replace(/[\s-]+/g, ' ').trim();
                    const summary = sumRaw.replace(/[\s-]+/g, ' ').trim();
                    const created = (it.created || '');
                    const isUpper = cat.includes('upper air') || (!cat && summary.includes('upper air'));
                    return isUpper && created.includes(`/${engMon}/`) && created.endsWith(yy);
                });

                // Set debug headers for Tabel 2
                res.setHeader('X-Table2-Rows', String(filteredUA.length));

                // Process document.xml to find and update Tabel 2 (search AFTER Tabel 1)
                const docEntry3 = zip.getEntry('word/document.xml');
                if (docEntry3) {
                    let xmlDoc = docEntry3.getData().toString('utf8');

                    // Get the start position after Tabel 1 (if available)
                    const startSearchPos = (res.locals && res.locals.tabel1EndPos) ? res.locals.tabel1EndPos : 0;

                    // Try to find Tabel 2 heading AFTER Tabel 1
                    let matchIdx = -1;
                    const xmlAfterTabel1 = xmlDoc.slice(startSearchPos);
                    const m2 = tabel2UpperRegex.exec(xmlAfterTabel1);
                    if (m2 && typeof m2.index === 'number') {
                        matchIdx = startSearchPos + m2.index;
                    } else {
                        const m2Simple = tabel2Regex.exec(xmlAfterTabel1);
                        if (m2Simple && typeof m2Simple.index === 'number') {
                            matchIdx = startSearchPos + m2Simple.index;
                        } else {
                            let idx = xmlAfterTabel1.indexOf('Table 2');
                            if (idx === -1) idx = xmlAfterTabel1.indexOf('Tabel 2');
                            if (idx !== -1) matchIdx = startSearchPos + idx;
                        }
                    }

                    if (matchIdx === -1) {
                        console.warn('Tabel 2 heading not found in document.xml after Tabel 1');
                        res.setHeader('X-Table2-Error', 'Heading not found');
                    } else {
                        // Find target table after Tabel 2 heading
                        let startTbl = -1;
                        let scanPos = matchIdx;
                        let selectedCols2 = 0;

                        while (true) {
                            const cand = xmlDoc.indexOf('<w:tbl', scanPos);
                            if (cand === -1) break;
                            const tblOpenEnd = xmlDoc.indexOf('>', cand) + 1;
                            const tblEnd = xmlDoc.indexOf('</w:tbl>', tblOpenEnd);
                            if (tblEnd === -1) break;
                            const firstTrStart = xmlDoc.indexOf('<w:tr', tblOpenEnd);
                            const firstTrEnd = firstTrStart !== -1 ? xmlDoc.indexOf('</w:tr>', firstTrStart) : -1;
                            if (firstTrStart !== -1 && firstTrEnd !== -1 && firstTrEnd < tblEnd) {
                                const headerRow = xmlDoc.slice(firstTrStart, firstTrEnd);
                                const colCount = (headerRow.match(/<w:tc\b/g) || []).length;
                                if (colCount >= 7) {
                                    startTbl = cand;
                                    selectedCols2 = colCount;
                                    break;
                                }
                            }
                            scanPos = tblEnd + 8;
                        }

                        if (startTbl !== -1) {
                            const endStartTbl = xmlDoc.indexOf('>', startTbl) + 1;
                            const endTbl = xmlDoc.indexOf('</w:tbl>', endStartTbl);
                            if (endTbl !== -1) {
                                const firstTrStart = xmlDoc.indexOf('<w:tr', endStartTbl);
                                const firstTrEnd = firstTrStart !== -1 ? xmlDoc.indexOf('</w:tr>', firstTrStart) : -1;
                                if (firstTrStart !== -1 && firstTrEnd !== -1 && firstTrEnd < endTbl) {
                                    const afterFirstTr = firstTrEnd + '</w:tr>'.length;
                                    const xmlBefore = xmlDoc.slice(0, afterFirstTr);
                                    let between = xmlDoc.slice(afterFirstTr, endTbl);
                                    between = between.replace(/<w:tr[\s\S]*?<\/w:tr>/g, '');

                                    // Build data rows for Tabel 2
                                    let rowsXml = '';
                                    if (filteredUA.length === 0) {
                                        rowsXml += `<w:tr>${cell('No data')}${cell(' ')}${cell(' ', true)}${cell(' ')}${cell(' ')}${cell(' ', true)}${cell(' ', true)}</w:tr>`;
                                    } else {
                                        filteredUA.forEach((it, idx) => {
                                            const no = String(idx + 1);
                                            const created = it.created || '';
                                            const summary = it.summary || '';
                                            const category = it.wigosIssueCategory || '';
                                            const status = it.status || '';
                                            const wigosId = it.wigosId || '';
                                            const param = extractParams(summary);
                                            const country = extractCountry(summary);
                                            const station = extractStation(summary);
                                            const stationWithWigos = wigosId ? `${station} / ${wigosId}` : station;
                                            const niceDate = formatDateNice(created, summary);
                                            rowsXml += `<w:tr>${cell(no)}${cell(niceDate)}${cell(param, true)}${cell(stationWithWigos)}${cell(country)}${cell(category, true)}${cell(status, true)}</w:tr>`;
                                        });
                                    }

                                    const xmlAfter = xmlDoc.slice(endTbl);
                                    xmlDoc = xmlBefore + rowsXml + between + xmlAfter;

                                    const insertedCount2 = Math.max(1, filteredUA.length);
                                    res.setHeader('X-Table2-Inserted', String(insertedCount2));
                                } else {
                                    // If header not found, append before end of table
                                    let rowsXml = '';
                                    if (filteredUA.length === 0) {
                                        rowsXml += `<w:tr>${cell('No data')}${cell(' ')}${cell(' ', true)}${cell(' ')}${cell(' ')}${cell(' ', true)}${cell(' ', true)}</w:tr>`;
                                    } else {
                                        filteredUA.forEach((it, idx) => {
                                            const no = String(idx + 1);
                                            const created = it.created || '';
                                            const summary = it.summary || '';
                                            const category = it.wigosIssueCategory || '';
                                            const status = it.status || '';
                                            const param = extractParams(summary);
                                            const country = extractCountry(summary);
                                            rowsXml += `<w:tr>${cell(no)}${cell(created)}${cell(param, true)}${cell(summary)}${cell(country)}${cell(category, true)}${cell(status, true)}</w:tr>`;
                                        });
                                    }
                                    xmlDoc = xmlDoc.slice(0, endTbl) + rowsXml + xmlDoc.slice(endTbl);

                                    const insertedCount2 = Math.max(1, filteredUA.length);
                                    res.setHeader('X-Table2-Inserted', String(insertedCount2));
                                }
                            }
                            zip.updateFile('word/document.xml', Buffer.from(xmlDoc, 'utf8'));
                            if (selectedCols2) {
                                res.setHeader('X-Table2-Cols', String(selectedCols2));
                            }
                            res.setHeader('X-Table2-Part', 'word/document.xml');
                        } else {
                            console.warn('Tabel 2 table not found after heading');
                            res.setHeader('X-Table2-Error', 'Table not found');
                        }
                    }
                }
            }

            // === Inject Tabel 3 (All non-OPEN issues) in document.xml AFTER Tabel 2 ===
            {
                const tabel3Regex = new RegExp(
                    'T' + '(?:<[^>]+>\\s*)*' + 'a' + '(?:<[^>]+>\\s*)*' + 'b' + '(?:<[^>]+>\\s*)*' + 'e' + '(?:<[^>]+>\\s*)*' + 'l' +
                    '(?:<[^>]+>\\s*|[^<])*?' + '3' + '(?:<[^>]+>\\s*|[^<])*?' + '(?:[\u002E\uFF0E])?',
                    'i'
                );

                // Filter all issues with status NOT equal to "CLOSED" (all issues up to current date)
                const filteredNonClosed = issues.filter(it => {
                    const status = (it.status || '').toLowerCase().trim();
                    const isNotClosed = status !== 'closed';
                    return isNotClosed;
                });

                // Set debug headers for Tabel 3
                res.setHeader('X-Table3-Rows', String(filteredNonClosed.length));

                // Process document.xml to find and update Tabel 3 (search AFTER Tabel 2)
                const docEntry4 = zip.getEntry('word/document.xml');
                if (docEntry4) {
                    let xmlDoc = docEntry4.getData().toString('utf8');

                    // Get the start position after Tabel 2 (if available)
                    const startSearchPos = (res.locals && res.locals.tabel1EndPos) ? res.locals.tabel1EndPos : 0;

                    // Try to find Tabel 3 heading AFTER Tabel 2
                    let matchIdx = -1;
                    const xmlAfterTabel2 = xmlDoc.slice(startSearchPos);
                    const m3 = tabel3Regex.exec(xmlAfterTabel2);
                    if (m3 && typeof m3.index === 'number') {
                        matchIdx = startSearchPos + m3.index;
                    } else {
                        let idx = xmlAfterTabel2.indexOf('Table 3');
                        if (idx === -1) idx = xmlAfterTabel2.indexOf('Tabel 3');
                        if (idx !== -1) matchIdx = startSearchPos + idx;
                    }

                    if (matchIdx === -1) {
                        console.warn('Tabel 3 heading not found in document.xml after Tabel 2');
                        res.setHeader('X-Table3-Error', 'Heading not found');
                    } else {
                        // Find target table after Tabel 3 heading
                        let startTbl = -1;
                        let scanPos = matchIdx;
                        let selectedCols3 = 0;

                        while (true) {
                            const cand = xmlDoc.indexOf('<w:tbl', scanPos);
                            if (cand === -1) break;
                            const tblOpenEnd = xmlDoc.indexOf('>', cand) + 1;
                            const tblEnd = xmlDoc.indexOf('</w:tbl>', tblOpenEnd);
                            if (tblEnd === -1) break;
                            const firstTrStart = xmlDoc.indexOf('<w:tr', tblOpenEnd);
                            const firstTrEnd = firstTrStart !== -1 ? xmlDoc.indexOf('</w:tr>', firstTrStart) : -1;
                            if (firstTrStart !== -1 && firstTrEnd !== -1 && firstTrEnd < tblEnd) {
                                const headerRow = xmlDoc.slice(firstTrStart, firstTrEnd);
                                const colCount = (headerRow.match(/<w:tc\b/g) || []).length;
                                if (colCount >= 8) {
                                    startTbl = cand;
                                    selectedCols3 = colCount;
                                    break;
                                }
                            }
                            scanPos = tblEnd + 8;
                        }

                        if (startTbl !== -1) {
                            const endStartTbl = xmlDoc.indexOf('>', startTbl) + 1;
                            const endTbl = xmlDoc.indexOf('</w:tbl>', endStartTbl);
                            if (endTbl !== -1) {
                                const firstTrStart = xmlDoc.indexOf('<w:tr', endStartTbl);
                                const firstTrEnd = firstTrStart !== -1 ? xmlDoc.indexOf('</w:tr>', firstTrStart) : -1;
                                if (firstTrStart !== -1 && firstTrEnd !== -1 && firstTrEnd < endTbl) {
                                    const afterFirstTr = firstTrEnd + '</w:tr>'.length;
                                    const xmlBefore = xmlDoc.slice(0, afterFirstTr);
                                    let between = xmlDoc.slice(afterFirstTr, endTbl);
                                    between = between.replace(/<w:tr[\s\S]*?<\/w:tr>/g, '');

                                    // Build data rows for Tabel 3 (8 columns, column 8 is empty)
                                    let rowsXml = '';
                                    if (filteredNonClosed.length === 0) {
                                        rowsXml += `<w:tr>${cell('No data')}${cell(' ')}${cell(' ', true)}${cell(' ')}${cell(' ')}${cell(' ', true)}${cell(' ', true)}${cell(' ')}</w:tr>`;
                                    } else {
                                        filteredNonClosed.forEach((it, idx) => {
                                            const no = String(idx + 1);
                                            const created = it.created || '';
                                            const summary = it.summary || '';
                                            const category = it.wigosIssueCategory || '';
                                            const status = it.status || '';
                                            const wigosId = it.wigosId || '';
                                            const param = extractParams(summary);
                                            const country = extractCountry(summary);
                                            const station = extractStation(summary);
                                            const stationWithWigos = wigosId ? `${station} / ${wigosId}` : station;
                                            const niceDate = formatDateNice(created, summary);
                                            // 8 columns: No, Date, Params(italic), Station/WigosId, Country, Category(italic), Status(italic), Empty
                                            rowsXml += `<w:tr>${cell(no)}${cell(niceDate)}${cell(param, true)}${cell(stationWithWigos)}${cell(country)}${cell(category, true)}${cell(status, true)}${cell(' ')}</w:tr>`;
                                        });
                                    }

                                    const xmlAfter = xmlDoc.slice(endTbl);
                                    xmlDoc = xmlBefore + rowsXml + between + xmlAfter;

                                    const insertedCount3 = Math.max(1, filteredNonClosed.length);
                                    res.setHeader('X-Table3-Inserted', String(insertedCount3));

                                    // Save Tabel 3 end position for chart insertion
                                    res.locals.tabel3EndPos = endTbl + '</w:tbl>'.length;
                                } else {
                                    // If header not found, append before end of table
                                    let rowsXml = '';
                                    if (filteredNonClosed.length === 0) {
                                        rowsXml += `<w:tr>${cell('No data')}${cell(' ')}${cell(' ', true)}${cell(' ')}${cell(' ')}${cell(' ', true)}${cell(' ', true)}${cell(' ')}</w:tr>`;
                                    } else {
                                        filteredNonClosed.forEach((it, idx) => {
                                            const no = String(idx + 1);
                                            const created = it.created || '';
                                            const summary = it.summary || '';
                                            const category = it.wigosIssueCategory || '';
                                            const status = it.status || '';
                                            const param = extractParams(summary);
                                            const country = extractCountry(summary);
                                            rowsXml += `<w:tr>${cell(no)}${cell(created)}${cell(param, true)}${cell(summary)}${cell(country)}${cell(category, true)}${cell(status, true)}${cell(' ')}</w:tr>`;
                                        });
                                    }
                                    xmlDoc = xmlDoc.slice(0, endTbl) + rowsXml + xmlDoc.slice(endTbl);

                                    const insertedCount3 = Math.max(1, filteredNonClosed.length);
                                    res.setHeader('X-Table3-Inserted', String(insertedCount3));

                                    // Save Tabel 3 end position for chart insertion
                                    res.locals.tabel3EndPos = endTbl + '</w:tbl>'.length;
                                }
                            }
                            zip.updateFile('word/document.xml', Buffer.from(xmlDoc, 'utf8'));
                            if (selectedCols3) {
                                res.setHeader('X-Table3-Cols', String(selectedCols3));
                            }
                            res.setHeader('X-Table3-Part', 'word/document.xml');
                        } else {
                            console.warn('Tabel 3 table not found after heading');
                            res.setHeader('X-Table3-Error', 'Table not found');
                        }
                    }
                }
            }

            // === Generate ALL Charts using Puppeteer ===
            // Save as separate PNG files in charts directory
            try {
                // Filter issues for the selected month/year (same as tables)
                const filteredForChart = issues.filter(it => {
                    const created = (it.created || '');
                    return created.includes(`/${engMon}/`) && created.endsWith(yy);
                });

                // Function to get color for status
                const getColorForStatus = (status) => {
                    switch (status?.toLowerCase()) {
                        case 'open': return '#B3BAC5';
                        case 'in progress': return '#C8E0F4';
                        case 'resolved': return '#00A3BF';
                        case 'closed': return '#00875A';
                        case 'to do': return '#C1C7D0';
                        case 'done': return '#00875A';
                        case 'escalated': return '#0052CC';
                        case "won't fix": return '#FF5630';
                        case 'under investigation': return '#DFE1E6';
                        case 'incident': return '#00B8D9';
                        case 'in review': return '#6554C0';
                        case 'triage': return '#FFAB00';
                        default: return '#8fd7d7';
                    }
                };

                // Function to get color for country
                const getColorForCountry = (country) => {
                    const colorMap = {
                        'Indonesia': '#e74c3c', 'Malaysia': '#f39c12', 'Papua New Guinea': '#2ecc71',
                        'Philippines': '#3498db', 'Brunei': '#95a5a6', 'United States': '#9b59b6',
                        'Singapore': '#f1c40f', 'Timor Leste': '#e67e22'
                    };
                    if (colorMap[country]) return colorMap[country];
                    // Warna deterministik untuk negara yang tidak ada di map,
                    // supaya hasil generate konsisten (sebelumnya random).
                    const palette = ['#1abc9c', '#34495e', '#16a085', '#c0392b', '#8e44ad',
                        '#27ae60', '#d35400', '#2980b9', '#7f8c8d', '#f1c40f'];
                    let hash = 0;
                    const name = String(country || '');
                    for (let i = 0; i < name.length; i++) {
                        hash = (hash * 31 + name.charCodeAt(i)) >>> 0;
                    }
                    return palette[hash % palette.length];
                };

                // Function to get color for category
                const getColorForCategory = (category) => {
                    const cat = category?.toLowerCase().trim() || '';
                    if (cat.includes('upper-air') && cat.includes('availability')) return '#e74c3c';
                    if (cat.includes('surface') && cat.includes('availability')) return '#f39c12';
                    if (cat.includes('upper-air') && cat.includes('quality')) return '#2ecc71';
                    if (cat.includes('surface') && cat.includes('quality')) return '#3498db';
                    return '#bdc3c7';
                };

                // Get countries from database
                const countriesRows = await db.query("SELECT * FROM country ORDER BY name");
                const countriesMap = {};
                countriesRows.forEach(c => {
                    countriesMap[c.country_code.toLowerCase()] = c.name;
                    countriesMap[c.name.toLowerCase()] = c.name;
                });

                // Helper function to extract country from summary
                const extractCountryFromSummary = (summary) => {
                    const sumLower = summary?.toLowerCase() || '';
                    for (const [key, name] of Object.entries(countriesMap)) {
                        if (sumLower.includes(key)) return name;
                    }
                    return null;
                };

                // === Prepare data for all charts ===
                // 1. Status counts
                const statusCounts = {};
                filteredForChart.forEach(issue => {
                    const status = issue.status?.toLowerCase().trim() || 'unknown';
                    statusCounts[status] = (statusCounts[status] || 0) + 1;
                });

                // Urutan status tetap agar label & warna konsisten di setiap
                // generate (sebelumnya mengikuti urutan kemunculan data, jadi
                // warna tampak "berpindah" antar bulan).
                const STATUS_ORDER = [
                    'open', 'to do', 'triage', 'in progress', 'in review',
                    'under investigation', 'escalated', 'incident',
                    'resolved', 'done', 'closed', "won't fix", 'unknown'
                ];
                const orderedStatusKeys = () => {
                    const present = Object.keys(statusCounts);
                    const ordered = STATUS_ORDER.filter(s => present.includes(s));
                    const extra = present.filter(s => !STATUS_ORDER.includes(s)).sort();
                    return [...ordered, ...extra];
                };

                // 2. Country counts
                const countryCounts = {};
                filteredForChart.forEach(issue => {
                    const country = extractCountryFromSummary(issue.summary);
                    if (country) {
                        countryCounts[country] = (countryCounts[country] || 0) + 1;
                    }
                });

                // 3. Country-Status counts (for stacked chart)
                const countryStatusCounts = {};
                filteredForChart.forEach(issue => {
                    const country = extractCountryFromSummary(issue.summary);
                    const status = issue.status?.toLowerCase().trim() || 'unknown';
                    if (country) {
                        if (!countryStatusCounts[country]) countryStatusCounts[country] = {};
                        countryStatusCounts[country][status] = (countryStatusCounts[country][status] || 0) + 1;
                    }
                });

                // 4. Category by Country counts
                const countryCategoryCounts = {};
                filteredForChart.forEach(issue => {
                    const country = extractCountryFromSummary(issue.summary);
                    const category = issue.wigosIssueCategory?.toLowerCase().trim() || 'unknown';
                    if (country) {
                        if (!countryCategoryCounts[country]) countryCategoryCounts[country] = {};
                        countryCategoryCounts[country][category] = (countryCategoryCounts[country][category] || 0) + 1;
                    }
                });

                // Launch Puppeteer once for all charts
                console.log('Generating all charts with Puppeteer...');
                let browser;
                browser = await launchBrowserSafe();

                const chartDir = path.join(__dirname, '..', 'charts');
                try {
                    await fs.promises.access(chartDir);
                } catch (err) {
                    await fs.promises.mkdir(chartDir, { recursive: true });
                }

                const generatedCharts = [];
                const captureChartPng = async (chartHtml, viewport, screenshotOptions = { type: 'png' }) => {
                    let page;
                    try {
                        const htmlWithChartJs = chartHtml.replace('</head>', `<script>${CHARTJS_CONTENT}</script></head>`);
                        page = await browser.newPage();
                        page.setDefaultTimeout(30000);
                        page.setDefaultNavigationTimeout(30000);
                        await page.setViewport(viewport);
                        await page.setContent(htmlWithChartJs, { waitUntil: 'domcontentloaded', timeout: 30000 });
                        await page.waitForFunction('window.chartReady === true', { timeout: 10000 });
                        await new Promise(resolve => setTimeout(resolve, 300));
                        return await page.screenshot(screenshotOptions);
                    } finally {
                        if (page) {
                            try { await page.close({ runBeforeUnload: false }); } catch (e) {}
                        }
                    }
                };

                // Build the chart page. All nine report charts share the same
                // shell: identical <head>, <h2>, canvas and the chartReady
                // polling loop, differing only in title, size and the Chart.js
                // config. Centralising it keeps the nine blocks readable.
                const buildChartHtml = ({ title, width = 800, height = 450, chartConfig }) => `
<!DOCTYPE html>
<html><head><meta charset="UTF-8">

<style>body{margin:0;padding:20px;background:white;font-family:'Segoe UI',sans-serif}#chartContainer{width:${width}px;height:${height}px;margin:0 auto}h2{text-align:center;color:#333;margin-bottom:20px;font-size:24px}</style>
</head><body>
<h2>${title}</h2>
<div id="chartContainer"><canvas id="myChart"></canvas></div>
<script>
window.chartReady = false;
function waitForChart() {
    if (typeof Chart !== 'undefined') {
        const ctx = document.getElementById('myChart').getContext('2d');
        new Chart(ctx, ${chartConfig});
        window.chartReady = true;
    } else {
        setTimeout(waitForChart, 100);
    }
}
waitForChart();
</script></body></html>`;

                // === Chart 1a: Issue Count by Status (Vertical) ===
                {
                    const keys = orderedStatusKeys();
                    const labels = keys.map(s => s.charAt(0).toUpperCase() + s.slice(1));
                    const values = keys.map(k => statusCounts[k]);
                    const backgroundColors = labels.map(label => getColorForStatus(label));

                    const chartHtml = buildChartHtml({
                        title: `Issue Count by Status (Vertical) - ${bulanEnglish} ${tahun}`,
                        width: 800, height: 450,
                        chartConfig: `{type:'bar',data:{labels:${JSON.stringify(labels)},datasets:[{label:'Issues',data:${JSON.stringify(values)},backgroundColor:${JSON.stringify(backgroundColors)},borderRadius:5}]},options:{responsive:true,maintainAspectRatio:true,plugins:{legend:{display:false}},scales:{y:{beginAtZero:true,ticks:{stepSize:1}},x:{grid:{display:false}}}}}`,
                    });

                    const buffer = await captureChartPng(chartHtml, { width: 840, height: 550 });
                    const fileName = `Laporan_Chart_Status_Vertical_${bulan}_${tahun}.png`;
                    await fs.promises.writeFile(path.join(chartDir, fileName), buffer);
                    generatedCharts.push(fileName);
                    console.log(`Chart 1a saved: ${fileName}`);
                    
                    // Replace placeholder 1 with chart 1a
                    try {
                        const existing = zip.getEntry('word/media/chart1.png');
                        if (existing) zip.deleteFile('word/media/chart1.png');
                        zip.addFile('word/media/chart1.png', buffer);
                    } catch (e) {
                        console.error('Chart 1a replace error:', e.message);
                    }
                }

                // === Chart 1b: Issue Count by Status (Horizontal) ===
                {
                    const keys = orderedStatusKeys();
                    const labels = keys.map(s => s.charAt(0).toUpperCase() + s.slice(1));
                    const values = keys.map(k => statusCounts[k]);
                    const backgroundColors = labels.map(label => getColorForStatus(label));

                    const chartHtml = buildChartHtml({
                        title: `Issue Count by Status (Horizontal) - ${bulanEnglish} ${tahun}`,
                        width: 800, height: 450,
                        chartConfig: `{type:'bar',data:{labels:${JSON.stringify(labels)},datasets:[{label:'Issues',data:${JSON.stringify(values)},backgroundColor:${JSON.stringify(backgroundColors)},borderRadius:5}]},options:{indexAxis:'y',responsive:true,maintainAspectRatio:true,plugins:{legend:{display:false}},scales:{x:{beginAtZero:true,ticks:{stepSize:1}},y:{grid:{display:false}}}}}`,
                    });

                    const buffer = await captureChartPng(chartHtml, { width: 840, height: 550 });
                    const fileName = `Laporan_Chart_Status_Horizontal_${bulan}_${tahun}.png`;
                    await fs.promises.writeFile(path.join(chartDir, fileName), buffer);
                    generatedCharts.push(fileName);
                    console.log(`Chart 1b saved: ${fileName}`);
                    try { if (zip.getEntry('word/media/chart2.png')) zip.deleteFile('word/media/chart2.png'); zip.addFile('word/media/chart2.png', buffer); } catch(e) {}
                }

                // === Chart 1c: Issue Count by Status (Pie) ===
                {
                    const keys = orderedStatusKeys();
                    const labels = keys.map(s => s.charAt(0).toUpperCase() + s.slice(1));
                    const values = keys.map(k => statusCounts[k]);
                    const backgroundColors = labels.map(label => getColorForStatus(label));

                    const chartHtml = buildChartHtml({
                        title: `Issue Count by Status (Pie) - ${bulanEnglish} ${tahun}`,
                        width: 600, height: 500,
                        chartConfig: `{type:'pie',data:{labels:${JSON.stringify(labels)},datasets:[{data:${JSON.stringify(values)},backgroundColor:${JSON.stringify(backgroundColors)}}]},options:{responsive:true,maintainAspectRatio:true,plugins:{legend:{position:'right'}}}}`,
                    });

                    const buffer = await captureChartPng(chartHtml, { width: 840, height: 550 }, { type: 'png', fullPage: true });
                    const fileName = `Laporan_Chart_Status_Pie_${bulan}_${tahun}.png`;
                    await fs.promises.writeFile(path.join(chartDir, fileName), buffer);
                    generatedCharts.push(fileName);
                    console.log(`Chart 1c saved: ${fileName}`);
                    try { if (zip.getEntry('word/media/chart3.png')) zip.deleteFile('word/media/chart3.png'); zip.addFile('word/media/chart3.png', buffer); } catch(e) {}
                }

                // === Chart 1d: Issue Count by Status ALL (Vertical) - No month/year filter ===
                try {
                    // Count ALL issues by status (not filtered by month/year)
                    const allStatusCounts = {};
                    issues.forEach(issue => {
                        const status = issue.status?.toLowerCase().trim() || 'unknown';
                        allStatusCounts[status] = (allStatusCounts[status] || 0) + 1;
                    });
                    const labels = Object.keys(allStatusCounts).map(s => s.charAt(0).toUpperCase() + s.slice(1));
                    const values = Object.values(allStatusCounts);
                    const backgroundColors = labels.map(label => getColorForStatus(label));

                    const chartHtml = buildChartHtml({
                        title: `Issue Count by Status - All Data (Vertical)`,
                        width: 800, height: 450,
                        chartConfig: `{type:'bar',data:{labels:${JSON.stringify(labels)},datasets:[{label:'Issues',data:${JSON.stringify(values)},backgroundColor:${JSON.stringify(backgroundColors)},borderRadius:5}]},options:{responsive:true,maintainAspectRatio:true,plugins:{legend:{display:false}},scales:{y:{beginAtZero:true,ticks:{stepSize:1}},x:{grid:{display:false}}}}}`,
                    });

                    const buffer = await captureChartPng(chartHtml, { width: 840, height: 550 });
                    const fileName = `Laporan_Chart_StatusAll_Vertical_${bulan}_${tahun}.png`;
                    await fs.promises.writeFile(path.join(chartDir, fileName), buffer);
                    generatedCharts.push(fileName);
                    console.log(`Chart 1d saved: ${fileName}`);
                    try { if (zip.getEntry('word/media/chart4.png')) zip.deleteFile('word/media/chart4.png'); zip.addFile('word/media/chart4.png', buffer); } catch(e) {}
                } catch (err1d) {
                    console.error('Error generating Chart 1d (StatusAll Vertical):', err1d.message);
                }

                // === Chart 1e: Issue Count by Status ALL (Horizontal) - No month/year filter ===
                try {
                    const allStatusCounts = {};
                    issues.forEach(issue => {
                        const status = issue.status?.toLowerCase().trim() || 'unknown';
                        allStatusCounts[status] = (allStatusCounts[status] || 0) + 1;
                    });
                    const labels = Object.keys(allStatusCounts).map(s => s.charAt(0).toUpperCase() + s.slice(1));
                    const values = Object.values(allStatusCounts);
                    const backgroundColors = labels.map(label => getColorForStatus(label));

                    const chartHtml = buildChartHtml({
                        title: `Issue Count by Status - All Data (Horizontal)`,
                        width: 800, height: 450,
                        chartConfig: `{type:'bar',data:{labels:${JSON.stringify(labels)},datasets:[{label:'Issues',data:${JSON.stringify(values)},backgroundColor:${JSON.stringify(backgroundColors)},borderRadius:5}]},options:{indexAxis:'y',responsive:true,maintainAspectRatio:true,plugins:{legend:{display:false}},scales:{x:{beginAtZero:true,ticks:{stepSize:1}},y:{grid:{display:false}}}}}`,
                    });

                    const buffer = await captureChartPng(chartHtml, { width: 840, height: 550 });
                    const fileName = `Laporan_Chart_StatusAll_Horizontal_${bulan}_${tahun}.png`;
                    await fs.promises.writeFile(path.join(chartDir, fileName), buffer);
                    generatedCharts.push(fileName);
                    console.log(`Chart 1e saved: ${fileName}`);
                    try { if (zip.getEntry('word/media/chart5.png')) zip.deleteFile('word/media/chart5.png'); zip.addFile('word/media/chart5.png', buffer); } catch(e) {}
                } catch (err1e) {
                    console.error('Error generating Chart 1e (StatusAll Horizontal):', err1e.message);
                }

                // === Chart 1f: Issue Count by Status ALL (Pie) - No month/year filter ===
                try {
                    const allStatusCounts = {};
                    issues.forEach(issue => {
                        const status = issue.status?.toLowerCase().trim() || 'unknown';
                        allStatusCounts[status] = (allStatusCounts[status] || 0) + 1;
                    });
                    const labels = Object.keys(allStatusCounts).map(s => s.charAt(0).toUpperCase() + s.slice(1));
                    const values = Object.values(allStatusCounts);
                    const backgroundColors = labels.map(label => getColorForStatus(label));

                    const chartHtml = buildChartHtml({
                        title: `Issue Count by Status - All Data (Pie)`,
                        width: 600, height: 500,
                        chartConfig: `{type:'pie',data:{labels:${JSON.stringify(labels)},datasets:[{data:${JSON.stringify(values)},backgroundColor:${JSON.stringify(backgroundColors)}}]},options:{responsive:true,maintainAspectRatio:true,plugins:{legend:{position:'right'}}}}`,
                    });

                    const buffer = await captureChartPng(chartHtml, { width: 840, height: 550 }, { type: 'png', fullPage: true });
                    const fileName = `Laporan_Chart_StatusAll_Pie_${bulan}_${tahun}.png`;
                    await fs.promises.writeFile(path.join(chartDir, fileName), buffer);
                    generatedCharts.push(fileName);
                    console.log(`Chart 1f saved: ${fileName}`);
                    try { if (zip.getEntry('word/media/chart6.png')) zip.deleteFile('word/media/chart6.png'); zip.addFile('word/media/chart6.png', buffer); } catch(e) {}
                } catch (err1f) {
                    console.error('Error generating Chart 1f (StatusAll Pie):', err1f.message);
                }

                // === Chart 2: Total Issues by Country ===
                {
                    const labels = Object.keys(countryCounts);
                    const values = Object.values(countryCounts);
                    const backgroundColors = labels.map(label => getColorForCountry(label));

                    const chartHtml = buildChartHtml({
                        title: `Total Issues by Country - ${bulanEnglish} ${tahun}`,
                        width: 800, height: 450,
                        chartConfig: `{type:'bar',data:{labels:${JSON.stringify(labels)},datasets:[{label:'Issues',data:${JSON.stringify(values)},backgroundColor:${JSON.stringify(backgroundColors)},borderRadius:5}]},options:{responsive:true,maintainAspectRatio:true,plugins:{legend:{display:false}},scales:{y:{beginAtZero:true,ticks:{stepSize:1}},x:{grid:{display:false}}}}}`,
                    });

                    const buffer = await captureChartPng(chartHtml, { width: 840, height: 550 });
                    const fileName = `Laporan_Chart_Country_${bulan}_${tahun}.png`;
                    await fs.promises.writeFile(path.join(chartDir, fileName), buffer);
                    generatedCharts.push(fileName);
                    console.log(`Chart 2 saved: ${fileName}`);
                    try { if (zip.getEntry('word/media/chart7.png')) zip.deleteFile('word/media/chart7.png'); zip.addFile('word/media/chart7.png', buffer); } catch(e) {}
                }

                // === Chart 3: Issues by Country and Status (Stacked) ===
                {
                    const countries = Object.keys(countryStatusCounts);
                    const allStatuses = [...new Set(Object.values(countryStatusCounts).flatMap(s => Object.keys(s)))].sort();
                    const datasets = allStatuses.map(status => ({
                        label: status.charAt(0).toUpperCase() + status.slice(1),
                        data: countries.map(c => countryStatusCounts[c][status] || 0),
                        backgroundColor: getColorForStatus(status)
                    }));

                    const chartHtml = buildChartHtml({
                        title: `Issues by Country and Status (Stacked) - ${bulanEnglish} ${tahun}`,
                        width: 900, height: 500,
                        chartConfig: `{type:'bar',data:{labels:${JSON.stringify(countries)},datasets:${JSON.stringify(datasets)}},options:{responsive:true,maintainAspectRatio:true,plugins:{legend:{position:'top'}},scales:{x:{stacked:true},y:{stacked:true,beginAtZero:true,ticks:{stepSize:1}}}}}`,
                    });

                    const buffer = await captureChartPng(chartHtml, { width: 940, height: 600 });
                    const fileName = `Laporan_Chart_CountryStatus_${bulan}_${tahun}.png`;
                    await fs.promises.writeFile(path.join(chartDir, fileName), buffer);
                    generatedCharts.push(fileName);
                    console.log(`Chart 3 saved: ${fileName}`);
                    try { if (zip.getEntry('word/media/chart8.png')) zip.deleteFile('word/media/chart8.png'); zip.addFile('word/media/chart8.png', buffer); } catch(e) {}
                }

                // === Chart 4: Issues by Country and Category ===
                {
                    const countries = Object.keys(countryCategoryCounts).sort();
                    const allCategories = [...new Set(Object.values(countryCategoryCounts).flatMap(c => Object.keys(c)))].sort();
                    const datasets = allCategories.map(cat => ({
                        label: cat.charAt(0).toUpperCase() + cat.slice(1),
                        data: countries.map(c => countryCategoryCounts[c][cat] || 0),
                        backgroundColor: getColorForCategory(cat)
                    }));

                    const chartHtml = buildChartHtml({
                        title: `Issues by WIGOS Issue Category - ${bulanEnglish} ${tahun}`,
                        width: 900, height: 500,
                        chartConfig: `{type:'bar',data:{labels:${JSON.stringify(countries)},datasets:${JSON.stringify(datasets)}},options:{responsive:true,maintainAspectRatio:true,plugins:{legend:{position:'top'}},scales:{y:{beginAtZero:true,ticks:{stepSize:1}},x:{grid:{display:false}}}}}`,
                    });

                    const buffer = await captureChartPng(chartHtml, { width: 940, height: 600 });
                    const fileName = `Laporan_Chart_Category_${bulan}_${tahun}.png`;
                    await fs.promises.writeFile(path.join(chartDir, fileName), buffer);
                    generatedCharts.push(fileName);
                    console.log(`Chart 4 saved: ${fileName}`);
                    try { if (zip.getEntry('word/media/chart9.png')) zip.deleteFile('word/media/chart9.png'); zip.addFile('word/media/chart9.png', buffer); } catch(e) {}
                }

                console.log('All charts generated successfully:', generatedCharts);
                res.setHeader('X-Chart-Files', generatedCharts.join(','));
                res.setHeader('X-Chart-Status', 'saved-separately');
                res.setHeader('X-Chart-Count', String(generatedCharts.length));
            } catch (chartError) {
                console.error('Error generating chart:', chartError);
                // Sanitize error message for HTTP header (remove newlines and special chars)
                const sanitizedError = String(chartError.message || 'Unknown error').replace(/[\r\n\t]/g, ' ').substring(0, 200);
                res.setHeader('X-Chart-Error', sanitizedError);
                // Continue without chart if error occurs
            } finally {
                if (browser) {
                    try {
                        const pages = await browser.pages();
                        await Promise.allSettled(
                            pages.map(page => page.close({ runBeforeUnload: false }))
                        );
                    } catch (e) {}
                    try { await Promise.race([browser.close(), new Promise(r => setTimeout(r, 3000))]); } catch(e) {}
                    try { browser.process()?.kill('SIGKILL'); } catch(e) {}
                }
            }
        } catch (e) {
            console.warn('Skip Tabel 1 population:', e.message);
        }

        // Fallback: load chart images from disk if not already in zip
        const chartTypes = ['Status_Vertical','Status_Horizontal','Status_Pie','StatusAll_Vertical','StatusAll_Horizontal','StatusAll_Pie','Country','CountryStatus','Category'];
        for (let i = 0; i < chartTypes.length; i++) {
            const zipPath = `word/media/chart${i+1}.png`;
            if (!zip.getEntry(zipPath)) {
                try { zip.addFile(zipPath, fs.readFileSync(path.join(__dirname,'..','charts',`Laporan_Chart_${chartTypes[i]}_${bulan}_${tahun}.png`))); } catch(e){}
            }
        }

        // Fix chart image relationships: convert external refs to internal
        // embedded refs, and DROP relationships whose media file is not present
        // in the archive. Otherwise Word shows "the linked image cannot be
        // displayed" for every missing chart.
        const relsEntry = zip.getEntry('word/_rels/document.xml.rels');
        if (relsEntry) {
            let relsContent = relsEntry.getData().toString('utf8');
            // Convert ooxWord://word/media/chartN.png (External) -> media/chartN.png
            relsContent = relsContent.replace(
                /Target="ooxWord:\/\/word\/media\/(chart\d+\.png)"\s*TargetMode="External"/g,
                'Target="media/$1"'
            );
            // Remove image relationships that reference a media file absent from zip.
            relsContent = relsContent.replace(
                /<Relationship\b[^>]*Type="[^"]*\/image"[^>]*\/>/g,
                (rel) => {
                    const targetMatch = rel.match(/Target="([^"]+)"/);
                    if (!targetMatch) return rel;
                    const target = targetMatch[1];
                    if (/^https?:/i.test(target)) return rel; // keep genuine external links
                    const mediaPath = target.startsWith('media/') ? `word/${target}` : target;
                    return zip.getEntry(mediaPath) ? rel : '';
                }
            );
            zip.updateFile('word/_rels/document.xml.rels', Buffer.from(relsContent, 'utf8'));
        }

        // Remove VML image references (r:id / r:embed) that point to relationships
        // we just dropped, so Word does not complain about a broken link.
        const docEntryFinal = zip.getEntry('word/document.xml');
        if (docEntryFinal) {
            let docContent = docEntryFinal.getData().toString('utf8');
            // Keep legacy href->id fix for VML
            docContent = docContent.replace(/r:id="rId5"\s+r:href="(rId\d+)"/g, 'r:id="$1"');

            // Determine which rIds still exist in rels.
            const relsNow = zip.getEntry('word/_rels/document.xml.rels').getData().toString('utf8');
            const validIds = new Set(
                [...relsNow.matchAll(/Id="([^"]+)"/g)].map((m) => m[1])
            );
            // Neutralise any imagedata/blip whose rId was removed.
            docContent = docContent.replace(/<v:imagedata\b[^>]*\/>/g, (tag) => {
                const idm = tag.match(/r:id="([^"]+)"/);
                if (idm && !validIds.has(idm[1])) {
                    return ''; // drop broken image reference entirely
                }
                return tag;
            });

            zip.updateFile('word/document.xml', Buffer.from(docContent, 'utf8'));
        }

        // Generate new docx buffer
        const outBuffer = zip.toBuffer();

        const safeFileName = `Laporan_Bulanan_${bulan}.docx`;
        res.setHeader('Content-Type', 'application/vnd.openxmlformats-officedocument.wordprocessingml.document');
        res.setHeader('Content-Disposition', `attachment; filename="${safeFileName}"`);
        res.send(outBuffer);
    } catch (err) {
        console.error('Error generating DOCX monthly report:', err);
        res.status(500).json({ error: 'Gagal membuat laporan bulanan' });
    } finally {
        monthlyReportGenerationInProgress = false;
    }
});

// === UPDATE FUNGSI PENGHITUNGAN NEGARA DI ENDPOINT STATS ===
// Endpoint untuk statistik yang diperlukan oleh stats.html
app.get('/api/stats/countries', authenticateMonitoring, async (req, res) => {
    try {
        const rows = filterCountryRowsForMonitoringUser(await getCountryRows(), req.monitoringUser);
        const issues = filterIssuesForMonitoringUser(
            await readIssuesData(),
            req.monitoringUser,
            buildCountryMatchers(await getCountryRows())
        );

        const countries = {};
        rows.forEach(row => {
            // Gunakan country_code untuk pencarian, tapi tampilkan name
            countries[row.country_code.toLowerCase()] = row.name;
            countries[row.name.toLowerCase()] = row.name;
        });

        // Hitung issues per negara
        const countryCounts = {};
        issues.forEach(issue => {
            const summary = issue.summary?.toLowerCase() || '';
            let found = false;
            for (const [key, name] of Object.entries(countries)) {
                if (summary.includes(key)) {
                    countryCounts[name] = (countryCounts[name] || 0) + 1;
                    found = true;
                    // Jika satu issue bisa terkait lebih dari satu negara, hapus 'break;'
                    // break;
                }
            }
            // Opsional: Hitung issue tanpa negara yang dikenali
            // if (!found) {
            //     countryCounts['Other/Unknown'] = (countryCounts['Other/Unknown'] || 0) + 1;
            // }
        });

        res.json(countryCounts);
    } catch (err) {
        console.error("Error reading issues.json:", err);
        res.status(500).json({ error: "Gagal baca file issues" });
    }
});

// Endpoint untuk statistik country & status yang diperlukan oleh stats.html
app.get('/api/stats/countries-status', authenticateMonitoring, async (req, res) => {
    try {
        const rows = filterCountryRowsForMonitoringUser(await getCountryRows(), req.monitoringUser);
        const issues = filterIssuesForMonitoringUser(
            await readIssuesData(),
            req.monitoringUser,
            buildCountryMatchers(await getCountryRows())
        );

        const countries = {};
        rows.forEach(row => {
            // Gunakan country_code untuk pencarian, tapi tampilkan name
            countries[row.country_code.toLowerCase()] = row.name;
            countries[row.name.toLowerCase()] = row.name;
        });

        // Hitung issues per negara dan status
        const countryStatusCounts = {};
        issues.forEach(issue => {
            const summary = issue.summary?.toLowerCase() || '';
            let foundCountryKey = null;

            for (const [key, name] of Object.entries(countries)) {
                if (summary.includes(key)) {
                    foundCountryKey = key;
                    break; // Hentikan pencarian setelah menemukan satu
                }
            }

            if (foundCountryKey) {
                const countryName = countries[foundCountryKey];
                const status = issue.status?.toLowerCase().trim() || 'unknown';

                if (!countryStatusCounts[countryName]) {
                    countryStatusCounts[countryName] = {};
                }

                countryStatusCounts[countryName][status] = (countryStatusCounts[countryName][status] || 0) + 1;
            }
        });

        res.json(countryStatusCounts);
    } catch (err) {
        console.error("Error reading issues.json:", err);
        res.status(500).json({ error: "Gagal baca file issues" });
    }
});

// Inisialisasi database dan jalankan server
async function startServer() {
    try {
        // Test koneksi database
        const dbConnected = await db.testConnection();
        if (!dbConnected) {
            console.error('❌ Gagal koneksi ke database MySQL');
            process.exit(1);
        }

        // Inisialisasi database (buat tabel jika belum ada)
        const dbInitialized = await db.initializeDatabase();
        if (!dbInitialized) {
            console.error('❌ Gagal inisialisasi database');
            process.exit(1);
        }

        await initializeMonitoringUsers();

        // Persisted sessions: create the table, then reload unexpired rows so
        // a restart no longer logs everyone out.
        await ensureSessionTable();
        await sessions.load(SESSION_MAX_AGE_MS);
        await monitoringSessions.load(SESSION_MAX_AGE_MS);

        // Jalankan pengambilan data setiap 30 menit
        const fetchIssues = require('./jira-client');
        setInterval(async () => {
            try {
                console.log("🔄 Memperbarui data issue...");
                await fetchIssues();
            } catch (error) {
                console.error('❌ Error running scheduled scrape:', error);
            }
        }, 1000 * 60 * 30); // 30 menit

        // Bind: localhost selalu; gateway bridge Docker di-scan berkala
        // (Caddy menjangkau portal via host.docker.internal). LAN **tidak**
        // bisa menjangkau portal langsung — hanya lewat Caddy (same-origin).
        // Set HOST_BIND=all untuk mengembalikan perilaku 0.0.0.0.
        const HOST_BIND = process.env.HOST_BIND || 'docker';
        const boundHosts = new Set();
        const listenOn = (host) => new Promise((resolve) => {
            if (boundHosts.has(host)) return resolve(true);
            const srv = app.listen(PORT, host, () => {
                boundHosts.add(host);
                console.log(`🌐 Portal listening on ${host}:${PORT}`);
                resolve(true);
            });
            srv.on('error', (err) => {
                console.error(`⚠️ Bind gagal ${host}:${PORT} — ${err.message}`);
                resolve(false);
            });
        });

        await listenOn('127.0.0.1');

        if (HOST_BIND === 'all') {
            await listenOn('0.0.0.0');
        } else {
            // Scan berkala: saat boot, PM2 bisa start sebelum Docker, sehingga
            // interface bridge (docker0 / br-xxx) belum ada. Begitu muncul,
            // bind otomatis tanpa perlu restart manual. Catatan: docker0
            // (172.17.0.1, target host.docker.internal) sering DOWN sehingga
            // tidak muncul di os.networkInterfaces() — dicoba eksplisit.
            const scanBridgeInterfaces = async () => {
                const os = require('os');
                const candidates = new Set(['172.17.0.1']);
                for (const [name, addrs] of Object.entries(os.networkInterfaces())) {
                    if (!/^(docker|br-)/.test(name)) continue;
                    for (const addr of addrs || []) {
                        if (addr.family === 'IPv4') candidates.add(addr.address);
                    }
                }
                for (const host of candidates) await listenOn(host);
            };
            await scanBridgeInterfaces();
            setInterval(scanBridgeInterfaces, 30_000).unref();
        }

        // Jalankan scrape awal tanpa menahan server startup.
        fetchIssues().catch((error) => {
            console.error('❌ Error running initial scrape:', error);
        });
    } catch (error) {
        console.error('❌ Error starting server:', error);
        process.exit(1);
    }
}

// Jalankan server
startServer();
