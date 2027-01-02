const path = require('path');
const express = require('express');
const cookieParser = require('cookie-parser');
const bcrypt = require('bcryptjs');
const jwt = require('jsonwebtoken');
const { pool, migrate, getOrCreateSigningSecret, ensureOwnerCode } = require('./db');

const app = express();
const PORT = process.env.PORT || 3000;
const PRODUCTION = !!process.env.DATABASE_URL;

// Never sign real sessions with a secret that sits in a public repo. A JWT_SECRET in the
// environment wins if one is set; otherwise the key comes from the database, which keeps
// people signed in across redeploys without anyone having to configure anything.
let signingSecret = process.env.JWT_SECRET || (PRODUCTION ? null : 'dev-secret-change-me');
let secretSource = process.env.JWT_SECRET ? 'environment' : (PRODUCTION ? 'pending' : 'development');

// Railway terminates HTTPS at its proxy, so req.secure needs this to be true
app.set('trust proxy', 1);
app.use(express.json());
app.use(cookieParser());

// The site must come up even before a database exists, otherwise the very first
// deploy dies and takes the whole page with it. Until the database answers, the
// API politely refuses and the front-end falls back to on-device demo storage.
let dbReady = false;

// Answers before the database is up, so it can report on the database itself.
// Deliberately says only where the session key came from, never what it is.
app.get('/api/health', (req, res) => {
  res.json({ ok: true, database: dbReady, sessionKey: secretSource });
});

app.use('/api', (req, res, next) => {
  if (!dbReady) {
    return res.status(503).json({ error: 'The shared database is still being set up - saving to this device for now.' });
  }
  next();
});

// ---- auth helpers ----
function issueToken(res, user) {
  const token = jwt.sign({ id: user.id, email: user.email }, signingSecret, { expiresIn: '30d' });
  res.cookie('bs_token', token, {
    httpOnly: true,
    sameSite: 'lax',
    secure: PRODUCTION,
    maxAge: 30 * 24 * 3600 * 1000,
  });
}
function currentUser(req) {
  const t = req.cookies && req.cookies.bs_token;
  if (!t || !signingSecret) return null;
  try { return jwt.verify(t, signingSecret); } catch { return null; }
}
// Reads the account fresh rather than trusting the cookie's copy, so a removed account
// cannot keep acting on an old token, and so ownership is always current.
async function requireAuth(req, res, next) {
  const u = currentUser(req);
  if (!u) return res.status(401).json({ error: 'Please sign in first.' });
  try {
    const { rows } = await pool.query('SELECT id,email,display_name,is_admin FROM users WHERE id=$1', [u.id]);
    if (!rows.length) return res.status(401).json({ error: 'Please sign in again.' });
    req.user = { id: rows[0].id, email: rows[0].email, displayName: rows[0].display_name, isAdmin: !!rows[0].is_admin };
    next();
  } catch (e) { console.error(e); res.status(500).json({ error: 'Something went wrong.' }); }
}
const publicUser = (row) => ({ id: row.id, email: row.email, displayName: row.display_name, isOwner: !!row.is_admin });
// Tells you which ones are yours, without handing out anybody's account id.
const decorate = (row, me) => {
  const { owner_id, ...rest } = row;
  return { ...rest, mine: !!(me && owner_id && owner_id === me.id) };
};
// Comments and campfire notes record who wrote them, not who owns them, so they need
// their own version - handing the first one `owner_id` quietly marks everything "not mine"
// and the Remove button never appears on your own words.
const decorateAuthored = (row, me) => {
  const { author_id, ...rest } = row;
  return { ...rest, mine: !!(me && author_id && author_id === me.id) };
};

// ---- auth routes ----
app.post('/api/register', async (req, res) => {
  try {
    const email = String(req.body.email || '').trim().toLowerCase();
    const password = String(req.body.password || '');
    const displayName = String(req.body.displayName || '').trim() || email.split('@')[0];
    if (!email || !/.+@.+\..+/.test(email)) return res.status(400).json({ error: 'Enter a valid email.' });
    if (password.length < 6) return res.status(400).json({ error: 'Password must be at least 6 characters.' });
    const hash = await bcrypt.hash(password, 10);
    const { rows } = await pool.query(
      'INSERT INTO users (email, password_hash, display_name) VALUES ($1,$2,$3) RETURNING *',
      [email, hash, displayName]
    );
    issueToken(res, rows[0]);
    res.json({ user: publicUser(rows[0]) });
  } catch (e) {
    if (e.code === '23505') return res.status(409).json({ error: 'That email is already registered - try signing in.' });
    console.error(e); res.status(500).json({ error: 'Something went wrong.' });
  }
});

app.post('/api/login', async (req, res) => {
  try {
    const email = String(req.body.email || '').trim().toLowerCase();
    const password = String(req.body.password || '');
    const { rows } = await pool.query('SELECT * FROM users WHERE email=$1', [email]);
    if (!rows.length) return res.status(401).json({ error: 'No account with that email.' });
    const ok = await bcrypt.compare(password, rows[0].password_hash);
    if (!ok) return res.status(401).json({ error: 'Wrong password.' });
    issueToken(res, rows[0]);
    res.json({ user: publicUser(rows[0]) });
  } catch (e) { console.error(e); res.status(500).json({ error: 'Something went wrong.' }); }
});

app.post('/api/logout', (req, res) => { res.clearCookie('bs_token'); res.json({ ok: true }); });

app.get('/api/me', async (req, res) => {
  const u = currentUser(req);
  if (!u) return res.json({ user: null });
  const { rows } = await pool.query('SELECT * FROM users WHERE id=$1', [u.id]);
  res.json({ user: rows.length ? publicUser(rows[0]) : null });
});

// A tree already dedicated cannot be dedicated again: claiming one of the forest's own
// trees lands exactly on it, so anything this close is that same tree. New trees keep a
// wider berth so nobody's plaque ends up inside somebody else's.
const SAME_TREE = 0.75;
const TREE_CLEARANCE = 4;

async function tooCloseToExistingTree(x, z, isAdopt) {
  const limit = isAdopt ? SAME_TREE : TREE_CLEARANCE;
  const { rows } = await pool.query(
    'SELECT id, adopt FROM trees WHERE (x-$1)*(x-$1) + (z-$2)*(z-$2) < $3 LIMIT 1',
    [x, z, limit * limit]
  );
  return rows[0] || null;
}

// ---- trees (shared) ----
app.get('/api/trees', async (req, res) => {
  const me = currentUser(req);
  const { rows } = await pool.query(
    'SELECT t.id,t.x,t.z,t.name,t.message,t.color,t.tier,t.adopt,t.song,t.owner_id,u.display_name AS owner FROM trees t LEFT JOIN users u ON u.id=t.owner_id ORDER BY t.id'
  );
  res.json({ trees: rows.map((r) => decorate(r, me)) });
});
app.post('/api/trees', requireAuth, async (req, res) => {
  const b = req.body || {};
  const x = +b.x || 0, z = +b.z || 0;
  const clash = await tooCloseToExistingTree(x, z, !!b.adopt);
  if (clash) {
    return res.status(409).json({
      error: b.adopt
        ? 'Someone has already dedicated this tree. Please choose another one.'
        : 'There is already a tree here. Please plant a little further away.',
    });
  }
  const { rows } = await pool.query(
    'INSERT INTO trees (owner_id,x,z,name,message,color,tier,adopt,song) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9) RETURNING *',
    [req.user.id, x, z, (b.name || '').slice(0, 60), (b.message || '').slice(0, 200),
     b.color || '#b26bff', b.tier || 'spirit', !!b.adopt, b.song || null]
  );
  res.json({ tree: decorate(rows[0], req.user) });
});

// ---- stars (shared) ----
app.get('/api/stars', async (req, res) => {
  const me = currentUser(req);
  const { rows } = await pool.query(
    'SELECT s.id,s.dx,s.dy,s.dz,s.name,s.message,s.tier,s.song,s.owner_id,u.display_name AS owner FROM stars s LEFT JOIN users u ON u.id=s.owner_id ORDER BY s.id'
  );
  res.json({ stars: rows.map((r) => decorate(r, me)) });
});
app.post('/api/stars', requireAuth, async (req, res) => {
  const b = req.body || {};
  const { rows } = await pool.query(
    'INSERT INTO stars (owner_id,dx,dy,dz,name,message,tier,song) VALUES ($1,$2,$3,$4,$5,$6,$7,$8) RETURNING *',
    [req.user.id, +b.dx || 0, +b.dy || 0, +b.dz || 0, (b.name || '').slice(0, 60), (b.message || '').slice(0, 200), b.tier || 'white', b.song || null]
  );
  res.json({ star: decorate(rows[0], req.user) });
});

