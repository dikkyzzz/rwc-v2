// server/lib/auth.js
// Session store, password hashing, cookie helpers and auth middleware.
const crypto = require('crypto');
const { PersistentSessionStore } = require('./session-store');

// Sessions survive restarts: in-memory cache + MySQL mirror.
const sessions = new PersistentSessionStore('admin');
const monitoringSessions = new PersistentSessionStore('monitoring');

const SESSION_MAX_AGE_MS = 24 * 60 * 60 * 1000;
const MONITORING_SESSION_COOKIE = 'monitoring_session';
const ADMIN_SESSION_COOKIE = 'admin_session';

// Generate session token
function generateToken() {
    return crypto.randomBytes(32).toString('hex');
}

function createPasswordHash(password) {
    const salt = crypto.randomBytes(16).toString('hex');
    const hash = crypto.scryptSync(password, salt, 64).toString('hex');
    return `${salt}:${hash}`;
}

function verifyPassword(password, storedHash) {
    if (!storedHash || !storedHash.includes(':')) {
        return false;
    }

    const [salt, hash] = storedHash.split(':');
    if (!salt || !hash) {
        return false;
    }

    const computedHash = crypto.scryptSync(password, salt, 64).toString('hex');
    const storedBuffer = Buffer.from(hash, 'hex');
    const computedBuffer = Buffer.from(computedHash, 'hex');

    if (storedBuffer.length !== computedBuffer.length) {
        return false;
    }

    return crypto.timingSafeEqual(storedBuffer, computedBuffer);
}

function parseCookies(req) {
    const cookieHeader = req.headers.cookie || '';
    return cookieHeader.split(';').reduce((cookies, part) => {
        const trimmed = part.trim();
        if (!trimmed) return cookies;

        const separatorIndex = trimmed.indexOf('=');
        if (separatorIndex === -1) return cookies;

        const key = trimmed.slice(0, separatorIndex).trim();
        const value = trimmed.slice(separatorIndex + 1).trim();
        cookies[key] = decodeURIComponent(value);
        return cookies;
    }, {});
}

function setMonitoringSessionCookie(req, res, token, isSecureRequest) {
    const cookieParts = [
        `${MONITORING_SESSION_COOKIE}=${encodeURIComponent(token)}`,
        'Path=/',
        `Max-Age=${Math.floor(SESSION_MAX_AGE_MS / 1000)}`,
        'HttpOnly',
        'SameSite=Lax'
    ];

    if (isSecureRequest(req)) {
        cookieParts.push('Secure');
    }

    res.setHeader('Set-Cookie', cookieParts.join('; '));
}

function clearMonitoringSessionCookie(req, res, isSecureRequest) {
    const cookieParts = [
        `${MONITORING_SESSION_COOKIE}=`,
        'Path=/',
        'Max-Age=0',
        'Expires=Thu, 01 Jan 1970 00:00:00 GMT',
        'HttpOnly',
        'SameSite=Lax'
    ];

    if (isSecureRequest(req)) {
        cookieParts.push('Secure');
    }

    res.setHeader('Set-Cookie', cookieParts.join('; '));
}


function setAdminSessionCookie(req, res, token, isSecureRequest) {
    const cookieParts = [
        `${ADMIN_SESSION_COOKIE}=${encodeURIComponent(token)}`,
        'Path=/',
        `Max-Age=${Math.floor(SESSION_MAX_AGE_MS / 1000)}`,
        'HttpOnly',
        'SameSite=Lax'
    ];
    if (isSecureRequest(req)) {
        cookieParts.push('Secure');
    }
    res.setHeader('Set-Cookie', cookieParts.join('; '));
}

function clearAdminSessionCookie(req, res, isSecureRequest) {
    const cookieParts = [
        `${ADMIN_SESSION_COOKIE}=`,
        'Path=/',
        'Max-Age=0',
        'Expires=Thu, 01 Jan 1970 00:00:00 GMT',
        'HttpOnly',
        'SameSite=Lax'
    ];
    if (isSecureRequest(req)) {
        cookieParts.push('Secure');
    }
    res.setHeader('Set-Cookie', cookieParts.join('; '));
}

function hasGlobalMonitoringAccess(user) {
    return !!user && (user.role === 'admin' || user.role === 'super_admin');
}

function getMonitoringSessionFromRequest(req) {
    const cookies = parseCookies(req);
    const token = cookies[MONITORING_SESSION_COOKIE];

    if (!token || !monitoringSessions.has(token)) {
        return null;
    }

    const session = monitoringSessions.get(token);
    if (!session || Date.now() - session.createdAt > SESSION_MAX_AGE_MS) {
        monitoringSessions.delete(token);
        return null;
    }

    return { token, session };
}

