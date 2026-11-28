// Client Portal: the PUBLIC side (V1.5 step 5a, 2026-10-28).
//
// Mounted at /api/portal WITHOUT requireAuth: anyone with a project's link
// can reach it. Everything here is written for that:
//
//   - A portal is found only by its token (32 random bytes). Unknown token,
//     portal turned off (no row) and suspended owner all look the same: 404.
//   - Optional password (bcrypt, portals.password_hash). A correct password
//     sets a signed cookie, scoped by path to this one portal's API, good for
//     30 days. The signature covers the token and the password hash, so a new
//     link or a new password signs every client out. No server-side session.
//   - The payload is an explicit allowlist built by buildPayload(). Nothing
//     from projects.data is forwarded as-is. Never included: crew, talent,
//     expenses, notes, call times, owner names, internal items and pins,
//     links not opted in (urls[].visible_to_client), non-http(s) links.
//   - Responses are no-store, no-referrer, noindex.
//
// Clients can answer a "Waiting on you" item (step 5c): POST /:token/respond
// with Approve or Request changes. That only ever adds a portal_responses
// row; it never touches projects.data. The producer confirms in the app.
//
// Clients can send files (step 6b): routes/portalUploads.js, registered on
// this router so it shares the token + password checks. The payload lists
// what was sent (name, size, who, when), never a way to download it.
//
// Producer-side controls live in routes/portalAdmin.js (requireAuth).
// Plan: docs/v1.5-client-portal-plan.md (Part A).

const express = require('express');
const crypto = require('crypto');
const bcrypt = require('bcrypt');
const { Pool } = require('pg');
const { rateLimit, ipKeyGenerator } = require('express-rate-limit');
const transfers = require('./transfers');
const registerUploads = require('./portalUploads');
const { clientItemStates, isClientOwner, needsApproval } = require('../public/client-readiness');

const router = express.Router();
const pool = new Pool({ connectionString: process.env.DATABASE_URL });

const COOKIE = 'slater_portal';
const COOKIE_DAYS = 30;
const TOKEN_RE = /^[A-Za-z0-9_-]{32,128}$/;
// Its own key, derived from SESSION_SECRET, so a portal cookie can never be
// mistaken for anything else the app signs.
const KEY = crypto.createHash('sha256')
  .update('slater-portal-cookie:' + (process.env.SESSION_SECRET || 'slater-dev-secret'))
  .digest();

const TYPE_LABELS = {
  post_production: 'Post Production', location_shoot: 'Location Shoot',
  live_broadcast_location: 'Live Broadcast', live_broadcast_studio: 'Live Broadcast',
  webinar: 'Webinar',
};

// ── Limits ─────────────────────────────────────────────────────────────────
// Reading: generous, just stops anyone hammering the endpoint.
const readLimiter = rateLimit({
  windowMs: 15 * 60 * 1000, limit: 300,
  standardHeaders: true, legacyHeaders: false,
  message: { error: 'too_many_requests' },
});
// Password guesses: per address AND portal.
const unlockLimiter = rateLimit({
  windowMs: 15 * 60 * 1000, limit: 10,
  standardHeaders: true, legacyHeaders: false,
  keyGenerator: (req) => ipKeyGenerator(req.ip) + '|' + req.params.token,
  message: { error: 'too_many_attempts' },
});

// Client responses: per address AND portal. Generous for real use, stops floods.
const respondLimiter = rateLimit({
  windowMs: 15 * 60 * 1000, limit: 20,
  standardHeaders: true, legacyHeaders: false,
  keyGenerator: (req) => ipKeyGenerator(req.ip) + '|' + req.params.token,
  message: { error: 'too_many_requests' },
});

router.use((req, res, next) => {
  res.set({
    'Cache-Control': 'no-store',
    'Referrer-Policy': 'no-referrer',
    'X-Robots-Tag': 'noindex, nofollow',
    'X-Content-Type-Options': 'nosniff',
  });
  next();
});

// ── Lookup ─────────────────────────────────────────────────────────────────
async function findPortal(token) {
  if (!TOKEN_RE.test(token || '')) return null;
  const r = await pool.query(
    `SELECT po.project_id, po.owner_id, po.token, po.password_hash,
            p.label, p.data, p.updated_at, p.client_org_id, p.agency_org_id,
            u.name AS user_name, u.dba AS user_dba, u.timezone AS user_timezone, u.is_suspended
       FROM portals po
       JOIN projects p ON p.id = po.project_id AND p.owner_id = po.owner_id
       JOIN users u ON u.id = po.owner_id
      WHERE po.token = $1`, [token]);
  const row = r.rows[0];
  if (!row || row.is_suspended) return null;
  return row;
}