// ---- Paper Valley: looking for someone who is still alive ----
// Nothing here is a memorial. These are living people, and most of them never agreed to
// be listed, so the scroll takes short set answers rather than a blank box - and anything
// that could put somebody at a front door is refused before it is ever saved.
const CONTACT_DETAIL = [
  { re: /[^\s@]+@[^\s@]+\.[^\s@]+/, why: 'Please take the email address out - this is a public page.' },
  { re: /(https?:\/\/|www\.)\S+/i, why: 'Please take the web link out - this is a public page.' },
  { re: /\b\d+\s+[A-Za-z]+\s+(street|st|road|rd|avenue|ave|drive|dr|lane|ln|court|ct|way)\b/i,
    why: 'Please take the street address out. A town is fine; a house is not.' },
];
// Counted rather than matched on length: a run of digits only becomes a phone number at
// about nine of them, and "12 03 1998" is a date somebody lost touch, not a number to ring.
const PHONE_MIN_DIGITS = 9;
function looksLikePhone(text) {
  const runs = String(text).match(/[\d][\d\s().+-]{5,}[\d]/g) || [];
  return runs.some((r) => (r.match(/\d/g) || []).length >= PHONE_MIN_DIGITS);
}
function refuseContactDetail(fields) {
  const all = Object.values(fields).filter(Boolean).join(' \n ');
  for (const rule of CONTACT_DETAIL) if (rule.re.test(all)) return rule.why;
  if (looksLikePhone(all)) return 'Please take the phone number out - this is a public page.';
  return null;
}
const LANTERN_FIELDS = ['name', 'relation', 'age_now', 'last_area', 'lost_year', 'note'];
const readLantern = (b) => ({
  name: String(b.name || '').trim().slice(0, 60),
  relation: String(b.relation || '').trim().slice(0, 40),
  age_now: String(b.age_now || '').trim().slice(0, 20),
  last_area: String(b.last_area || '').trim().slice(0, 60),
  lost_year: String(b.lost_year || '').trim().slice(0, 12),
  note: String(b.note || '').trim().slice(0, 400),
});

app.get('/api/lanterns', async (req, res) => {
  const me = currentUser(req);
  const { rows } = await pool.query(
    `SELECT l.id,l.seq,l.name,l.relation,l.age_now,l.last_area,l.lost_year,l.note,l.status,
            l.found_note,l.findable,l.owner_id,u.display_name AS owner,
            EXTRACT(EPOCH FROM (now()-l.confirmed_at))/86400 AS quiet_days,
            (SELECT COUNT(*) FROM lantern_comments c WHERE c.lantern_id = l.id) AS comment_count
       FROM lanterns l LEFT JOIN users u ON u.id=l.owner_id ORDER BY l.seq`
  );
  res.json({ lanterns: rows.map((r) => decorate(
    { ...r, quiet_days: Math.round(+r.quiet_days), comment_count: +r.comment_count }, me)) });
});

app.post('/api/lanterns', requireAuth, async (req, res) => {
  const f = readLantern(req.body || {});
  if (!f.name) return res.status(400).json({ error: 'Please put in the name of who you are looking for.' });
  const refusal = refuseContactDetail(f);
  if (refusal) return res.status(400).json({ error: refusal });
  try {
    // The next place along the trail. Retried because two people can hang a lantern at once.
    for (let attempt = 0; attempt < 5; attempt++) {
      const { rows: last } = await pool.query('SELECT COALESCE(MAX(seq),0) AS m FROM lanterns');
      try {
        const { rows } = await pool.query(
          `INSERT INTO lanterns (owner_id,seq,name,relation,age_now,last_area,lost_year,note,findable)
           VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9) RETURNING *`,
          [req.user.id, +last[0].m + 1, f.name, f.relation, f.age_now, f.last_area, f.lost_year, f.note,
           (req.body || {}).findable === true]
        );
        return res.json({ lantern: decorate({ ...rows[0], quiet_days: 0 }, req.user) });
      } catch (e) {
        if (e.code !== '23505') throw e;   // someone took that place - step along and try again
      }
    }
    res.status(503).json({ error: 'The trail is busy just now - please try again.' });
  } catch (e) { console.error(e); res.status(500).json({ error: 'Something went wrong.' }); }
});

app.patch('/api/lanterns/:id', requireAuth, async (req, res) => {
  const { rows } = await pool.query('SELECT * FROM lanterns WHERE id=$1', [req.params.id]);
  const row = rows[0];
  if (!row) return res.status(404).json({ error: 'That lantern is no longer there.' });
  if (row.owner_id !== req.user.id) return res.status(403).json({ error: 'You can only change your own.' });
  const b = req.body || {};
  const next = {};
  LANTERN_FIELDS.forEach((k) => { next[k] = b[k] !== undefined ? readLantern(b)[k] : row[k]; });
  const refusal = refuseContactDetail(next);
  if (refusal) return res.status(400).json({ error: refusal });
  const upd = await pool.query(
    `UPDATE lanterns SET name=$1,relation=$2,age_now=$3,last_area=$4,lost_year=$5,note=$6,
       findable=$8, confirmed_at=now() WHERE id=$7 RETURNING *`,
    [next.name, next.relation, next.age_now, next.last_area, next.lost_year, next.note, req.params.id,
     b.findable !== undefined ? b.findable === true : !!row.findable]
  );
  res.json({ lantern: decorate({ ...upd.rows[0], quiet_days: 0 }, req.user) });
});

app.delete('/api/lanterns/:id', requireAuth, async (req, res) => {
  const { rows } = await pool.query('SELECT * FROM lanterns WHERE id=$1', [req.params.id]);
  const row = rows[0];
  if (!row) return res.json({ ok: true });
  if (row.owner_id !== req.user.id && !req.user.isAdmin) {
    return res.status(403).json({ error: 'You can only take down your own.' });
  }
  await pool.query('DELETE FROM lanterns WHERE id=$1', [req.params.id]);
  res.json({ ok: true });
});

// Still looking? One tap keeps it burning. Left unanswered it fades on its own, so the
// trail does not fill up with searches that ended years ago and were never closed.
app.post('/api/lanterns/:id/still-looking', requireAuth, async (req, res) => {
  const { rows } = await pool.query('SELECT owner_id FROM lanterns WHERE id=$1', [req.params.id]);
  if (!rows.length) return res.status(404).json({ error: 'That lantern is no longer there.' });
  if (rows[0].owner_id !== req.user.id) return res.status(403).json({ error: 'You can only answer for your own.' });
  await pool.query(`UPDATE lanterns SET confirmed_at=now(), status='looking' WHERE id=$1`, [req.params.id]);
  res.json({ ok: true });
});

// A person who left and does not want to be found needs a way out that does not require
// them to make an account on the site that is looking for them.
app.post('/api/lanterns/:id/takedown', async (req, res) => {
  const { rows } = await pool.query('SELECT id FROM lanterns WHERE id=$1', [req.params.id]);
  if (!rows.length) return res.json({ ok: true });
  const reason = String((req.body || {}).reason || '').trim().slice(0, 400);
  await pool.query('INSERT INTO takedowns (lantern_id, reason) VALUES ($1,$2)', [req.params.id, reason]);
  res.json({ ok: true });
});

// ---- what people walking past know ----
app.get('/api/lanterns/:id/comments', async (req, res) => {
  const me = currentUser(req);
  const { rows } = await pool.query(
    `SELECT c.id, c.body, c.created_at, c.author_id, u.display_name AS author
       FROM lantern_comments c LEFT JOIN users u ON u.id = c.author_id
      WHERE c.lantern_id = $1 ORDER BY c.created_at`, [req.params.id]
  );
  res.json({ comments: rows.map((r) => decorateAuthored(r, me ? { id: me.id } : null)) });
});

app.post('/api/lanterns/:id/comments', requireAuth, async (req, res) => {
  const body = String((req.body || {}).body || '').trim().slice(0, 600);
  if (!body) return res.status(400).json({ error: 'Please write something first.' });
  const refusal = refuseContactDetail({ body });
  if (refusal) return res.status(400).json({ error: refusal });
  const { rows: l } = await pool.query('SELECT id FROM lanterns WHERE id=$1', [req.params.id]);
  if (!l.length) return res.status(404).json({ error: 'That lantern is no longer there.' });
  const { rows } = await pool.query(
    `INSERT INTO lantern_comments (lantern_id, author_id, body) VALUES ($1,$2,$3) RETURNING *`,
    [req.params.id, req.user.id, body]
  );
  res.json({ comment: { ...decorateAuthored(rows[0], req.user), author: req.user.displayName } });
});

