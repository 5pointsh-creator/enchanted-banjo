const { Pool } = require('pg');

// Railway provides DATABASE_URL in production. Locally we fall back to the dev cluster.
const connectionString =
  process.env.DATABASE_URL ||
  'postgres://bs_dev@127.0.0.1:55432/banjospirits';

const pool = new Pool({
  connectionString,
  // Railway Postgres needs SSL; local dev does not.
  ssl: process.env.DATABASE_URL && !/localhost|127\.0\.0\.1/.test(process.env.DATABASE_URL)
    ? { rejectUnauthorized: false }
    : false,
});

async function migrate() {
  await pool.query(`
    CREATE TABLE IF NOT EXISTS users (
      id            SERIAL PRIMARY KEY,
      email         TEXT UNIQUE NOT NULL,
      password_hash TEXT NOT NULL,
      display_name  TEXT,
      created_at    TIMESTAMPTZ NOT NULL DEFAULT now()
    );
    CREATE TABLE IF NOT EXISTS trees (
      id         SERIAL PRIMARY KEY,
      owner_id   INTEGER REFERENCES users(id) ON DELETE SET NULL,
      x          REAL NOT NULL,
      z          REAL NOT NULL,
      name       TEXT,
      message    TEXT,
      color      TEXT,
      tier       TEXT,
      adopt      BOOLEAN DEFAULT FALSE,
      song       TEXT,
      created_at TIMESTAMPTZ NOT NULL DEFAULT now()
    );
    CREATE TABLE IF NOT EXISTS stars (
      id         SERIAL PRIMARY KEY,
      owner_id   INTEGER REFERENCES users(id) ON DELETE SET NULL,
      dx         REAL NOT NULL,
      dy         REAL NOT NULL,
      dz         REAL NOT NULL,
      name       TEXT,
      message    TEXT,
      tier       TEXT,
      song       TEXT,
      created_at TIMESTAMPTZ NOT NULL DEFAULT now()
    );
  `);
  // keeps older databases in step with the melody feature
  await pool.query(`
    ALTER TABLE trees ADD COLUMN IF NOT EXISTS song TEXT;
    ALTER TABLE stars ADD COLUMN IF NOT EXISTS song TEXT;
  `);
  // Paper Valley: people looking for someone who is still alive.
  // There is no x/z here on purpose. Lanterns are never scattered - each one takes the
  // next place along the trail, so the walk is always lit and the trail grows outwards
  // as people arrive. seq decides where it stands, and the world works it out from that.
  await pool.query(`
    CREATE TABLE IF NOT EXISTS lanterns (
      id           SERIAL PRIMARY KEY,
      owner_id     INTEGER REFERENCES users(id) ON DELETE SET NULL,
      seq          INTEGER NOT NULL,
      name         TEXT,
      relation     TEXT,
      age_now      TEXT,
      last_area    TEXT,
      lost_year    TEXT,
      note         TEXT,
      status       TEXT NOT NULL DEFAULT 'looking',
      confirmed_at TIMESTAMPTZ NOT NULL DEFAULT now(),
      created_at   TIMESTAMPTZ NOT NULL DEFAULT now()
    );
    CREATE UNIQUE INDEX IF NOT EXISTS lanterns_seq_idx ON lanterns (seq);
  `);
  // What somebody walking past knows, said out loud beside the lantern. Public, because
  // half of what helps a search is other people's half-memories arguing with each other.
  await pool.query(`
    CREATE TABLE IF NOT EXISTS lantern_comments (
      id         SERIAL PRIMARY KEY,
      lantern_id INTEGER NOT NULL REFERENCES lanterns(id) ON DELETE CASCADE,
      author_id  INTEGER REFERENCES users(id) ON DELETE SET NULL,
      body       TEXT NOT NULL,
      created_at TIMESTAMPTZ NOT NULL DEFAULT now()
    );
    CREATE INDEX IF NOT EXISTS lantern_comments_lantern_idx ON lantern_comments (lantern_id);
  `);
  // ---- the wheel ("5 Days") ----
  // A car is a FEELING, not a person: twelve of them, and everybody carrying the same
  // thing rides in the same car. That is what keeps the wheel finite while the notes
  // inside it are not - a wheel with one car per person would need a thousand cars.
  // Cars live in the database rather than in the page because riders can hang a new one
  // when nothing on the wheel fits what they are carrying.
  await pool.query(`
    CREATE TABLE IF NOT EXISTS wheel_cars (
      id         SERIAL PRIMARY KEY,
      name       TEXT NOT NULL,
      kind       TEXT NOT NULL DEFAULT 'heavy',
      seq        INTEGER NOT NULL,
      built_in   BOOLEAN NOT NULL DEFAULT FALSE,
      owner_id   INTEGER REFERENCES users(id) ON DELETE SET NULL,
      created_at TIMESTAMPTZ NOT NULL DEFAULT now()
    );
    CREATE UNIQUE INDEX IF NOT EXISTS wheel_cars_seq_idx ON wheel_cars (seq);
  `);
  // Written anonymously by default. On this subject people write the truth or they write
  // nothing, so the display name is optional and stored separately from the account.
  // `song` is the song that helped, kept as plain text - never an embedded player.
  await pool.query(`
    CREATE TABLE IF NOT EXISTS wheel_notes (
      id         SERIAL PRIMARY KEY,
      car_id     INTEGER NOT NULL REFERENCES wheel_cars(id) ON DELETE CASCADE,
      author_id  INTEGER REFERENCES users(id) ON DELETE SET NULL,
      signed_as  TEXT,
      body       TEXT NOT NULL,
      song       TEXT,
      created_at TIMESTAMPTZ NOT NULL DEFAULT now()
    );
    CREATE INDEX IF NOT EXISTS wheel_notes_car_idx ON wheel_notes (car_id);
    CREATE INDEX IF NOT EXISTS wheel_notes_day_idx ON wheel_notes (created_at);
  `);
  // A reply can carry a song back. That is the whole point of replies here: somebody
  // writes that they are at the bottom, and a stranger sends them something to listen to.
  await pool.query(`
    CREATE TABLE IF NOT EXISTS wheel_replies (
      id         SERIAL PRIMARY KEY,
      note_id    INTEGER NOT NULL REFERENCES wheel_notes(id) ON DELETE CASCADE,
      author_id  INTEGER REFERENCES users(id) ON DELETE SET NULL,
      signed_as  TEXT,
      body       TEXT,
      song       TEXT,
      created_at TIMESTAMPTZ NOT NULL DEFAULT now()
    );
    CREATE INDEX IF NOT EXISTS wheel_replies_note_idx ON wheel_replies (note_id);
  `);

  // And what they would rather not say in public. This is what replaces posting your own
  // social media on a page anyone can read: the message comes here, and only the person
  // searching sees it. They decide afterwards whether to hand over anything else.
  await pool.query(`
    CREATE TABLE IF NOT EXISTS lantern_tips (
      id         SERIAL PRIMARY KEY,
      lantern_id INTEGER NOT NULL REFERENCES lanterns(id) ON DELETE CASCADE,
      author_id  INTEGER REFERENCES users(id) ON DELETE SET NULL,
      body       TEXT NOT NULL,
      contact    TEXT,
      read_at    TIMESTAMPTZ,
      created_at TIMESTAMPTZ NOT NULL DEFAULT now()
    );
    CREATE INDEX IF NOT EXISTS lantern_tips_lantern_idx ON lantern_tips (lantern_id);
  `);
  // When a search actually ends well. Kept apart from the lantern so the story survives
  // even after the lantern itself is taken down.
  await pool.query(`
    ALTER TABLE lanterns ADD COLUMN IF NOT EXISTS found_at TIMESTAMPTZ;
    ALTER TABLE lanterns ADD COLUMN IF NOT EXISTS found_note TEXT;
    ALTER TABLE lanterns ADD COLUMN IF NOT EXISTS findable BOOLEAN NOT NULL DEFAULT FALSE;
  `);
  // The campfire: what people have learned about searching, left for whoever comes next.
  await pool.query(`
    CREATE TABLE IF NOT EXISTS campfire_notes (
      id         SERIAL PRIMARY KEY,
      fire       TEXT NOT NULL DEFAULT 'general',
      author_id  INTEGER REFERENCES users(id) ON DELETE SET NULL,
      body       TEXT NOT NULL,
      created_at TIMESTAMPTZ NOT NULL DEFAULT now()
    );
  `);
  // Somebody who is not lost - who left, and does not want finding - must be able to say
  // so without needing an account. The request lands here and the site owner sees it.
  await pool.query(`
    CREATE TABLE IF NOT EXISTS takedowns (
      id         SERIAL PRIMARY KEY,
      lantern_id INTEGER REFERENCES lanterns(id) ON DELETE CASCADE,
      reason     TEXT,
      resolved   BOOLEAN NOT NULL DEFAULT FALSE,
      created_at TIMESTAMPTZ NOT NULL DEFAULT now()
    );
  `);
  // somewhere durable to keep the session signing key, so it survives a redeploy
  await pool.query(`
    CREATE TABLE IF NOT EXISTS settings (
      key   TEXT PRIMARY KEY,
      value TEXT NOT NULL
    );
  `);
  // ---- the shelf of candles ----
  // A candle is for ONE person and it goes out on its own after a few days, which is what
  // keeps the shelf a shrine instead of a warehouse: it can only ever show what is alight
  // now. `burns_until` rather than a lit/out flag, so nothing has to run on a timer to put
  // them out - the clock does it, and a candle nobody re-lights simply stops being listed.
  // `piece` is the one optional object named in WORDS ("a St Christopher, for a man who
  // drove for a living"). Nothing is ever hung on anything.
  await pool.query(`
    CREATE TABLE IF NOT EXISTS candles (
      id          SERIAL PRIMARY KEY,
      owner_id    INTEGER REFERENCES users(id) ON DELETE SET NULL,
      lit_by      TEXT,
      name        TEXT NOT NULL,
      words       TEXT,
      colour      TEXT NOT NULL DEFAULT 'white',
      piece       TEXT,
      relit       INTEGER NOT NULL DEFAULT 0,
      burns_until TIMESTAMPTZ NOT NULL,
      created_at  TIMESTAMPTZ NOT NULL DEFAULT now()
    );
    CREATE INDEX IF NOT EXISTS candles_burning_idx ON candles (burns_until DESC);
  `);
  // A family's candles for one person stand together: a candle lit "beside" another keeps
  // the id of the first one lit, so the whole row can be shown side by side.
  await pool.query(`
    ALTER TABLE candles ADD COLUMN IF NOT EXISTS family_id INTEGER;
    CREATE INDEX IF NOT EXISTS candles_family_idx ON candles (family_id);
  `);

  // ---- lights on the moon ----
  // For luck, not for mourning - the candles stay the place for that. Every light goes out
  // at the next full moon (`shines_until`), so the moon wipes itself clean once a month and
  // nobody ever has to tidy it. x and y are where it sits on the moon's face, -1..1 across
  // the disc. A birthday candle is the same row with kind 'birthday', whose birthday it is,
  // and optionally the date they were born, so its page can show the moon from that night.
  // Phones are only ever kept as a hash, and only to stop one phone filling the moon.
  await pool.query(`
    CREATE TABLE IF NOT EXISTS moon_lights (
      id           SERIAL PRIMARY KEY,
      kind         TEXT NOT NULL DEFAULT 'light',
      colour       TEXT NOT NULL DEFAULT 'gold',
      words        TEXT,
      for_name     TEXT,
      born_on      DATE,
      x            REAL NOT NULL,
      y            REAL NOT NULL,
      device_hash  TEXT,
      ip_hash      TEXT,
      reports      INTEGER NOT NULL DEFAULT 0,
      hidden       BOOLEAN NOT NULL DEFAULT FALSE,
      kept         BOOLEAN NOT NULL DEFAULT FALSE,
      shines_until TIMESTAMPTZ NOT NULL,
      created_at   TIMESTAMPTZ NOT NULL DEFAULT now()
    );
    CREATE INDEX IF NOT EXISTS moon_lights_shining_idx ON moon_lights (shines_until DESC);
    CREATE TABLE IF NOT EXISTS moon_light_reports (
      light_id    INTEGER REFERENCES moon_lights(id) ON DELETE CASCADE,
      device_hash TEXT NOT NULL,
      created_at  TIMESTAMPTZ NOT NULL DEFAULT now(),
      PRIMARY KEY (light_id, device_hash)
    );
  `);

  // whoever runs the site can take down something cruel; nobody else can
  await pool.query(`ALTER TABLE users ADD COLUMN IF NOT EXISTS is_admin BOOLEAN NOT NULL DEFAULT FALSE;`);

  await seedWheelCars();
}