// ── Unlock cookie ──────────────────────────────────────────────────────────
function sign(portal, exp) {
  return crypto.createHmac('sha256', KEY)
    .update(portal.token + '|' + (portal.password_hash || '') + '|' + exp)
    .digest('base64url');
}

function readCookie(req, name) {
  const header = req.headers.cookie || '';
  for (const part of header.split(';')) {
    const i = part.indexOf('=');
    if (i > -1 && part.slice(0, i).trim() === name) return decodeURIComponent(part.slice(i + 1).trim());
  }
  return null;
}

function isUnlocked(req, portal) {
  if (!portal.password_hash) return true;
  const v = readCookie(req, COOKIE);
  if (!v) return false;
  const [expStr, sig] = v.split('.');
  const exp = Number(expStr);
  if (!Number.isInteger(exp) || exp < Date.now() || !sig) return false;
  const want = Buffer.from(sign(portal, exp));
  const got = Buffer.from(sig);
  return want.length === got.length && crypto.timingSafeEqual(want, got);
}

function setUnlockCookie(req, res, portal) {
  const exp = Date.now() + COOKIE_DAYS * 864e5;
  res.cookie(COOKIE, exp + '.' + sign(portal, exp), {
    httpOnly: true,
    secure: process.env.NODE_ENV === 'production',
    sameSite: 'strict',
    path: '/api/portal/' + portal.token,
    maxAge: COOKIE_DAYS * 864e5,
  });
}

// ── Payload (the allowlist) ────────────────────────────────────────────────
// AM/PM always uppercase with a space, however it was typed ("6:30am" -> "6:30 AM").
// Same rule as upperAmPm() in public/app.js.
function upperAmPm(s) {
  return typeof s === 'string' ? s.replace(/(\d)\s*([ap])\.?\s?m\.?(?![a-z])/gi, (_, d, ap) => d + ' ' + ap.toUpperCase() + 'M') : s;
}