// Own comment, or the site owner taking down something cruel.
app.delete('/api/comments/:id', requireAuth, async (req, res) => {
  const { rows } = await pool.query('SELECT author_id FROM lantern_comments WHERE id=$1', [req.params.id]);
  if (!rows.length) return res.json({ ok: true });
  if (rows[0].author_id !== req.user.id && !req.user.isAdmin) {
    return res.status(403).json({ error: 'You can only remove your own.' });
  }
  await pool.query('DELETE FROM lantern_comments WHERE id=$1', [req.params.id]);
  res.json({ ok: true });
});

// ---- "I have information" ----
// Private, and deliberately so. Posting your own contact details on a public page is how
// people searching get found by scammers instead; this way the message reaches the searcher
// and nobody else, and they choose what to give back.
app.post('/api/lanterns/:id/tip', requireAuth, async (req, res) => {
  const b = req.body || {};
  const body = String(b.body || '').trim().slice(0, 1200);
  const contact = String(b.contact || '').trim().slice(0, 200);
  if (!body) return res.status(400).json({ error: 'Please write what you know first.' });
  const { rows: l } = await pool.query('SELECT owner_id FROM lanterns WHERE id=$1', [req.params.id]);
  if (!l.length) return res.status(404).json({ error: 'That lantern is no longer there.' });
  if (l[0].owner_id === req.user.id) return res.status(400).json({ error: 'That is your own lantern.' });
  await pool.query(
    'INSERT INTO lantern_tips (lantern_id, author_id, body, contact) VALUES ($1,$2,$3,$4)',
    [req.params.id, req.user.id, body, contact || null]
  );
  res.json({ ok: true });
});

// Everything left for the lanterns you are the one searching on.
app.get('/api/tips', requireAuth, async (req, res) => {
  const { rows } = await pool.query(
    `SELECT t.id, t.body, t.contact, t.created_at, t.read_at, t.lantern_id,
            l.name AS looking_for, u.display_name AS author
       FROM lantern_tips t
       JOIN lanterns l ON l.id = t.lantern_id
       LEFT JOIN users u ON u.id = t.author_id
      WHERE l.owner_id = $1 ORDER BY t.created_at DESC`, [req.user.id]
  );
  res.json({ tips: rows });
});

app.post('/api/tips/:id/read', requireAuth, async (req, res) => {
  await pool.query(
    `UPDATE lantern_tips t SET read_at = now()
       FROM lanterns l WHERE l.id = t.lantern_id AND t.id = $1 AND l.owner_id = $2`,
    [req.params.id, req.user.id]
  );
  res.json({ ok: true });
});

// ---- found ----
// The whole point of the place, and the only thing that will convince anyone else to post.
app.post('/api/lanterns/:id/found', requireAuth, async (req, res) => {
  const { rows } = await pool.query('SELECT owner_id FROM lanterns WHERE id=$1', [req.params.id]);
  if (!rows.length) return res.status(404).json({ error: 'That lantern is no longer there.' });
  if (rows[0].owner_id !== req.user.id) return res.status(403).json({ error: 'Only the person searching can say that.' });
  const note = String((req.body || {}).note || '').trim().slice(0, 600);
  const refusal = refuseContactDetail({ note });
  if (refusal) return res.status(400).json({ error: refusal });
  const upd = await pool.query(
    `UPDATE lanterns SET status='found', found_at=now(), found_note=$2, confirmed_at=now()
      WHERE id=$1 RETURNING *`, [req.params.id, note || null]
  );
  res.json({ lantern: decorate({ ...upd.rows[0], quiet_days: 0 }, req.user) });
});

// The reunion stories, which live in the mill.
app.get('/api/reunions', async (req, res) => {
  const { rows } = await pool.query(
    `SELECT id, name, relation, last_area, lost_year, found_note, found_at
       FROM lanterns WHERE status='found' ORDER BY found_at DESC NULLS LAST LIMIT 200`
  );
  res.json({ reunions: rows });
});

// ---- the campfire ----
// Not another place to post about a missing person: the place where people who are
// searching hand on what they have learned about searching. Take one, leave one.
app.get('/api/campfire', async (req, res) => {
  const me = currentUser(req);
  const { rows } = await pool.query(
    `SELECT n.id, n.body, n.created_at, n.author_id, u.display_name AS author
       FROM campfire_notes n LEFT JOIN users u ON u.id = n.author_id
      ORDER BY n.created_at DESC LIMIT 200`
  );
  res.json({ notes: rows.map((r) => decorateAuthored(r, me ? { id: me.id } : null)) });
});

app.post('/api/campfire', requireAuth, async (req, res) => {
  const body = String((req.body || {}).body || '').trim().slice(0, 600);
  if (!body) return res.status(400).json({ error: 'Please write something first.' });
  const refusal = refuseContactDetail({ body });
  if (refusal) return res.status(400).json({ error: refusal });
  const { rows } = await pool.query(
    'INSERT INTO campfire_notes (author_id, body) VALUES ($1,$2) RETURNING *',
    [req.user.id, body]
  );
  res.json({ note: { ...decorateAuthored(rows[0], req.user), author: req.user.displayName } });
});

app.delete('/api/campfire/:id', requireAuth, async (req, res) => {
  const { rows } = await pool.query('SELECT author_id FROM campfire_notes WHERE id=$1', [req.params.id]);
  if (!rows.length) return res.json({ ok: true });
  if (rows[0].author_id !== req.user.id && !req.user.isAdmin) {
    return res.status(403).json({ error: 'You can only remove your own.' });
  }
  await pool.query('DELETE FROM campfire_notes WHERE id=$1', [req.params.id]);
  res.json({ ok: true });
});

app.get('/api/takedowns', requireAuth, async (req, res) => {
  if (!req.user.isAdmin) return res.status(403).json({ error: 'Owner only.' });
  const { rows } = await pool.query(
    `SELECT t.id,t.reason,t.created_at,l.id AS lantern_id,l.name
       FROM takedowns t JOIN lanterns l ON l.id=t.lantern_id
      WHERE NOT t.resolved ORDER BY t.created_at`
  );
  res.json({ takedowns: rows });
});

app.post('/api/takedowns/:id/resolve', requireAuth, async (req, res) => {
  if (!req.user.isAdmin) return res.status(403).json({ error: 'Owner only.' });
  await pool.query('UPDATE takedowns SET resolved=TRUE WHERE id=$1', [req.params.id]);
  res.json({ ok: true });
});

// ---- changing your mind: edit or remove your own dedication ----
// Grief makes for typos, and a name spelt wrong is not a small thing. Anyone may edit or
// remove their own; the site owner may remove anything, which is the only way to take down
// something cruel written beside somebody else's mother.
function editRoutes(table, key, fields) {
  app.patch(`/api/${table}/:id`, requireAuth, async (req, res) => {
    const { rows } = await pool.query(`SELECT * FROM ${table} WHERE id=$1`, [req.params.id]);
    const row = rows[0];
    if (!row) return res.status(404).json({ error: 'That one no longer exists.' });
    if (row.owner_id !== req.user.id) return res.status(403).json({ error: 'You can only change your own.' });
    const b = req.body || {};
    const next = {
      name: (b.name !== undefined ? String(b.name).slice(0, 60) : row.name),
      message: (b.message !== undefined ? String(b.message).slice(0, 200) : row.message),
      song: (b.song !== undefined ? b.song : row.song),
    };
    const upd = await pool.query(
      `UPDATE ${table} SET name=$1, message=$2, song=$3 WHERE id=$4 RETURNING *`,
      [next.name, next.message, next.song, req.params.id]
    );
    res.json({ [key]: decorate(upd.rows[0], req.user) });
  });

  app.delete(`/api/${table}/:id`, requireAuth, async (req, res) => {
    const { rows } = await pool.query(`SELECT * FROM ${table} WHERE id=$1`, [req.params.id]);
    const row = rows[0];
    if (!row) return res.json({ ok: true });
    if (row.owner_id !== req.user.id && !req.user.isAdmin) {
      return res.status(403).json({ error: 'You can only remove your own.' });
    }
    await pool.query(`DELETE FROM ${table} WHERE id=$1`, [req.params.id]);
    res.json({ ok: true });
  });
}
editRoutes('trees', 'tree', ['name', 'message', 'song']);
editRoutes('stars', 'star', ['name', 'message', 'song']);

