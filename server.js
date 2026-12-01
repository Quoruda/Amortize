import express from 'express';
import { DatabaseSync } from 'node:sqlite';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import * as oidc from 'openid-client';

// ---------- Configuration ----------
const bool = (v, d) => (v === undefined || v === '' ? d : /^(1|true|yes|on)$/i.test(v));
const cfg = {
  port: Number(process.env.PORT || 3000),
  dataDir: process.env.DATA_DIR || './data',
  baseUrl: (process.env.BASE_URL || 'http://localhost:3000').replace(/\/$/, ''),
  localAuth: bool(process.env.AUTH_LOCAL_ENABLED, true),
  allowRegistration: bool(process.env.AUTH_LOCAL_REGISTRATION, true),
  oidcIssuer: process.env.OIDC_ISSUER || '',
  oidcClientId: process.env.OIDC_CLIENT_ID || '',
  oidcClientSecret: process.env.OIDC_CLIENT_SECRET || '',
  oidcScope: process.env.OIDC_SCOPE || 'openid profile email',
  oidcName: process.env.OIDC_BUTTON_LABEL || 'Sign in with SSO',
  oidcAutoRedirect: bool(process.env.OIDC_AUTO_REDIRECT, false),
  currency: process.env.CURRENCY || 'EUR',
  sessionDays: Number(process.env.SESSION_DAYS || 30),
};
cfg.oidcEnabled = Boolean(cfg.oidcIssuer && cfg.oidcClientId);
const secureCookie = cfg.baseUrl.startsWith('https://');

if (!cfg.localAuth && !cfg.oidcEnabled) {
  console.error('Error: no sign-in method enabled (AUTH_LOCAL_ENABLED=false and OIDC not configured).');
  process.exit(1);
}

// ---------- Database ----------
fs.mkdirSync(cfg.dataDir, { recursive: true });
// Migrate the database file from the app's former name
const dbFile = path.join(cfg.dataDir, 'amortize.db');
const legacyDb = path.join(cfg.dataDir, 'isworthit.db');
if (!fs.existsSync(dbFile) && fs.existsSync(legacyDb)) {
  for (const ext of ['', '-wal', '-shm']) if (fs.existsSync(legacyDb + ext)) fs.renameSync(legacyDb + ext, dbFile + ext);
}
let db;
try {
  db = new DatabaseSync(dbFile);
} catch (e) {
  console.error(`Cannot open the database at ${path.resolve(dbFile)}: ${e.message}`);
  console.error('Check that this folder exists and is writable by the user running the app (and its SELinux label, if applicable).');
  process.exit(1);
}
db.exec(`
  PRAGMA journal_mode = WAL;
  PRAGMA foreign_keys = ON;
  CREATE TABLE IF NOT EXISTS users (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    username TEXT UNIQUE,
    password_hash TEXT,
    oidc_sub TEXT UNIQUE,
    display_name TEXT,
    currency TEXT,
    created_at TEXT NOT NULL DEFAULT (datetime('now'))
  );
  CREATE TABLE IF NOT EXISTS sessions (
    token TEXT PRIMARY KEY,
    user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    expires_at INTEGER NOT NULL
  );
  CREATE TABLE IF NOT EXISTS purchases (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    name TEXT NOT NULL,
    price_cents INTEGER NOT NULL,
    purchased_on TEXT NOT NULL,
    category TEXT,
    note TEXT,
    created_at TEXT NOT NULL DEFAULT (datetime('now'))
  );
`);

// Schema migrations
if (!db.prepare("SELECT 1 FROM pragma_table_info('users') WHERE name = 'currency'").get()) db.exec('ALTER TABLE users ADD COLUMN currency TEXT');
const CURRENCIES = new Set(Intl.supportedValuesOf('currency'));

// ---------- Helpers ----------
const hashPassword = (pw) => {
  const salt = crypto.randomBytes(16);
  const hash = crypto.scryptSync(pw, salt, 64);
  return `scrypt$${salt.toString('hex')}$${hash.toString('hex')}`;
};
const verifyPassword = (pw, stored) => {
  const [, saltHex, hashHex] = (stored || '').split('$');
  if (!saltHex || !hashHex) return false;
  const hash = crypto.scryptSync(pw, Buffer.from(saltHex, 'hex'), 64);
  return crypto.timingSafeEqual(hash, Buffer.from(hashHex, 'hex'));
};
const parseCookies = (h = '') =>
  Object.fromEntries(h.split(';').map((c) => c.trim().split('=')).filter((p) => p[0]).map(([k, ...v]) => [k, decodeURIComponent(v.join('='))]));
const setCookie = (res, name, value, maxAgeSec) => {
  res.append('Set-Cookie', `${name}=${encodeURIComponent(value)}; Path=/; HttpOnly; SameSite=Lax; Max-Age=${maxAgeSec}${secureCookie ? '; Secure' : ''}`);
};

