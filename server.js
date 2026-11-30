const express = require('express');
const cors = require('cors');
const path = require('path');
const crypto = require('crypto');
const session = require('express-session');
const pgSession = require('connect-pg-simple')(session);
const { Pool } = require('pg');
const { execFile } = require('child_process');
require('dotenv').config();

const app = express();
app.set('trust proxy', 1);
const PORT = process.env.PORT || 3000;
const pool = new Pool({ connectionString: process.env.DATABASE_URL });

if (process.env.NODE_ENV === 'production' && !process.env.SESSION_SECRET) {
  console.error('FATAL: SESSION_SECRET must be set in production');
  process.exit(1);
}

app.use(cors({
  origin: process.env.ALLOWED_ORIGIN || 'http://localhost:3000',
  credentials: true
}));
app.use(express.json({ limit: '50mb' }));

app.use(session({
  store: new pgSession({ pool, tableName: 'sessions', createTableIfMissing: true }),
  secret: process.env.SESSION_SECRET || 'slater-dev-secret',
  resave: false,
  saveUninitialized: false,
  cookie: {
    maxAge: 24 * 60 * 60 * 1000,
    secure: process.env.NODE_ENV === 'production',
    sameSite: 'strict'
  }
}));

pool.query('SELECT 1').then(async () => {
  console.log('Database connected');
  await pool.query(`ALTER TABLE users ADD COLUMN IF NOT EXISTS logo TEXT`);
  await pool.query(`ALTER TABLE users ADD COLUMN IF NOT EXISTS is_suspended BOOLEAN DEFAULT FALSE`);
  console.log('Migrations complete');
}).catch(err => {
  console.error('Database connection failed:', err.message);
});

app.use((req, res, next) => {
  // Client portal links are the password for portals without one: keep the
  // token out of the logs.
  // Same for the download links in producer emails (/f/<token>).
  console.log(req.method, req.path.replace(/(\/portal\/)[^/]+/, '$1[token]').replace(/^(\/f\/)[^/]+/, '$1[token]'));
  next();
});

function requireAuth(req, res, next) {
  if (req.session && req.session.userId) return next();
  res.status(401).json({ error: 'Not logged in' });
}

app.use('/api/users', require('./routes/users'));

app.use('/api/projects', requireAuth, require('./routes/projects'));
app.use('/api/receipts', requireAuth, require('./routes/receipts'));
app.use('/api/ocr', requireAuth, require('./routes/ocr'));
app.use('/api/licenses', require('./routes/licenses'));
// Contacts: people, organizations, locations, roles (routes/v2).
app.use('/api/v2', requireAuth, require('./routes/v2'));
app.use('/api/account', requireAuth, require('./routes/account'));
// Call sheet weather (US National Weather Service, US only). See routes/weather.js.
app.use('/api/weather', requireAuth, require('./routes/weather'));
// Client portal, PUBLIC (no requireAuth): access is by link token + optional
// password. See routes/portal.js before changing anything here.
app.use('/api/portal', require('./routes/portal'));
// Client portal, PRODUCER controls (on/off, link, password, updates).
app.use('/api/portal-admin', requireAuth, require('./routes/portalAdmin'));
// Client files: download links in producer emails (no login; signed per file
// and recipient) + the every-minute job that emails producers and deletes
// files after 14 days. See routes/portalNotify.js.
const portalNotify = require('./routes/portalNotify');
app.use('/f', portalNotify.linkRouter);
portalNotify.start();

app.get('/health', (req, res) => {
  res.json({ status: 'ok', version: '0.1.0' });
});

// --- Admin auth ---

function requireAdmin(req, res, next) {
  if (req.session && req.session.isAdmin) return next();
  res.redirect('/admin/login');
}

app.get('/admin/login', (req, res) => {
  res.sendFile(path.join(__dirname, 'public', 'admin-login.html'));
});

// Admin password check. Refuses everything when ADMIN_SECRET isn't set:
// comparing against an unset value let a request with no password in
// (undefined === undefined). Constant-time compare so timing can't leak it.
function adminSecretOk(given) {
  const secret = process.env.ADMIN_SECRET;
  if (!secret || typeof given !== 'string' || !given) return false;
  const a = crypto.createHash('sha256').update(given).digest();
  const b = crypto.createHash('sha256').update(secret).digest();
  return crypto.timingSafeEqual(a, b);
}
if (!process.env.ADMIN_SECRET) console.warn('ADMIN_SECRET is not set: admin login is disabled.');