// ---- the wheel ("5 Days") ----
// A car is a feeling, not a person, so the same twelve cars hold everybody carrying the
// same thing. Reading is open to anyone; writing needs an account, the same as the forest,
// because a reply left under somebody's worst day has to be answerable to something.
// What is SHOWN is anonymous unless the writer chooses to sign it.

const MAX_NOTE = 1200;
const MAX_REPLY = 600;
const MAX_SONG = 160;

const wheelPublic = (row, me) => {
  const { author_id, ...rest } = row;
  return { ...rest, mine: !!(me && author_id && author_id === me.id) };
};

app.get('/api/wheel', async (req, res) => {
  const { rows } = await pool.query(
    `SELECT c.id, c.name, c.kind, c.seq, c.built_in,
            COUNT(n.id)::int AS notes,
            MAX(n.created_at)  AS latest
       FROM wheel_cars c
       LEFT JOIN wheel_notes n ON n.car_id = c.id
      GROUP BY c.id
      ORDER BY c.seq`
  );
  res.json({ cars: rows });
});

app.get('/api/wheel/:carId/notes', async (req, res) => {
  const me = currentUser(req);
  const { rows: notes } = await pool.query(
    `SELECT id, car_id, signed_as, body, song, author_id, created_at
       FROM wheel_notes WHERE car_id=$1 ORDER BY created_at DESC LIMIT 200`,
    [req.params.carId]
  );
  if (!notes.length) return res.json({ notes: [] });
  // one query for every reply in the car, then grouped in memory - a query per note
  // would be a dozen round trips for a car anyone actually writes in
  const { rows: replies } = await pool.query(
    `SELECT id, note_id, signed_as, body, song, author_id, created_at
       FROM wheel_replies WHERE note_id = ANY($1::int[]) ORDER BY created_at`,
    [notes.map((n) => n.id)]
  );
  const byNote = new Map();
  for (const r of replies) {
    if (!byNote.has(r.note_id)) byNote.set(r.note_id, []);
    byNote.get(r.note_id).push(wheelPublic(r, me));
  }
  res.json({
    notes: notes.map((n) => ({ ...wheelPublic(n, me), replies: byNote.get(n.id) || [] })),
  });
});

// Everything written today, in the order it was written. This is what the wheel carries
// up one car at a time during the nightly turn.
app.get('/api/wheel/today', async (req, res) => {
  const me = currentUser(req);
  const { rows } = await pool.query(
    `SELECT n.id, n.car_id, c.name AS car, n.signed_as, n.body, n.song, n.author_id, n.created_at
       FROM wheel_notes n JOIN wheel_cars c ON c.id = n.car_id
      WHERE n.created_at > now() - interval '24 hours'
      ORDER BY n.created_at`
  );
  res.json({ notes: rows.map((r) => wheelPublic(r, me)) });
});

app.get('/api/wheel/note/:id', async (req, res) => {
  const me = currentUser(req);
  const { rows } = await pool.query(
    `SELECT n.id, n.car_id, c.name AS car, n.signed_as, n.body, n.song, n.author_id, n.created_at
       FROM wheel_notes n JOIN wheel_cars c ON c.id = n.car_id
      WHERE n.id=$1`, [req.params.id]
  );
  if (!rows.length) return res.status(404).json({ error: 'That note is gone.' });
  res.json({ note: wheelPublic(rows[0], me) });
});

app.post('/api/wheel/notes', requireAuth, async (req, res) => {
  const b = req.body || {};
  const body = String(b.body || '').trim().slice(0, MAX_NOTE);
  const song = String(b.song || '').trim().slice(0, MAX_SONG);
  const signedAs = String(b.signedAs || '').trim().slice(0, 40) || null;
  if (!body) return res.status(400).json({ error: 'Write something first.' });

  let carId = +b.carId || 0;

  // Hanging a new car: what somebody is carrying had no name on the wheel yet. It goes
  // on the end rather than into the alternating run, so a new one can never drop two
  // heavy cars next to each other.
  const newCar = String(b.newCar || '').trim().slice(0, 40);
  if (!carId && newCar) {
    const dup = await pool.query('SELECT id FROM wheel_cars WHERE lower(name)=lower($1)', [newCar]);
    if (dup.rows.length) {
      carId = dup.rows[0].id;
    } else {
      const { rows: seqRows } = await pool.query('SELECT COALESCE(MAX(seq),-1)+1 AS next FROM wheel_cars');
      const { rows } = await pool.query(
        'INSERT INTO wheel_cars (name, kind, seq, built_in, owner_id) VALUES ($1,$2,$3,FALSE,$4) RETURNING id',
        [newCar, 'heavy', seqRows[0].next, req.user.id]
      );
      carId = rows[0].id;
    }
  }
  if (!carId) return res.status(400).json({ error: 'Pick a car, or name a new one.' });

  const car = await pool.query('SELECT id FROM wheel_cars WHERE id=$1', [carId]);
  if (!car.rows.length) return res.status(404).json({ error: 'No such car.' });

  const { rows } = await pool.query(
    `INSERT INTO wheel_notes (car_id, author_id, signed_as, body, song)
     VALUES ($1,$2,$3,$4,$5) RETURNING id, car_id, signed_as, body, song, author_id, created_at`,
    [carId, req.user.id, signedAs, body, song || null]
  );
  res.json({ note: { ...wheelPublic(rows[0], req.user), replies: [] } });
});

app.post('/api/wheel/notes/:id/replies', requireAuth, async (req, res) => {
  const b = req.body || {};
  const body = String(b.body || '').trim().slice(0, MAX_REPLY);
  const song = String(b.song || '').trim().slice(0, MAX_SONG);
  const signedAs = String(b.signedAs || '').trim().slice(0, 40) || null;
  // A song on its own is a complete reply here - sometimes there is nothing to say and
  // you just want to hand somebody something to listen to.
  if (!body && !song) return res.status(400).json({ error: 'Say something, or send a song.' });

  const note = await pool.query('SELECT id FROM wheel_notes WHERE id=$1', [req.params.id]);
  if (!note.rows.length) return res.status(404).json({ error: 'That note is gone.' });

  const { rows } = await pool.query(
    `INSERT INTO wheel_replies (note_id, author_id, signed_as, body, song)
     VALUES ($1,$2,$3,$4,$5) RETURNING id, note_id, signed_as, body, song, author_id, created_at`,
    [req.params.id, req.user.id, signedAs, body || null, song || null]
  );
  res.json({ reply: wheelPublic(rows[0], req.user) });
});

for (const [table, what] of [['wheel_notes', 'note'], ['wheel_replies', 'reply']]) {
  app.delete(`/api/${table.replace('_', '/')}/:id`, requireAuth, async (req, res) => {
    const { rows } = await pool.query(`SELECT author_id FROM ${table} WHERE id=$1`, [req.params.id]);
    if (!rows.length) return res.json({ ok: true });
    if (rows[0].author_id !== req.user.id && !req.user.isAdmin) {
      return res.status(403).json({ error: `You can only remove your own ${what}.` });
    }
    await pool.query(`DELETE FROM ${table} WHERE id=$1`, [req.params.id]);
    res.json({ ok: true });
  });
}

// One note, given its own address. A link pasted into a group has to arrive as
// something worth opening - the car it belongs to and the words themselves - or nobody
// taps it. The page itself is only a set of tags and a redirect; the wheel does the rest.
app.get('/wheel/:id', async (req, res) => {
  let row = null;
  if (dbReady) {
    try {
      const { rows } = await pool.query(
        `SELECT n.id, n.body, n.song, c.name AS car
           FROM wheel_notes n JOIN wheel_cars c ON c.id = n.car_id
          WHERE n.id=$1`, [req.params.id]
      );
      row = rows[0] || null;
    } catch (e) { console.error(e); }
  }
  const target = `/wheel.html?n=${encodeURIComponent(req.params.id)}`;
  const title = row ? `${row.car} — 5 Days at Banjo Spirits` : '5 Days — Banjo Spirits';
  // Kept short on purpose. A share is an invitation to come and sit with somebody,
  // not a way of republishing the whole of what they said.
  const excerpt = row
    ? String(row.body).replace(/\s+/g, ' ').slice(0, 180) + (row.body.length > 180 ? '…' : '')
    : 'A Ferris wheel at night. Every car carries something people are going through.';
  res.set('Content-Type', 'text/html; charset=utf-8').send(
`<!DOCTYPE html><html lang="en"><head><meta charset="UTF-8">
<title>${escHtml(title)}</title>
<meta name="description" content="${escHtml(excerpt)}">
<meta property="og:type" content="article">
<meta property="og:site_name" content="Banjo Spirits">
<meta property="og:title" content="${escHtml(title)}">
<meta property="og:description" content="${escHtml(excerpt)}">
<meta property="og:image" content="https://www.banjospirits.com/tour-poster.jpg">
<meta name="twitter:card" content="summary_large_image">
<meta http-equiv="refresh" content="0;url=${escHtml(target)}">
</head><body><p>Taking you to the wheel… <a href="${escHtml(target)}">continue</a></p>
<script>location.replace(${JSON.stringify(target)});</script></body></html>`);
});