// The twelve the wheel opens with, hung heavy, light, heavy, light. The order is the
// design: however long somebody watches, two hard cars can never crest together, because
// there is always an easier one between them. Riders can hang more, so this only ever
// runs when the wheel is empty.
const OPENING_CARS = [
  ['Lonely',                     'heavy'],
  ['Songs That Got Me Through',  'light'],
  ['Hate My Job',                'heavy'],
  ['Something Good Happened',    'light'],
  ['Not Enough Money',           'heavy'],
  ['What I\u2019m Listening To','light'],
  ['Worn Out',                   'heavy'],
  ['Somebody Was Kind To Me',    'light'],
  ['Missing Someone',            'heavy'],
  ['Starting Over',              'heavy'],
  ['Scared About What\u2019s Coming', 'heavy'],
  ['Not Well',                   'heavy'],
];
async function seedWheelCars(){
  const { rows } = await pool.query('SELECT COUNT(*)::int AS n FROM wheel_cars');
  if (rows[0].n > 0) return;
  for (let i = 0; i < OPENING_CARS.length; i++) {
    await pool.query(
      'INSERT INTO wheel_cars (name, kind, seq, built_in) VALUES ($1,$2,$3,TRUE)',
      [OPENING_CARS[i][0], OPENING_CARS[i][1], i]
    );
  }
}