app.post('/admin/login', (req, res) => {
  if (adminSecretOk(req.body && req.body.secret)) {
    req.session.isAdmin = true;
    res.json({ success: true });
  } else {
    res.status(401).json({ error: 'Invalid admin password' });
  }
});

app.get('/admin', requireAdmin, (req, res) => {
  res.sendFile(path.join(__dirname, 'public', 'admin.html'));
});

app.get('/admin/logout', (req, res) => {
  req.session.isAdmin = false;
  res.redirect('/admin/login');
});

// --- Admin API ---

app.get('/api/admin/stats', requireAdmin, async (req, res) => {
  try {
    const [users, licenses, devices, projects] = await Promise.all([
      pool.query('SELECT COUNT(*) FROM users'),
      pool.query('SELECT COUNT(*) FROM licenses'),
      pool.query('SELECT COUNT(*) FROM license_devices'),
      pool.query('SELECT COUNT(*) FROM projects'),
    ]);
    res.json({
      users: parseInt(users.rows[0].count),
      licenses: parseInt(licenses.rows[0].count),
      devices: parseInt(devices.rows[0].count),
      projects: parseInt(projects.rows[0].count),
    });
  } catch (err) { res.status(500).json({ error: err.message }); }
});

app.get('/api/admin/users', requireAdmin, async (req, res) => {
  try {
    const result = await pool.query(`
      SELECT u.id, u.name, u.email, u.created_at, u.is_suspended,
             l.key as license_key, l.plan, l.expires_at,
             COUNT(ld.id) as device_count
      FROM users u
      LEFT JOIN licenses l ON u.license_id = l.id
      LEFT JOIN license_devices ld ON l.id = ld.license_id
      GROUP BY u.id, l.key, l.plan, l.expires_at
      ORDER BY u.created_at DESC
    `);
    res.json(result.rows);
  } catch (err) { res.status(500).json({ error: err.message }); }
});

app.get('/api/admin/licenses', requireAdmin, async (req, res) => {
  try {
    const result = await pool.query(`
      SELECT l.*, to_char(l.sent_on, 'YYYY-MM-DD') as sent_on, COUNT(ld.id) as device_count,
             u.email as user_email, u.name as user_name
      FROM licenses l
      LEFT JOIN license_devices ld ON l.id = ld.license_id
      LEFT JOIN users u ON u.license_id = l.id
      GROUP BY l.id, u.email, u.name
      ORDER BY l.created_at DESC
    `);
    res.json(result.rows);
  } catch (err) { res.status(500).json({ error: err.message }); }
});

app.post('/api/admin/licenses/generate', requireAdmin, async (req, res) => {
  try {
    const crypto = require('crypto');
    var count = req.body.count || 1;
    var plan = req.body.plan || 'beta';
    var max_devices = req.body.max_devices || 3;
    var expires_at = req.body.expires_at;
    var notes = cleanLicenseNotes(req.body.notes);
    var sent_on = notes ? cleanIsoDate(req.body.sent_on) : null;
    var generateKey = function() {
      var seg = function() { return crypto.randomBytes(2).toString('hex').toUpperCase(); };
      return 'SLTR-' + seg() + seg() + '-' + seg() + seg() + '-' + seg() + seg();
    };
    var keys = [];
    for (var i = 0; i < Math.min(count, 50); i++) {
      var key = generateKey();
      await pool.query(
        'INSERT INTO licenses (key, plan, max_devices, expires_at, notes, sent_on) VALUES ($1, $2, $3, $4, $5, $6)',
        [key, plan, max_devices, expires_at || null, notes, sent_on]
      );
      keys.push(key);
    }
    res.json({ keys: keys });
  } catch (err) { res.status(500).json({ error: err.message }); }
});

// Who a key was handed to (admin-only notes + the day it was sent).
function cleanLicenseNotes(v) {
  if (typeof v !== 'string') return null;
  v = v.trim().slice(0, 1000);
  return v || null;
}
function cleanIsoDate(v) {
  if (typeof v !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(v)) return null;
  var d = new Date(v + 'T00:00:00Z');
  return isNaN(d) || d.toISOString().slice(0, 10) !== v ? null : v;
}