// ---- the night book ----
// Everything on the wheel is drawn on a canvas, which means a search engine reads the
// whole page as blank. All those words and not one of them findable. So this page is
// rendered as plain HTML ON THE SERVER - if it were assembled in the browser like the
// wheel is, it would be just as invisible and there would be no point building it.
//
// A night runs from one eight o'clock to the next, in the ride's own timezone. Adding
// four hours before truncating shifts the 20:00 boundary onto midnight, so the grouping
// falls out of one expression and follows daylight saving without any help.
// ::text on purpose. node-postgres turns a bare `date` into a JS Date, which then gets
// re-read in the server's own timezone and lands on the wrong day; a plain 'YYYY-MM-DD'
// string cannot drift.
const NIGHT_BOUNDARY =
  "date_trunc('day', (n.created_at AT TIME ZONE 'America/New_York') + interval '4 hours')::date::text";

app.get(['/night-book', '/night-book.html'], async (req, res) => {
  let nights = [];
  if (dbReady) {
    try {
      const { rows } = await pool.query(
        `SELECT n.id, n.body, n.song, n.signed_as, n.created_at, c.name AS car,
                ${NIGHT_BOUNDARY} AS night
           FROM wheel_notes n JOIN wheel_cars c ON c.id = n.car_id
          WHERE n.created_at > now() - interval '60 days'
          ORDER BY night DESC, n.created_at`
      );
      const { rows: replies } = await pool.query(
        `SELECT r.note_id, r.body, r.song, r.signed_as
           FROM wheel_replies r
          WHERE r.note_id = ANY($1::int[]) ORDER BY r.created_at`,
        [rows.map((r) => r.id)]
      );
      const byNote = new Map();
      for (const r of replies) {
        if (!byNote.has(r.note_id)) byNote.set(r.note_id, []);
        byNote.get(r.note_id).push(r);
      }
      const grouped = new Map();
      for (const r of rows) {
        const key = String(r.night);
        if (!grouped.has(key)) grouped.set(key, []);
        grouped.get(key).push({ ...r, replies: byNote.get(r.id) || [] });
      }
      nights = [...grouped.entries()].map(([night, notes]) => ({ night, notes }));
    } catch (e) { console.error(e); }
  }

  const dateLabel = (iso) => new Date(iso + 'T12:00:00Z').toLocaleDateString('en-GB',
    { weekday: 'long', day: 'numeric', month: 'long' });
  const count = (n) => n === 1 ? 'one thing' : NUMBER_WORDS[n] || String(n) + ' things';
  const songBit = (sng) => sng
    ? `<a class="song" rel="nofollow" href="https://duckduckgo.com/?q=${encodeURIComponent(sng + ' song')}">&#9834; ${escHtml(sng)}</a>`
    : '';

  const body = nights.length ? nights.map((nt) => `
    <section>
      <h2>${escHtml(dateLabel(nt.night))}</h2>
      <p class="carried">The wheel carried ${escHtml(count(nt.notes.length))} up.</p>
      ${nt.notes.map((n) => `
        <article>
          <p class="car">${escHtml(n.car)}</p>
          <p class="said">${escHtml(n.body)}</p>
          ${songBit(n.song)}
          ${n.replies.length ? `<div class="back">${n.replies.map((r) => `
            <p>${r.body ? escHtml(r.body) : ''} ${songBit(r.song)}</p>`).join('')}</div>` : ''}
        </article>`).join('')}
    </section>`).join('')
    : '<p class="empty">The wheel has not carried anything up yet. Come back after eight.</p>';

  res.set('Content-Type', 'text/html; charset=utf-8').send(
`<!DOCTYPE html><html lang="en"><head><meta charset="UTF-8">
<meta name="viewport" content="width=device-width, initial-scale=1.0">
<title>The Night Book — 5 Days at Banjo Spirits</title>
<meta name="description" content="What the wheel carried up each night: what people are going through, in their own words, and the songs that helped.">
<link rel="canonical" href="https://www.banjospirits.com/night-book">
<meta property="og:site_name" content="Banjo Spirits">
<meta property="og:title" content="The Night Book — 5 Days at Banjo Spirits">
<meta property="og:description" content="What the wheel carried up each night, in people's own words.">
<meta property="og:image" content="https://www.banjospirits.com/tour-poster.jpg">
<style>
  *{box-sizing:border-box;margin:0;padding:0}
  body{background:#0a0718;color:#efe6ff;font-family:"Segoe UI",system-ui,sans-serif;
       line-height:1.7;padding:34px 20px 70px}
  main{max-width:660px;margin:0 auto}
  h1{font-size:26px;color:#ffeccd;margin-bottom:6px}
  .sub{opacity:.62;font-size:14px;margin-bottom:30px}
  .sub a{color:#c7b3ff}
  section{margin-bottom:38px}
  h2{font-size:17px;color:#ffdca8;border-bottom:1px solid #2a1f45;padding-bottom:7px}
  .carried{font-size:12.5px;opacity:.55;margin:6px 0 16px}
  article{border-left:2px solid #2e2350;padding:2px 0 2px 14px;margin-bottom:18px}
  .car{font-size:11.5px;text-transform:uppercase;letter-spacing:.08em;opacity:.5}
  /* somebody will paste a long URL or lean on one key; without this it runs off the page */
  .said{font-size:15px;margin:4px 0;white-space:pre-wrap;overflow-wrap:anywhere}
  .back p{overflow-wrap:anywhere}
  .song{overflow-wrap:anywhere}
  .song{display:inline-block;margin-top:6px;font-size:12.5px;color:#ffdca8;
        text-decoration:none;border-bottom:1px dotted #6b5794}
  .back{margin-top:9px;padding-left:12px;border-left:1px solid #251b42;font-size:13.5px;opacity:.8}
  .empty{opacity:.6}
  footer{max-width:660px;margin:44px auto 0;padding-top:16px;border-top:1px solid #2a1f45;
         font-size:12px;opacity:.6}
  footer a{color:#c7b3ff}
</style>
</head><body><main>
<h1>The Night Book</h1>
<p class="sub">Every night at eight the wheel turns and carries up whatever was written that
day. This is what it carried. <a href="/wheel.html">Go to the wheel</a>.</p>
${body}
</main>
<footer>
If you are at the end of it, please talk to someone tonight. In the US call or text
<b>988</b> — the Suicide &amp; Crisis Lifeline, free, 24 hours. Elsewhere:
<a href="https://findahelpline.com" rel="nofollow">findahelpline.com</a>.
</footer>
<script src="/portal.js" defer></script>
</body></html>`);
});
const NUMBER_WORDS = ['nothing','one thing','two things','three things','four things','five things',
  'six things','seven things','eight things','nine things','ten things','eleven things','twelve things'];

// ---- becoming the site owner ----
// Whoever runs the site needs to be able to take down something cruel, but there is no
// email to send a code to and environment variables have already proved too easy to mistype.
// So: on the first start with no owner, a one-time word is printed in the deploy log. The
// signed-in person who types it back becomes the owner. It works exactly once.
app.post('/api/claim-owner', requireAuth, async (req, res) => {
  const { rows } = await pool.query(`SELECT value FROM settings WHERE key='owner_code'`);
  if (!rows.length) return res.status(409).json({ error: 'This site already has an owner.' });
  const given = String((req.body || {}).code || '').trim().toLowerCase();
  if (!given || given !== rows[0].value) return res.status(403).json({ error: 'That code is not right.' });
  await pool.query('UPDATE users SET is_admin=TRUE WHERE id=$1', [req.user.id]);
  await pool.query(`DELETE FROM settings WHERE key='owner_code'`);
  console.log('Site owner claimed by user ' + req.user.id + '. The one-time code is now spent.');
  res.json({ ok: true });
});