const createSession = (res, userId) => {
  const token = crypto.randomBytes(32).toString('hex');
  const maxAge = cfg.sessionDays * 86400;
  db.prepare('INSERT INTO sessions (token, user_id, expires_at) VALUES (?, ?, ?)').run(token, userId, Date.now() + maxAge * 1000);
  setCookie(res, 'sid', token, maxAge);
};
setInterval(() => db.prepare('DELETE FROM sessions WHERE expires_at < ?').run(Date.now()), 3600_000).unref();

// ---------- OIDC ----------
let oidcConfig = null;
async function getOidc() {
  if (!oidcConfig) {
    oidcConfig = await oidc.discovery(new URL(cfg.oidcIssuer), cfg.oidcClientId, cfg.oidcClientSecret || undefined);
  }
  return oidcConfig;
}
const pendingLogins = new Map(); // state -> { verifier, nonce, exp }

// ---------- App ----------
const app = express();
app.set('trust proxy', true);
app.use(express.json({ limit: '100kb' }));

app.use((req, res, next) => {
  const token = parseCookies(req.headers.cookie).sid;
  if (token) {
    const row = db.prepare(
      'SELECT u.id, u.username, u.display_name, u.currency FROM sessions s JOIN users u ON u.id = s.user_id WHERE s.token = ? AND s.expires_at > ?'
    ).get(token, Date.now());
    if (row) { req.user = row; req.sessionToken = token; }
  }
  next();
});
const requireAuth = (req, res, next) => (req.user ? next() : res.status(401).json({ error: 'Not authenticated', code: 'auth' }));

// Public config & current user
app.get('/api/config', (req, res) => {
  const userCount = db.prepare('SELECT COUNT(*) AS n FROM users').get().n;
  res.json({
    localAuth: cfg.localAuth,
    registration: cfg.localAuth && (cfg.allowRegistration || userCount === 0),
    oidc: cfg.oidcEnabled,
    oidcLabel: cfg.oidcName,
    oidcAutoRedirect: cfg.oidcAutoRedirect,
    currency: cfg.currency,
    user: req.user ? { name: req.user.display_name || req.user.username, currency: req.user.currency || cfg.currency } : null,
  });
});

// Local auth
if (cfg.localAuth) {
  const attempts = new Map();
  const tooMany = (ip) => {
    const a = attempts.get(ip) || { n: 0, t: Date.now() };
    if (Date.now() - a.t > 15 * 60_000) { a.n = 0; a.t = Date.now(); }
    a.n++; attempts.set(ip, a);
    return a.n > 10;
  };

  app.post('/api/auth/register', (req, res) => {
    const userCount = db.prepare('SELECT COUNT(*) AS n FROM users').get().n;
    if (!cfg.allowRegistration && userCount > 0) return res.status(403).json({ error: 'Registration is disabled', code: 'reg_disabled' });
    const username = String(req.body?.username || '').trim().toLowerCase();
    const password = String(req.body?.password || '');
    if (!/^[a-z0-9._-]{3,32}$/.test(username)) return res.status(400).json({ error: 'Invalid username (3-32 characters: letters, digits, . _ -)', code: 'username' });
    if (password.length < 8) return res.status(400).json({ error: 'Password too short (8 characters min.)', code: 'password' });
    if (db.prepare('SELECT 1 FROM users WHERE username = ?').get(username)) return res.status(409).json({ error: 'Username already taken', code: 'taken' });
    const { lastInsertRowid } = db.prepare('INSERT INTO users (username, password_hash, display_name) VALUES (?, ?, ?)').run(username, hashPassword(password), username);
    createSession(res, Number(lastInsertRowid));
    res.json({ ok: true });
  });

  app.post('/api/auth/login', (req, res) => {
    if (tooMany(req.ip)) return res.status(429).json({ error: 'Too many attempts, try again later', code: 'too_many' });
    const username = String(req.body?.username || '').trim().toLowerCase();
    const user = db.prepare('SELECT id, password_hash FROM users WHERE username = ?').get(username);
    if (!user || !user.password_hash || !verifyPassword(String(req.body?.password || ''), user.password_hash)) {
      return res.status(401).json({ error: 'Invalid credentials', code: 'credentials' });
    }
    attempts.delete(req.ip);
    createSession(res, user.id);
    res.json({ ok: true });
  });
}