app.patch('/api/admin/licenses/:id', requireAdmin, async (req, res) => {
  try {
    var notes = cleanLicenseNotes(req.body.notes);
    var sent_on = cleanIsoDate(req.body.sent_on);
    var r = await pool.query(
      "UPDATE licenses SET notes = $1, sent_on = $2 WHERE id = $3 RETURNING id, notes, to_char(sent_on, 'YYYY-MM-DD') AS sent_on",
      [notes, sent_on, req.params.id]
    );
    if (!r.rows.length) return res.status(404).json({ error: 'License not found' });
    res.json(r.rows[0]);
  } catch (err) { res.status(500).json({ error: err.message }); }
});

app.delete('/api/admin/licenses/:id', requireAdmin, async (req, res) => {
  try {
    await pool.query('DELETE FROM licenses WHERE id = $1', [req.params.id]);
    res.json({ success: true });
  } catch (err) { res.status(500).json({ error: err.message }); }
});

app.patch('/api/admin/users/:id/suspend', requireAdmin, async (req, res) => {
  try {
    const result = await pool.query(
      'UPDATE users SET is_suspended = NOT is_suspended WHERE id = $1 RETURNING is_suspended',
      [req.params.id]
    );
    if (!result.rows.length) return res.status(404).json({ error: 'User not found' });
    const isSuspended = result.rows[0].is_suspended;
    if (isSuspended) {
      await pool.query("DELETE FROM sessions WHERE sess::jsonb->>'userId' = $1::text", [req.params.id]);
    }
    res.json({ success: true, is_suspended: isSuspended });
  } catch (err) { res.status(500).json({ error: err.message }); }
});

app.delete('/api/admin/users/:id', requireAdmin, async (req, res) => {
  try {
    // Same complete delete as "Delete my account" (routes/account.js): portal
    // files out of storage first, then everything in one transaction.
    const gone = await require('./routes/account').deleteAccount(req.params.id);
    if (!gone) return res.status(404).json({ error: 'User not found' });
    res.json({ success: true });
  } catch (err) {
    if (err instanceof require('./routes/account').StorageError) return res.status(503).json({ error: 'File storage unavailable; nothing was deleted. Try again.' });
    res.status(500).json({ error: err.message });
  }
});

// Read-only view of R2 backups (no restore/delete by design; see docs/RESTORE.md)
app.use('/api/admin/backups', requireAdmin, require('./routes/adminBackups'));

app.post('/api/admin/sync-prod-db', requireAdmin, (req, res) => {
  if (process.env.NODE_ENV === 'production') {
    return res.status(403).json({ error: 'Not available in production' });
  }
  const scriptPath = path.join(__dirname, 'scripts', 'sync-prod-db.sh');
  execFile('bash', [scriptPath], { timeout: 120000 }, (err, stdout, stderr) => {
    if (err) {
      console.error('sync-prod-db error:', stderr);
      return res.status(500).json({ error: stderr || err.message });
    }
    res.json({ ok: true, log: stdout });
  });
});

// --- End admin ---

app.get('/login', (req, res) => {
  res.sendFile(path.join(__dirname, 'public', 'login.html'));
});

app.get('/reset-password', (req, res) => {
  res.sendFile(path.join(__dirname, 'public', 'reset-password.html'));
});

// Client portal page (public). A static shell: no project data in it, so it's
// served for any token and the page asks /api/portal/:token. Locked down: no
// inline scripts, no third-party code, never framed, and the link (which
// carries the token) is never sent on to sites the client clicks through to.
// connect-src also allows the transfers bucket's R2 endpoint (only that
// origin), because file uploads go from the browser straight to R2.
const portalUploadOrigin = require('./routes/transfers').endpointOrigin();
app.get('/portal/:token', (req, res) => {
  res.set({
    'Content-Security-Policy': [
      "default-src 'none'", "script-src 'self'", ("connect-src 'self' " + portalUploadOrigin).trim(),
      "style-src 'self'", "font-src 'self'",
      "img-src 'self' data:", "base-uri 'none'", "form-action 'none'", "frame-ancestors 'none'",
    ].join('; '),
    'Referrer-Policy': 'no-referrer',
    'X-Robots-Tag': 'noindex, nofollow',
    'X-Content-Type-Options': 'nosniff',
    'Cache-Control': 'no-store',
  });
  res.sendFile(path.join(__dirname, 'public', 'portal.html'));
});

app.get('/', (req, res, next) => {
  if (!req.session || !req.session.userId) return res.redirect('/login');
  next();
});

app.use(express.static(path.join(__dirname, 'public')));

app.listen(PORT, () => {
  console.log(`Slater server running on http://localhost:${PORT}`);
});