// ---- a link for one lantern ----
// A search posted to a group disappears the same day. Given its own address, the lantern
// can be pasted anywhere and shows who is being looked for, so the people who post are
// also the people who bring others back. Crawlers read the tags; a person is sent on in.
// ---- the shelf of candles ----
// A candle is lit FOR one person and goes out on its own. The clock is the whole design:
// the shelf can only ever show what is alight, so it stays a shrine and never silts up
// into a warehouse. Nothing runs on a timer - a candle nobody re-lights simply stops
// being returned.
const BURN_DAYS = 5;
const CANDLE_SHELF = 12;          // how many the shelf holds. The count carries the rest.
// The folk colours, not the church ones. Each line says what the candle is FOR, never
// what it will DO - a memorial site that promises outcomes loses the trust it runs on.
// Black is deliberately absent: in that tradition it is protection, but in America it
// reads as hex work, and beside a white candle lit for somebody's mother it is the one
// colour that makes a person uneasy. Protection went to blue, peace stayed purple.
const CANDLE_COLOURS = {
  white:  'for remembrance',
  red:    'for love',
  green:  'for somebody getting back on their feet',
  pink:   'for a friend',
  purple: 'for peace',
  blue:   'for protection, and safe travel',
};

const readCandle = (b) => ({
  name:   String(b.name   || '').trim().slice(0, 60),
  words:  String(b.words  || '').trim().slice(0, 300),
  piece:  String(b.piece  || '').trim().slice(0, 80),
  lit_by: String(b.lit_by || '').trim().slice(0, 40),
  colour: CANDLE_COLOURS[String(b.colour || '').trim()] ? String(b.colour).trim() : 'white',
});

const publicCandle = (r) => ({
  id: r.id, name: r.name, words: r.words, colour: r.colour, piece: r.piece,
  lit_by: r.lit_by || r.owner || null,
  meaning: CANDLE_COLOURS[r.colour] || CANDLE_COLOURS.white,
  relit: r.relit,
  burning: new Date(r.burns_until) > new Date(),
  hours_left: Math.max(0, Math.round((new Date(r.burns_until) - Date.now()) / 3600000)),
  lit_at: r.created_at,
});

app.get('/api/candles', async (req, res) => {
  try {
    const { rows } = await pool.query(
      `SELECT c.*, u.display_name AS owner FROM candles c
         LEFT JOIN users u ON u.id = c.owner_id
        WHERE c.burns_until > now()
        ORDER BY c.created_at DESC LIMIT $1`, [CANDLE_SHELF]
    );
    const { rows: tally } = await pool.query(
      'SELECT COUNT(*)::int AS burning FROM candles WHERE burns_until > now()'
    );
    res.json({ candles: rows.map(publicCandle), burning: tally[0].burning, shelf: CANDLE_SHELF,
               colours: CANDLE_COLOURS, burn_days: BURN_DAYS });
  } catch (e) { console.error(e); res.status(500).json({ error: 'Something went wrong.' }); }
});

app.get('/api/candles/:id', async (req, res) => {
  try {
    const { rows } = await pool.query(
      `SELECT c.*, u.display_name AS owner FROM candles c
         LEFT JOIN users u ON u.id = c.owner_id WHERE c.id = $1`, [req.params.id]
    );
    if (!rows.length) return res.status(404).json({ error: 'That candle is not here.' });
    // the family's candles for the same person, first lit first
    const root = rows[0].family_id || rows[0].id;
    const { rows: fam } = await pool.query(
      `SELECT c.*, u.display_name AS owner FROM candles c LEFT JOIN users u ON u.id = c.owner_id
        WHERE c.id = $1 OR c.family_id = $1 ORDER BY c.created_at LIMIT 24`, [root]);
    res.json({ candle: publicCandle(rows[0]), family: fam.map(publicCandle) });
  } catch (e) { console.error(e); res.status(500).json({ error: 'Something went wrong.' }); }
});

// Signing in is NOT required. The person this feature exists for arrives on a link
// somebody sent them, in the middle of the worst week of their life, and being asked to
// make an account is exactly where they close the page. An account is kept when there
// is one, so the candle can still be found later.
app.post('/api/candles', async (req, res) => {
  const me = currentUser(req);
  const f = readCandle(req.body || {});
  if (!f.name) return res.status(400).json({ error: 'Please put in who the candle is for.' });
  const refusal = refuseContactDetail({ name: f.name, words: f.words, piece: f.piece });
  if (refusal) return res.status(400).json({ error: refusal });
  try {
    // lit "beside" another candle: it joins that family's row
    let family = null;
    const beside = parseInt((req.body || {}).beside, 10);
    if (beside > 0) {
      const { rows: b } = await pool.query('SELECT id, family_id FROM candles WHERE id=$1', [beside]);
      if (b.length) family = b[0].family_id || b[0].id;
    }
    const { rows } = await pool.query(
      `INSERT INTO candles (owner_id, lit_by, name, words, colour, piece, burns_until, family_id)
       VALUES ($1,$2,$3,$4,$5,$6, now() + ($7 || ' days')::interval, $8) RETURNING *`,
      [me ? me.id : null, f.lit_by || null, f.name, f.words || null, f.colour, f.piece || null, String(BURN_DAYS), family]
    );
    res.json({ candle: publicCandle(rows[0]) });
  } catch (e) { console.error(e); res.status(500).json({ error: 'Something went wrong.' }); }
});

// Anyone may re-light, not only whoever lit it first. That is the point: the brother who
// opens the link keeps his mother's candle going. Re-lighting starts the days again from
// now rather than adding to what is left, so a candle cannot be stacked up for ever.
app.post('/api/candles/:id/relight', async (req, res) => {
  try {
    const { rows } = await pool.query(
      `UPDATE candles SET burns_until = now() + ($2 || ' days')::interval, relit = relit + 1
        WHERE id = $1 RETURNING *`, [req.params.id, String(BURN_DAYS)]
    );
    if (!rows.length) return res.status(404).json({ error: 'That candle is not here.' });
    res.json({ candle: publicCandle(rows[0]) });
  } catch (e) { console.error(e); res.status(500).json({ error: 'Something went wrong.' }); }
});

const escHtml = (s) => String(s || '').replace(/[&<>"']/g, (c) =>
  ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));

// The link somebody sends. It does not land you on the shelf - it lands you on HER
// candle, with her name on it, and the flame still going. Server-rendered so the name
// and the words show up in the message preview before anybody has even tapped it.
app.get('/candle/:id', async (req, res) => {
  let row = null;
  if (dbReady) {
    try {
      const { rows } = await pool.query(
        'SELECT id,name,words,colour,piece FROM candles WHERE id=$1', [req.params.id]
      );
      row = rows[0] || null;
    } catch (e) { console.error(e); }
  }
  // ?b=1 is an invitation from family: the page offers to light one beside it
  const target = `/candles.html?c=${encodeURIComponent(req.params.id)}${req.query.b ? '&b=1' : ''}`;
  const meaning = row ? (CANDLE_COLOURS[row.colour] || CANDLE_COLOURS.white) : '';
  const title = row ? `A candle for ${row.name} — Banjo Spirits` : 'Light a candle — Banjo Spirits';
  const bits = row
    ? [`A ${row.colour} candle, ${meaning}.`, row.words, row.piece].filter(Boolean).join(' ')
    : 'Light a candle for someone you miss. It burns a few days, and anyone can light it again.';
  res.set('Content-Type', 'text/html; charset=utf-8').send(
`<!DOCTYPE html><html lang="en"><head><meta charset="UTF-8">
<title>${escHtml(title)}</title>
<meta name="description" content="${escHtml(bits).slice(0, 300)}">
<meta property="og:type" content="article">
<meta property="og:site_name" content="Banjo Spirits">
<meta property="og:title" content="${escHtml(title)}">
<meta property="og:description" content="${escHtml(bits).slice(0, 300)}">
<meta property="og:image" content="https://www.banjospirits.com/candle-card.jpg">
<meta name="twitter:card" content="summary_large_image">
<meta http-equiv="refresh" content="0;url=${escHtml(target)}">
</head><body><p>Taking you to the candle… <a href="${escHtml(target)}">continue</a></p>
<script>location.replace(${JSON.stringify(target)});</script></body></html>`);
});