// Printed in the deploy log on the first start only, and only while nobody owns the site
// yet. Three plain words, because it gets read off one phone screen and typed into another.
const WORDS = ['banjo','forest','star','river','lantern','willow','ember','meadow','hollow',
               'thistle','harbour','clover','autumn','birch','quiet','amber','heather','moss'];
async function ensureOwnerCode() {
  const { rows: admins } = await pool.query('SELECT 1 FROM users WHERE is_admin LIMIT 1');
  if (admins.length) { await pool.query(`DELETE FROM settings WHERE key='owner_code'`); return null; }
  const existing = await pool.query(`SELECT value FROM settings WHERE key='owner_code'`);
  if (existing.rows.length) return existing.rows[0].value;
  const crypto = require('crypto');
  const pick = () => WORDS[crypto.randomInt(WORDS.length)];
  const code = `${pick()}-${pick()}-${pick()}`;
  await pool.query(`INSERT INTO settings (key,value) VALUES ('owner_code',$1)
                    ON CONFLICT (key) DO NOTHING`, [code]);
  const { rows } = await pool.query(`SELECT value FROM settings WHERE key='owner_code'`);
  return rows[0].value;
}

// The signing key decides whether people stay signed in. Held in the database so a
// redeploy cannot change it: generated once, then read back every time after that.
// ON CONFLICT DO NOTHING means two containers starting at once still agree on one key.
async function getOrCreateSigningSecret() {
  const fresh = require('crypto').randomBytes(32).toString('hex');
  await pool.query(
    `INSERT INTO settings (key, value) VALUES ('jwt_secret', $1) ON CONFLICT (key) DO NOTHING`,
    [fresh]
  );
  const { rows } = await pool.query(`SELECT value FROM settings WHERE key='jwt_secret'`);
  return rows[0].value;
}

module.exports = { pool, migrate, getOrCreateSigningSecret, ensureOwnerCode };