// OIDC auth
if (cfg.oidcEnabled) {
  const redirectUri = `${cfg.baseUrl}/auth/oidc/callback`;

  app.get('/auth/oidc/login', async (req, res, next) => {
    try {
      const config = await getOidc();
      const verifier = oidc.randomPKCECodeVerifier();
      const state = oidc.randomState();
      const nonce = oidc.randomNonce();
      pendingLogins.set(state, { verifier, nonce, exp: Date.now() + 10 * 60_000 });
      for (const [k, v] of pendingLogins) if (v.exp < Date.now()) pendingLogins.delete(k);
      const url = oidc.buildAuthorizationUrl(config, {
        redirect_uri: redirectUri,
        scope: cfg.oidcScope,
        code_challenge: await oidc.calculatePKCECodeChallenge(verifier),
        code_challenge_method: 'S256',
        state, nonce,
      });
      res.redirect(url.href);
    } catch (e) { next(e); }
  });

  app.get('/auth/oidc/callback', async (req, res) => {
    try {
      const config = await getOidc();
      const state = String(req.query.state || '');
      const pending = pendingLogins.get(state);
      pendingLogins.delete(state);
      if (!pending || pending.exp < Date.now()) throw new Error('Invalid or expired OIDC state');
      const currentUrl = new URL(req.originalUrl, cfg.baseUrl);
      const tokens = await oidc.authorizationCodeGrant(config, currentUrl, {
        pkceCodeVerifier: pending.verifier,
        expectedState: state,
        expectedNonce: pending.nonce,
      });
      const claims = tokens.claims();
      const name = claims.name || claims.preferred_username || claims.email || claims.sub;
      let user = db.prepare('SELECT id FROM users WHERE oidc_sub = ?').get(claims.sub);
      if (!user) {
        const r = db.prepare('INSERT INTO users (oidc_sub, display_name) VALUES (?, ?)').run(claims.sub, name);
        user = { id: Number(r.lastInsertRowid) };
      } else {
        db.prepare('UPDATE users SET display_name = ? WHERE id = ?').run(name, user.id);
      }
      createSession(res, user.id);
      res.redirect('/');
    } catch (e) {
      console.error('OIDC callback error:', e);
      res.redirect('/?error=sso');
    }
  });
}

app.put('/api/settings', requireAuth, (req, res) => {
  const currency = String(req.body?.currency || '').toUpperCase();
  if (!CURRENCIES.has(currency)) return res.status(400).json({ error: 'Invalid currency', code: 'currency' });
  db.prepare('UPDATE users SET currency = ? WHERE id = ?').run(currency, req.user.id);
  res.json({ currency });
});

app.post('/api/auth/logout', (req, res) => {
  if (req.sessionToken) db.prepare('DELETE FROM sessions WHERE token = ?').run(req.sessionToken);
  setCookie(res, 'sid', '', 0);
  res.json({ ok: true });
});

// ---------- Purchases ----------
const validatePurchase = (b) => {
  const name = String(b?.name || '').trim();
  const price = Number(String(b?.price ?? '').replace(',', '.'));
  const date = String(b?.purchased_on || '');
  if (!name || name.length > 200) return { error: 'Name is required (200 characters max.)', code: 'name' };
  if (!Number.isFinite(price) || price < 0 || price > 1e9) return { error: 'Invalid price', code: 'price' };
  if (!/^\d{4}-\d{2}-\d{2}$/.test(date) || isNaN(Date.parse(date))) return { error: 'Invalid date', code: 'date' };
  return {
    name, price_cents: Math.round(price * 100), purchased_on: date,
    category: null,
    note: String(b?.note || '').trim().slice(0, 1000) || null,
  };
};
const COLS = 'id, name, price_cents, purchased_on, category, note';

app.get('/api/purchases', requireAuth, (req, res) => {
  res.json(db.prepare(`SELECT ${COLS} FROM purchases WHERE user_id = ? ORDER BY purchased_on DESC, id DESC`).all(req.user.id));
});
app.post('/api/purchases', requireAuth, (req, res) => {
  const p = validatePurchase(req.body);
  if (p.error) return res.status(400).json(p);
  const r = db.prepare('INSERT INTO purchases (user_id, name, price_cents, purchased_on, category, note) VALUES (?, ?, ?, ?, ?, ?)')
    .run(req.user.id, p.name, p.price_cents, p.purchased_on, p.category, p.note);
  res.status(201).json(db.prepare(`SELECT ${COLS} FROM purchases WHERE id = ?`).get(r.lastInsertRowid));
});
app.put('/api/purchases/:id', requireAuth, (req, res) => {
  const p = validatePurchase(req.body);
  if (p.error) return res.status(400).json(p);
  const r = db.prepare('UPDATE purchases SET name=?, price_cents=?, purchased_on=?, category=?, note=? WHERE id=? AND user_id=?')
    .run(p.name, p.price_cents, p.purchased_on, p.category, p.note, req.params.id, req.user.id);
  if (!r.changes) return res.status(404).json({ error: 'Not found', code: 'not_found' });
  res.json(db.prepare(`SELECT ${COLS} FROM purchases WHERE id = ?`).get(req.params.id));
});
app.delete('/api/purchases/:id', requireAuth, (req, res) => {
  const r = db.prepare('DELETE FROM purchases WHERE id=? AND user_id=?').run(req.params.id, req.user.id);
  res.status(r.changes ? 204 : 404).end();
});

// ---------- Static ----------
app.use(express.static(path.join(import.meta.dirname, 'public'), { index: 'index.html' }));
app.use((err, req, res, _next) => {
  console.error(err);
  res.status(500).json({ error: 'Server error', code: 'server' });
});

app.listen(cfg.port, () => {
  console.log(`amortize listening on port ${cfg.port} — local auth: ${cfg.localAuth ? 'on' : 'off'}, OIDC: ${cfg.oidcEnabled ? 'on' : 'off'}`);
});