app.get('/lantern/:id', async (req, res) => {
  let row = null;
  if (dbReady) {
    try {
      const { rows } = await pool.query(
        'SELECT id,name,relation,last_area,lost_year,note FROM lanterns WHERE id=$1', [req.params.id]
      );
      row = rows[0] || null;
    } catch (e) { console.error(e); }
  }
  const target = `/paper-valley.html?l=${encodeURIComponent(req.params.id)}`;
  const title = row ? `Looking for ${row.name} — Banjo Spirits` : 'Paper Valley — Banjo Spirits';
  const bits = row
    ? [row.relation && `${row.relation}.`, row.last_area && `Last known around ${row.last_area}.`,
       row.lost_year && `Out of contact since ${row.lost_year}.`, row.note].filter(Boolean).join(' ')
    : 'Paper Valley - a trail of lanterns for people searching for someone who is still out there.';
  res.set('Content-Type', 'text/html; charset=utf-8').send(
`<!DOCTYPE html><html lang="en"><head><meta charset="UTF-8">
<title>${escHtml(title)}</title>
<meta name="description" content="${escHtml(bits).slice(0, 300)}">
<meta property="og:type" content="article">
<meta property="og:site_name" content="Banjo Spirits">
<meta property="og:title" content="${escHtml(title)}">
<meta property="og:description" content="${escHtml(bits).slice(0, 300)}">
<meta property="og:image" content="https://banjospirits.com/tour-poster.jpg">
<meta name="twitter:card" content="summary_large_image">
<meta http-equiv="refresh" content="0;url=${escHtml(target)}">
</head><body><p>Taking you to the lantern… <a href="${escHtml(target)}">continue</a></p>
<script>location.replace(${JSON.stringify(target)});</script></body></html>`);
});

// ---- lights on the moon ----
// Lights for luck and wishes, kept apart from the candles. Each colour says what it is FOR,
// never what it will DO, same as the candles. Every light goes out at the next full moon,
// which keeps the moon from ever filling up - it starts empty again every month.
const MoonCalc = require('./moon-calc.js');
const MOON_COLOURS = {
  gold:     'for luck',
  red:      'for love',
  pink:     'for friendship',
  green:    'for a good harvest, and money',
  blue:     'for healing',
  silver:   'for safe travels, and protection',
  purple:   'for peace',
  orange:   'for courage, and strength',
  birthday: 'for a birthday',
};
const MOON_SHOWN = 40;            // how many the moon shows at once; the count carries the rest
const MOON_HIDE_AT = 3;           // reports from different phones before a light hides itself
const MOON_PER_IP_DAY = 10;       // a household shares one address, so this is looser than per phone

// Out at the end of the next full moon night. One left in the last few days before a full
// moon would barely be seen, so those carry on to the full moon after.
function moonLightsOut(now) {
  const from = new Date(now.getTime());
  const fulls = MoonCalc.phases(from, new Date(from.getTime() + 62 * 86400000))
    .filter((p) => p.angle === 180).map((p) => p.time);
  let out = new Date(fulls[0].getTime() + 12 * 3600000);
  if (out - now < 3 * 86400000 && fulls[1]) out = new Date(fulls[1].getTime() + 12 * 3600000);
  return out;
}

// Short and plain. The point is to keep the worst of it off a page people send their
// mothers, not to referee every word - the report button does the rest.
const MOON_BAD_WORDS = /\b(fuck\w*|shit|shits|shitty|cunt\w*|bitch\w*|whore\w*|slut\w*|dickheads?|cocksuckers?|pussy|assholes?|nigg\w*|fag|fags|faggots?|retards?|retarded|kikes?|spics|rape|raped|rapist|kill yourself|kys)\b/i;

const moonHash = (v) => require('crypto').createHash('sha256')
  .update(String(v) + '|moon|' + (signingSecret || '')).digest('hex').slice(0, 32);

const publicMoonLight = (r) => ({
  id: r.id, kind: r.kind, colour: r.colour, words: r.words, for_name: r.for_name,
  born_on: r.born_on ? new Date(r.born_on).toISOString().slice(0, 10) : null,
  x: r.x, y: r.y,
  meaning: MOON_COLOURS[r.colour] || MOON_COLOURS.gold,
  shining: new Date(r.shines_until) > new Date() && !r.hidden,
  shines_until: r.shines_until, placed_at: r.created_at,
});

app.get('/api/moon-lights', async (req, res) => {
  try {
    const { rows } = await pool.query(
      `SELECT * FROM moon_lights WHERE shines_until > now() AND NOT hidden
        ORDER BY created_at DESC LIMIT $1`, [MOON_SHOWN]);
    const { rows: tally } = await pool.query(
      'SELECT COUNT(*)::int AS n FROM moon_lights WHERE shines_until > now() AND NOT hidden');
    res.json({ lights: rows.map(publicMoonLight), shining: tally[0].n, shown: MOON_SHOWN,
               colours: MOON_COLOURS, lights_out: moonLightsOut(new Date()) });
  } catch (e) { console.error(e); res.status(500).json({ error: 'Something went wrong.' }); }
});

app.get('/api/moon-lights/:id', async (req, res) => {
  if (!/^\d+$/.test(req.params.id)) return res.status(404).json({ error: 'That light is not here.' });
  try {
    const { rows } = await pool.query('SELECT * FROM moon_lights WHERE id=$1', [req.params.id]);
    if (!rows.length) return res.status(404).json({ error: 'That light is not here.' });
    if (rows[0].hidden) return res.json({ light: { id: rows[0].id, shining: false } });   // reported dark: nothing of it is shown
    res.json({ light: publicMoonLight(rows[0]) });
  } catch (e) { console.error(e); res.status(500).json({ error: 'Something went wrong.' }); }
});

app.post('/api/moon-lights', async (req, res) => {
  const b = req.body || {};
  const kind = b.kind === 'birthday' ? 'birthday' : 'light';
  const colour = kind === 'birthday' ? 'birthday'
    : (MOON_COLOURS[String(b.colour || '')] && b.colour !== 'birthday' ? String(b.colour) : 'gold');
  const words = String(b.words || '').trim().slice(0, 60);
  const forName = String(b.for_name || '').trim().slice(0, 40);
  let x = +b.x, y = +b.y;
  if (!isFinite(x) || !isFinite(y)) return res.status(400).json({ error: 'Tap a spot on the moon first.' });
  const r = Math.hypot(x, y);
  if (r > 0.92) { x = x / r * 0.92; y = y / r * 0.92; }          // keep it on the face, off the rim
  let bornOn = null;
  if (kind === 'birthday' && /^\d{4}-\d{2}-\d{2}$/.test(String(b.born_on || ''))) {
    const d = new Date(b.born_on + 'T12:00:00Z');
    if (!isNaN(d) && d.getUTCFullYear() > 1850 && d < new Date()) bornOn = String(b.born_on);
  }
  if (kind === 'birthday' && !forName) return res.status(400).json({ error: 'Please put in whose birthday it is.' });
  if (kind === 'light' && !words) return res.status(400).json({ error: 'Please put in a first name or a short wish.' });
  const refusal = refuseContactDetail({ words, forName });
  if (refusal) return res.status(400).json({ error: refusal });
  if (MOON_BAD_WORDS.test(words + ' ' + forName)) return res.status(400).json({ error: 'Please keep it kind - people send these to their families.' });
  const device = String(b.device || '').slice(0, 80);
  if (device.length < 8) return res.status(400).json({ error: 'Please reload the page and try again.' });
  const deviceHash = moonHash('d:' + device), ipHash = moonHash('i:' + (req.ip || ''));
  try {
    const { rows: mine } = await pool.query(
      `SELECT COUNT(*) FILTER (WHERE device_hash=$1 AND kind=$3)::int AS phone, COUNT(*) FILTER (WHERE ip_hash=$2)::int AS home
         FROM moon_lights WHERE created_at > now() - interval '20 hours'`, [deviceHash, ipHash, kind]);
    // a light and a birthday candle are different errands, so a phone may leave one of each a night
    if (mine[0].phone >= 1) return res.status(429).json({ error: kind === 'birthday'
      ? 'One birthday candle a night from each phone. Come back tomorrow night for another.'
      : 'One light a night from each phone. Come back tomorrow night and leave another.' });
    if (mine[0].home >= MOON_PER_IP_DAY) return res.status(429).json({ error: 'A lot of lights have come from here today. Come back tomorrow night.' });
    const { rows } = await pool.query(
      `INSERT INTO moon_lights (kind, colour, words, for_name, born_on, x, y, device_hash, ip_hash, shines_until)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10) RETURNING *`,
      [kind, colour, words || null, forName || null, bornOn, x, y, deviceHash, ipHash, moonLightsOut(new Date())]);
    res.json({ light: publicMoonLight(rows[0]) });
  } catch (e) { console.error(e); res.status(500).json({ error: 'Something went wrong.' }); }
});