function str(v, max) {
  if (v === null || v === undefined) return '';
  return String(v).trim().slice(0, max || 500);
}
function isoDate(v) { return /^\d{4}-\d{2}-\d{2}$/.test(v || '') ? v : ''; }
function safeUrl(v) {
  const s = str(v, 2000);
  try {
    const u = new URL(s);
    return (u.protocol === 'https:' || u.protocol === 'http:') ? u.href : '';
  } catch (_) { return ''; }
}
function safeEmail(v) { const s = str(v, 200); return /^[^\s@<>"]+@[^\s@<>"]+\.[^\s@<>"]+$/.test(s) ? s : ''; }
function safeLogo(v) {
  return typeof v === 'string' && /^data:image\/(png|jpeg|gif|webp);base64,[A-Za-z0-9+/=]+$/.test(v) ? v : '';
}
function isDone(status) { return status === 'Complete'; }

// Today in the producer's timezone (users.timezone: PT, ET, ...): "has this
// shoot day arrived yet" is answered on the producer's calendar.
// Saved zone values ("PT", "Asia/Tokyo") -> IANA names: the same list the app uses.
const SlaterTZ = require('../public/timezones.js');
// Clock times on the portal show in each client's own time zone. The server
// turns "10:00 AM" on a date into an exact moment (UTC ISO), reading it in the
// project's time zone (Schedule tab), else the producer's default (My Info).
// No zone known, or a time that can't be read ("TBD"): the text as typed.
function parseClock(s) {
  const m = String(s || '').trim().match(/^(\d{1,2})(?::(\d{2}))?\s*(?:([ap])\.?\s?m\.?)?(?![\d:])/i);
  if (!m) return null;
  let h = +m[1];
  const mn = +(m[2] || 0);
  if (mn > 59) return null;
  if (m[3]) {
    if (h < 1 || h > 12) return null;
    h = (h % 12) + (/p/i.test(m[3]) ? 12 : 0);
  } else if (!m[2] || h > 23) {
    return null;  // "9" alone is ambiguous; "19:00" is fine
  }
  return { h, mn };
}
function zonedMs(dateIso, clock, iana) {
  return SlaterTZ.toUtcMs(dateIso, clock.h, clock.mn, iana);  // public/timezones.js, shared with the app
}
// { start, end } as UTC ISO strings (end optional), or null.
function clockRange(dateIso, startText, endText, iana) {
  if (!iana || !isoDate(dateIso)) return null;
  const a = parseClock(startText);
  if (!a) return null;
  const startMs = zonedMs(dateIso, a, iana);
  const b = parseClock(endText);
  let endMs = b ? zonedMs(dateIso, b, iana) : null;
  if (endMs !== null && endMs <= startMs) endMs += 86400000;  // ends after midnight
  return { start: new Date(startMs).toISOString(), end: endMs === null ? '' : new Date(endMs).toISOString() };
}
// Which of a schedule day's times the client sees, by day type. Crew call,
// crew wrap, travel and wrap-day times stay internal.
const MEETING_DAYS = new Set(['internal_kickoff', 'client_meeting', 'uncrewed_rehearsal', 'tech_check',
  'location_scout', 'edit_session', 'review_session']);
function clientTimes(day) {
  const cat = day.category || 'shoot_day';
  if (MEETING_DAYS.has(cat)) return { start: day.call_time, end: day.wrap };               // Start Time / End Time
  if (cat === 'crewed_rehearsal') return { start: day.golive, end: day.wrap };             // Start Time / End Time
  if (cat === 'other') return /call/i.test(day.f1_label || '') ? { start: '', end: '' } : { start: day.call_time, end: day.wrap };
  if (cat === 'shoot_day' || cat === 'live_broadcast') return { start: day.golive, end: '' }; // Cameras Up / Go Live
  return { start: '', end: '' };  // setup, wrap, travel, deadline
}

function todayIn(tz) {
  // en-CA formats as YYYY-MM-DD.
  return new Date().toLocaleDateString('en-CA', { timeZone: SlaterTZ.iana(tz) || 'America/Los_Angeles' });
}

// row: findPortal() row. extra: { clientOrg, agencyOrg, locations, updates, responses, sent }
function buildPayload(row, extra) {
  const data = (row.data && typeof row.data === 'object') ? row.data : {};
  const clientOrg = extra.clientOrg || null;
  const agencyOrg = extra.agencyOrg || null;
  const clientName = str(data.client_company || data.client || (clientOrg && clientOrg.name), 200);
  const internalPins = (data.internal_pins && typeof data.internal_pins === 'object') ? data.internal_pins : {};
  const zone = SlaterTZ.iana(data.timezone) || SlaterTZ.iana(row.user_timezone) || '';
  // A pin's times: exact moments when they can be read (the page shows them in
  // the viewer's zone), else the text as typed.
  const pinTimes = (date, startText, endText) => {
    const a = upperAmPm(str(startText, 40)), b = upperAmPm(str(endText, 40));
    const r = clockRange(date, a, b, zone);
    return r ? { time: '', start: r.start, end: r.end } : { time: a && b ? a + ' to ' + b : a, start: '', end: '' };
  };
  const pinHidden = (id) => !!internalPins['pin_' + id];

  // Workback items the client may see: not internal, not N/A, dated.
  // ready: a client item whose step before it is done (public/client-readiness.js).
  // Only ready items are "Waiting on you"; the rest show as coming up.
  const today = isoDate(extra.today) || todayIn(row.user_timezone);
  const wbAll = Array.isArray(data.wb_items) ? data.wb_items : [];
  const states = clientItemStates(data, clientName, today);
  const items = wbAll
    .map((i, n) => ({ i, st: states[n] }))
    .filter(({ i }) => i && str(i.item) && !i.internal && i.status !== 'N/A')
    .map(({ i, st }) => ({
      uuid: str(i.uuid, 100),
      item: str(i.item, 300),
      due: isoDate(i.due) || (i.mode === 'manual' ? isoDate(i.manual_date) : ''),
      client: isClientOwner(i.owner, clientName, data.client_name),
      // "Client review" ticked: Approve / Request changes. Other client items
      // just wait on the client (with file upload).
      review: isClientOwner(i.owner, clientName, data.client_name) && needsApproval(i),
      done: isDone(i.status),
      ready: !!(st && st.ready),
    }))
    .filter(i => i.due);

  // Key dates (pins): kickoff, schedule days, project due date. Internal ones out.
  const locById = new Map((extra.locations || []).map(l => [l.id, l]));
  const pins = [];
  if (isoDate(data.kickoff_date_iso) && !pinHidden('kickoff')) {
    pins.push(Object.assign({ id: 'kickoff', label: 'Kickoff', date: data.kickoff_date_iso, end_date: '', location: '' },
      pinTimes(data.kickoff_date_iso, data.kickoff_time, '')));
  }
  const venues = [];
  const seenVenue = new Set();
  (Array.isArray(data.schedule_days) ? data.schedule_days : []).forEach((day, i) => {
    if (!day || !isoDate(day.date_iso)) return;
    const id = day.id || 'day_' + i;
    if (pinHidden(id)) return;
    // "Client attends in person" unticked (client_remote): the client isn't
    // expected there (e.g. a studio broadcast they watch remotely), so no
    // location, address or venue for this day. Crew-side data is untouched.
    const remote = day.client_remote === true;
    const loc = remote ? null : locById.get(Number(day.location_id));
    const locName = remote ? '' : loc ? str(loc.name, 200) : str(day.loc_name, 200);
    const end = isoDate(day.end_date_iso);
    const t = clientTimes(day);  // never the crew call time
    pins.push(Object.assign({
      id: 'day:' + pins.length,  // not the internal day id
      label: str(day.label, 200) || 'Day ' + (i + 1),
      date: day.date_iso,
      end_date: end && end > day.date_iso ? end : '',
      location: locName,
      star: data.project_type !== 'post_production' && day.main_event === true,
    }, pinTimes(day.date_iso, t.start, t.end)));
    const cityLine = loc ? [str(loc.city, 100), [str(loc.state, 50), str(loc.zip, 20)].filter(Boolean).join(' ')].filter(Boolean).join(', ') : '';
    // Only real places become a venue (with a Maps link): a saved location
    // with no address, like "Teams Meeting", shows by name on the schedule only.
    if (loc && (str(loc.address, 300) || cityLine) && !seenVenue.has(loc.id)) {
      seenVenue.add(loc.id);
      // Some addresses were typed with the city already in them ("506 Second Ave, Seattle, WA 98104"):
      // don't print the city line twice.
      const addr = str(loc.address, 300);
      const norm = (v) => String(v || '').toLowerCase().replace(/[\s,.]+/g, ' ').trim();
      const repeats = cityLine && norm(addr).includes(norm(loc.city)) && (!str(loc.zip, 20) || norm(addr).includes(norm(loc.zip)));
      venues.push({ name: str(loc.name, 200), address: addr, city_line: repeats ? '' : cityLine });
    }
  });
  if (isoDate(data.video_due_date_iso) && !pinHidden('video_due')) {
    pins.push(Object.assign({ id: 'video_due', label: 'Delivery', date: data.video_due_date_iso, end_date: '', location: '', star: data.project_type === 'post_production' },
      pinTimes(data.video_due_date_iso, data.video_due_time, '')));
  }
  pins.sort((a, b) => a.date < b.date ? -1 : a.date > b.date ? 1 : 0);
  const finalPin = pins.find(p => p.star) || pins[pins.length - 1];

  // Latest client response per item (approvals arrive in step 5c).
  const respByUuid = new Map();
  (extra.responses || []).forEach(r => { if (!respByUuid.has(r.wb_item_uuid)) respByUuid.set(r.wb_item_uuid, r); });

  // Shared links (opted in per URL card). wb_item_uuid is used here only, to
  // put a review link beside its workback item; it isn't sent in `links`.
  const sharedLinks = (Array.isArray(data.urls) ? data.urls : [])
    .filter(u => u && u.visible_to_client === true)
    .map(u => ({ name: str(u.name, 200), url: safeUrl(u.url), notes: str(u.notes, 300), wb: str(u.wb_item_uuid, 100), deliv: u.deliverable === true }))
    .filter(u => u.url)
    .map(u => Object.assign(u, { name: u.name || new URL(u.url).hostname }));
  // "Final deliverable" links (2026-11-28) go in the Deliverables section
  // instead of the Links card, so the same link isn't listed twice.
  const links = sharedLinks.filter(u => !u.deliv).map(u => ({ name: u.name, url: u.url, notes: u.notes }));
  const deliverables = sharedLinks.filter(u => u.deliv).map(u => ({ name: u.name, url: u.url, notes: u.notes }));

  // Files the client sent (step 6b). The item a file was sent for is named
  // only if the client can still see that item; its uuid is never sent here.
  const itemName = new Map(items.filter(i => i.uuid).map(i => [i.uuid, i.item]));
  const sentFiles = extra.sent || [];

  const waiting = items
    .filter(i => i.client && !i.done && i.ready)
    .sort((a, b) => a.due < b.due ? -1 : a.due > b.due ? 1 : 0)
    .map(i => {
      const r = respByUuid.get(i.uuid);
      return {
        uuid: i.uuid, item: i.item, due: i.due, review: i.review,
        links: i.uuid ? sharedLinks.filter(u => u.wb === i.uuid).map(u => ({ name: u.name, url: u.url })) : [],
        response: i.review && r && !r.acknowledged_at ? { kind: r.kind, at: r.created_at } : null,
        files: i.uuid ? sentFiles.filter(f => f.wb_item_uuid === i.uuid).length : 0,
      };
    });

  const timeline = pins.map(p => ({ date: p.date, label: p.label, kind: 'milestone', star: !!p.star }))
    .concat(items.map(i => ({ date: i.due, label: i.item, kind: i.client ? 'client' : 'ours', done: i.done, ready: i.client && i.ready })))
    .sort((a, b) => a.date < b.date ? -1 : a.date > b.date ? 1 : 0);

  const team = (Array.isArray(data.kp_cards) ? data.kp_cards : [])
    .filter(k => k && str(k.name))
    .map(k => ({
      name: str(k.name, 200),
      role: str(k.role, 200),
      email: safeEmail(k.email),
      phone: str(k.phone, 40).replace(/[^0-9+()\-. ]/g, ''),
    }));

  const producer = str(agencyOrg && agencyOrg.name, 200) || str(row.user_dba, 200) || str(row.user_name, 200);

  return {
    project: {
      title: str(data.project_title, 300) || str(row.label, 300).split('|')[0].trim() || 'Project',
      type: TYPE_LABELS[data.project_type] || '',
      updated_at: row.updated_at,
    },
    client: { name: clientName, logo: safeLogo(clientOrg && clientOrg.logo) },
    producer: { name: producer },
    waiting,
    timeline,
    schedule: pins.map(p => ({ date: p.date, end_date: p.end_date, label: p.label, time: p.time, start: p.start, end: p.end, location: p.location }))
      .concat(items.filter(i => i.client).map(i => ({
        date: i.due, end_date: '', label: i.item, time: '', start: '', end: '', location: '', client_item: true, done: i.done, ready: i.ready,
      })))
      .sort((a, b) => a.date < b.date ? -1 : a.date > b.date ? 1 : 0),
    team,
    links,
    deliverables,
    venues,
    updates: (extra.updates || []).map(u => ({ author: str(u.author_name, 200), body: str(u.body, 10000), at: u.created_at })),
    // The starred date (Main event / Post Production due date), else the last date.
    key_date: finalPin ? (finalPin.end_date || finalPin.date) : '',
    uploads: transfers.isConfigured()
      ? { enabled: true, max_bytes: transfers.MAX_FILE_BYTES, keep_days: transfers.RETENTION_DAYS }
      : { enabled: false },
    sent: sentFiles.map(f => ({
      name: str(f.filename, 255), size: Number(f.size_bytes) || 0, by: str(f.uploaded_by_name, 200), at: f.ready_at,
      item: (f.wb_item_uuid && itemName.get(f.wb_item_uuid)) || '',
    })),
  };
}

async function loadExtras(row) {
  const data = (row.data && typeof row.data === 'object') ? row.data : {};
  const orgIds = [row.client_org_id, row.agency_org_id].filter(Boolean);
  const locIds = [...new Set((Array.isArray(data.schedule_days) ? data.schedule_days : [])
    .map(d => Number(d && d.location_id)).filter(n => Number.isInteger(n) && n > 0))];
  const [orgs, locs, updates, responses, sent] = await Promise.all([
    orgIds.length
      ? pool.query('SELECT id, name, logo FROM organizations WHERE owner_id = $1 AND id = ANY($2::int[])', [row.owner_id, orgIds])
      : { rows: [] },
    locIds.length
      ? pool.query('SELECT id, name, address, city, state, zip FROM locations WHERE owner_id = $1 AND id = ANY($2::int[])', [row.owner_id, locIds])
      : { rows: [] },
    pool.query('SELECT author_name, body, created_at FROM portal_updates WHERE project_id = $1 ORDER BY created_at DESC LIMIT 10', [row.project_id]),
    pool.query('SELECT wb_item_uuid, kind, created_at, acknowledged_at FROM portal_responses WHERE project_id = $1 ORDER BY created_at DESC', [row.project_id]),
    registerUploads.loadSent(pool, row.project_id),
  ]);
  const byId = new Map(orgs.rows.map(o => [o.id, o]));
  return {
    clientOrg: byId.get(row.client_org_id) || null,
    agencyOrg: byId.get(row.agency_org_id) || null,
    locations: locs.rows,
    updates: updates.rows,
    responses: responses.rows,
    sent,
  };
}

// ── Routes ─────────────────────────────────────────────────────────────────
router.get('/:token', readLimiter, async (req, res) => {
  try {
    const portal = await findPortal(req.params.token);
    if (!portal) return res.status(404).json({ error: 'not_found' });
    if (!isUnlocked(req, portal)) return res.status(401).json({ error: 'locked' });
    res.json(buildPayload(portal, await loadExtras(portal)));
  } catch (err) {
    console.error('Portal load failed:', err.message);
    res.status(500).json({ error: 'server_error' });
  }
});

router.post('/:token/unlock', unlockLimiter, async (req, res) => {
  try {
    const portal = await findPortal(req.params.token);
    if (!portal) return res.status(404).json({ error: 'not_found' });
    if (!portal.password_hash) return res.json({ ok: true });
    const pw = req.body && typeof req.body.password === 'string' ? req.body.password : '';
    if (!pw || pw.length > 200 || !(await bcrypt.compare(pw, portal.password_hash))) {
      return res.status(401).json({ error: 'wrong_password' });
    }
    setUnlockCookie(req, res, portal);
    res.json({ ok: true });
  } catch (err) {
    console.error('Portal unlock failed:', err.message);
    res.status(500).json({ error: 'server_error' });
  }
});

// Approve / Request changes on a "Waiting on you" item. The item must be one
// the client can see right now (checked against the same allowlist the page
// is built from). A newer answer replaces an older unconfirmed one for the
// same item, so the producer only sees the latest.
const NAME_MAX = 200, NOTE_MAX = 5000;
router.post('/:token/respond', respondLimiter, async (req, res) => {
  try {
    const portal = await findPortal(req.params.token);
    if (!portal) return res.status(404).json({ error: 'not_found' });
    if (!isUnlocked(req, portal)) return res.status(401).json({ error: 'locked' });
    const b = req.body || {};
    const kind = b.kind === 'approved' || b.kind === 'changes_requested' ? b.kind : null;
    const uuid = typeof b.uuid === 'string' ? b.uuid : '';
    const name = typeof b.name === 'string' ? b.name.trim() : '';
    const note = typeof b.note === 'string' ? b.note.trim() : '';
    if (!kind) return res.status(400).json({ error: 'bad_kind' });
    if (!name || name.length > NAME_MAX) return res.status(400).json({ error: 'bad_name' });
    if (note.length > NOTE_MAX) return res.status(400).json({ error: 'bad_note' });
    if (kind === 'changes_requested' && !note) return res.status(400).json({ error: 'note_required' });
    const waiting = buildPayload(portal, {}).waiting;
    if (!uuid || !waiting.some(w => w.uuid === uuid && w.review)) return res.status(409).json({ error: 'not_waiting' });

    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      await client.query(
        `UPDATE portal_responses SET acknowledged_at = NOW()
          WHERE project_id = $1 AND wb_item_uuid = $2 AND acknowledged_at IS NULL`,
        [portal.project_id, uuid]);
      await client.query(
        `INSERT INTO portal_responses (project_id, owner_id, wb_item_uuid, kind, responder_name, note)
         VALUES ($1, $2, $3, $4, $5, $6)`,
        [portal.project_id, portal.owner_id, uuid, kind, name, note || null]);
      await client.query('COMMIT');
    } catch (e) {
      await client.query('ROLLBACK').catch(() => {});
      throw e;
    } finally {
      client.release();
    }
    res.json({ ok: true });
  } catch (err) {
    console.error('Portal respond failed:', err.message);
    res.status(500).json({ error: 'server_error' });
  }
});

registerUploads(router, { pool, findPortal, isUnlocked, buildPayload });

module.exports = router;
module.exports.buildPayload = buildPayload;
module.exports.TOKEN_RE = TOKEN_RE;