function authenticateMonitoring(req, res, next) {
    const sessionInfo = getMonitoringSessionFromRequest(req);
    if (!sessionInfo) {
        return res.status(401).json({ message: 'Monitoring session is invalid' });
    }

    req.monitoringUser = sessionInfo.session.user;
    req.monitoringSessionToken = sessionInfo.token;
    next();
}

// Pages that require a monitoring session, by clean URL slug. The legacy
// .html names are listed too so the redirects they trigger stay reachable.
const PROTECTED_SLUGS = new Set([
    'issues', 'stats', 'reports', 'about', 'contact',
    'index.html', 'stats.html', 'report.html', 'about.html', 'contact.html',
]);
const PUBLIC_SLUGS = new Set([
    'login', 'admin-login', 'admin',
    'monitoring-login.html', 'admin-login.html', 'admin.html',
]);

function monitoringPageAuth(req, res, next) {
    // Mounted at /monitoring, so req.path is '/issues' (no prefix).
    // Strip the leading slash so it can match the slug sets below.
    const rawPath = req.path || '/';
    const pathName = rawPath === '/' ? '/' : rawPath.replace(/^\//, '');

    if (PUBLIC_SLUGS.has(pathName)) {
        // Already signed in? Skip the login form.
        if (pathName === 'login' && getMonitoringSessionFromRequest(req)) {
            return res.redirect('/monitoring/issues');
        }
        return next();
    }

    // Anything else under /monitoring is a static asset (js, png, ...) or a
    // protected page. Only gate the pages we know about.
    if (!PROTECTED_SLUGS.has(pathName) && pathName !== '/') {
        return next();
    }

    const sessionInfo = getMonitoringSessionFromRequest(req);
    if (!sessionInfo) {
        return res.redirect('/monitoring/login');
    }

    req.monitoringUser = sessionInfo.session.user;
    next();
}

function authenticateAdmin(req, res, next) {
    const authHeader = req.headers.authorization;
    let token = null;

    if (authHeader && authHeader.startsWith('Bearer ')) {
        token = authHeader.substring(7);
    }

    // Fall back to the httpOnly cookie so the browser never has to expose the
    // token to JavaScript.
    if (!token) {
        const cookies = parseCookies(req);
        token = cookies[ADMIN_SESSION_COOKIE] || null;
    }

    if (!token) {
        return res.status(401).json({ message: 'Token tidak ditemukan' });
    }

    if (!sessions.has(token)) {
        return res.status(401).json({ message: 'Token tidak valid' });
    }

    const session = sessions.get(token);

    // Check if session is expired (24 hours)
    if (Date.now() - session.createdAt > SESSION_MAX_AGE_MS) {
        sessions.delete(token);
        return res.status(401).json({ message: 'Session expired' });
    }

    req.admin = session.user;
    next();
}

function requireSuperAdmin(req, res, next) {
    if (!req.admin || req.admin.role !== 'super_admin') {
        return res.status(403).json({ message: 'Akses hanya untuk super admin' });
    }

    next();
}

// Resolve the current admin session (Bearer token or httpOnly cookie) without
// sending a response. Returns { token, session } or null. Used where a route
// wants to know "is anyone signed in?" but must not hard-fail.
function getAdminSessionFromRequest(req) {
    const authHeader = req.headers.authorization;
    let token = null;

    if (authHeader && authHeader.startsWith('Bearer ')) {
        token = authHeader.substring(7);
    }
    if (!token) {
        const cookies = parseCookies(req);
        token = cookies[ADMIN_SESSION_COOKIE] || null;
    }
    if (!token || !sessions.has(token)) {
        return null;
    }

    const session = sessions.get(token);
    if (!session || Date.now() - session.createdAt > SESSION_MAX_AGE_MS) {
        sessions.delete(token);
        return null;
    }
    return { token, session };
}

module.exports = {
    sessions,
    PROTECTED_SLUGS,
    PUBLIC_SLUGS,
    ADMIN_SESSION_COOKIE,
    setAdminSessionCookie,
    clearAdminSessionCookie,
    monitoringSessions,
    SESSION_MAX_AGE_MS,
    MONITORING_SESSION_COOKIE,
    generateToken,
    createPasswordHash,
    verifyPassword,
    parseCookies,
    setMonitoringSessionCookie,
    clearMonitoringSessionCookie,
    hasGlobalMonitoringAccess,
    getMonitoringSessionFromRequest,
    authenticateMonitoring,
    monitoringPageAuth,
    authenticateAdmin,
    requireSuperAdmin,
    getAdminSessionFromRequest
};