// Three different phones and it goes dark on its own, owner or no owner. Once the owner
// has looked at one and kept it, reports stop counting against it.
app.post('/api/moon-lights/:id/report', async (req, res) => {
  if (!/^\d+$/.test(req.params.id)) return res.json({ ok: true });
  const device = String((req.body || {}).device || '').slice(0, 80);
  if (device.length < 8) return res.json({ ok: true });
  try {
    const ins = await pool.query(
      `INSERT INTO moon_light_reports (light_id, device_hash) SELECT id, $2 FROM moon_lights WHERE id=$1
       ON CONFLICT DO NOTHING`, [req.params.id, moonHash('d:' + device)]);
    if (ins.rowCount) {
      await pool.query(
        `UPDATE moon_lights SET reports = reports + 1,
                hidden = hidden OR (NOT kept AND reports + 1 >= $2) WHERE id=$1`, [req.params.id, MOON_HIDE_AT]);
    }
    res.json({ ok: true });
  } catch (e) { console.error(e); res.status(500).json({ error: 'Something went wrong.' }); }
});

app.get('/api/moon-lights-reported', requireAuth, async (req, res) => {
  if (!req.user.isAdmin) return res.status(403).json({ error: 'Owner only.' });
  const { rows } = await pool.query(
    `SELECT * FROM moon_lights WHERE reports > 0 AND NOT kept AND shines_until > now()
      ORDER BY hidden DESC, reports DESC, created_at DESC LIMIT 100`);
  res.json({ lights: rows.map((r) => ({ ...publicMoonLight(r), reports: r.reports, hidden: r.hidden })) });
});

app.post('/api/moon-lights/:id/keep', requireAuth, async (req, res) => {
  if (!req.user.isAdmin) return res.status(403).json({ error: 'Owner only.' });
  await pool.query('UPDATE moon_lights SET kept=TRUE, hidden=FALSE WHERE id=$1', [req.params.id]);
  res.json({ ok: true });
});

app.delete('/api/moon-lights/:id', requireAuth, async (req, res) => {
  if (!req.user.isAdmin) return res.status(403).json({ error: 'Owner only.' });
  await pool.query('DELETE FROM moon_lights WHERE id=$1', [req.params.id]);
  res.json({ ok: true });
});

// The link somebody sends: server-rendered so the wish shows in the message preview.
app.get('/moon-light/:id', async (req, res) => {
  let row = null;
  if (dbReady && /^\d+$/.test(req.params.id)) {
    try {
      const { rows } = await pool.query('SELECT * FROM moon_lights WHERE id=$1 AND NOT hidden', [req.params.id]);
      row = rows[0] || null;
    } catch (e) { console.error(e); }
  }
  const target = `/moon.html?light=${encodeURIComponent(req.params.id)}${req.query.b ? '&b=1' : ''}#lights`;
  const title = !row ? 'Lights on the moon — Banjo Spirits'
    : row.kind === 'birthday' ? `A birthday candle on the moon for ${row.for_name}`
    : 'Someone left a light on the moon for you';
  const bits = !row ? 'Leave a light on the moon for luck. Every light shines until the next full moon.'
    : row.kind === 'birthday' ? ['Happy birthday, ' + row.for_name + '.', row.words].filter(Boolean).join(' ')
    : [`A ${row.colour} light, ${MOON_COLOURS[row.colour] || ''}.`, row.words ? `"${row.words}"` : ''].filter(Boolean).join(' ');
  res.set('Content-Type', 'text/html; charset=utf-8').send(
`<!DOCTYPE html><html lang="en"><head><meta charset="UTF-8">
<title>${escHtml(title)}</title>
<meta name="robots" content="noindex">
<meta name="description" content="${escHtml(bits).slice(0, 300)}">
<meta property="og:type" content="article">
<meta property="og:site_name" content="Banjo Spirits">
<meta property="og:title" content="${escHtml(title)}">
<meta property="og:description" content="${escHtml(bits).slice(0, 300)}">
<meta property="og:image" content="https://www.banjospirits.com/moon-face.jpg">
<meta name="twitter:card" content="summary_large_image">
<meta http-equiv="refresh" content="0;url=${escHtml(target)}">
</head><body><p>Taking you to the moon… <a href="${escHtml(target)}">continue</a></p>
<script>location.replace(${JSON.stringify(target)});</script></body></html>`);
});

// ---- the Moon Book: a letter before every full moon (see moon-book.js) ----
const moonBook = require('./moon-book.js')(app, {
  pool, isReady: () => dbReady, requireAuth, hashIp: (ip) => moonHash('i:' + ip),
});

// ---- the front windows: readable pages beside the 3D places (front-windows.js) ----
require('./front-windows')(app, pool, () => dbReady);

// ---- static site (same HTML the Pages preview serves) ----
// A page fetched ahead of a portal is only worth fetching if the browser is allowed to
// keep it: with no lifetime at all it has to come back and ask again on the way in, which
// is the round trip the whole thing was meant to avoid. A minute is long enough to cover
// the walk from one place to another and short enough that a deploy is visible almost at
// once. Only the HTML - the scripts keep asking every time, so a fix to them is never
// sitting stale in somebody's browser.
// Addresses Google guessed from pieces of the pages' code (it reported them as "not found").
// Each one is sent, permanently, to the real page a visitor would have wanted.
const GUESSED = {
  '/candle': '/candles.html', '/candle/': '/candles.html', '/candles/': '/candles.html',
  '/wheel/': '/wheel.html', '/notes': '/wheel.html', '/replies': '/wheel.html',
  '/moon-light': '/moon.html#lights', '/moon-light/': '/moon.html#lights',
  '/moon-lights': '/moon.html#lights', '/moon-lights/': '/moon.html#lights',
};
app.get(Object.keys(GUESSED), (req, res) => res.redirect(301, GUESSED[req.path]));

// The church films page shares its name with the folder its videos live in, and the
// static server would send /still-standing to the folder (and a 404). Answer it here first.
app.get(['/still-standing', '/still-standing/'], (req, res) => {
  if (req.path.endsWith('/')) return res.redirect(301, '/still-standing');
  res.setHeader('Cache-Control', 'public, max-age=60');
  res.sendFile(path.join(__dirname, 'still-standing.html'));
});

app.use(express.static(path.join(__dirname), {
  extensions: ['html'],
  setHeaders: (res, filePath) => {
    if (filePath.endsWith('.html')) res.setHeader('Cache-Control', 'public, max-age=60');
  },
}));

app.listen(PORT, () => console.log(`Banjo Spirits running on :${PORT}`));

// Two rows were left in the database while it was being tested, and they have been
// sitting in the forest and the sky ever since where every visitor could read them.
// They are matched on the id AND on the exact name they were given, so this cannot
// take down anything a real person planted, and once they are gone it does nothing.
async function removeTestRows() {
  const leftovers = [
    ['trees', 1, 'TEST tree - delete me'],
    ['stars', 1, 'TEST star - delete me'],
  ];
  for (const [table, id, name] of leftovers) {
    try {
      const r = await pool.query(`DELETE FROM ${table} WHERE id=$1 AND name=$2`, [id, name]);
      if (r.rowCount) console.log(`Removed the leftover test row from ${table}.`);
    } catch (e) {
      console.warn(`Could not remove the test row from ${table}: ${e.message}`);
    }
  }
}

// Keep trying: the database is often attached minutes after the first deploy.
function connect() {
  migrate()
    .then(() => moonBook.migrate())
    .then(async () => {
      if (!signingSecret) {
        signingSecret = await getOrCreateSigningSecret();
        secretSource = 'database';
      }
      dbReady = true;
      console.log('Database connected - accounts and shared dedications are live.');
      console.log('Session key source: ' + secretSource);
      await removeTestRows();
      const code = await ensureOwnerCode();
      if (code) {
        console.log('');
        console.log('  This site has no owner yet.');
        console.log('  Sign in on the site, open /owner.html and enter:  ' + code);
        console.log('  That makes you the owner and the code stops working.');
        console.log('');
      }
    })
    .catch((e) => {
      console.warn('No database yet, running in demo mode. Retrying in 30s. (' + e.message + ')');
      setTimeout(connect, 30000);
    });
}
connect();
