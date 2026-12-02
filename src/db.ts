import Database from 'better-sqlite3';

export type DB = Database.Database;

// Money: menu prices and order totals are whole rupees; anything sent to or from Razorpay is *_paise.
export function openDb(file: string): DB {
  const db = new Database(file);
  db.pragma('journal_mode = WAL');
  db.pragma('foreign_keys = ON');
  db.pragma('busy_timeout = 5000');
  db.exec(`
    CREATE TABLE IF NOT EXISTS shops (
      id INTEGER PRIMARY KEY,
      slug TEXT NOT NULL UNIQUE,
      name TEXT NOT NULL,
      owner_phone TEXT NOT NULL,
      status TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active','paused','killed')),
      open_hours TEXT NOT NULL DEFAULT '11:00-23:00',
      prep_presets TEXT NOT NULL DEFAULT '[5,10,15]',
      default_prep_min INTEGER NOT NULL DEFAULT 15 CHECK (default_prep_min BETWEEN 1 AND 120),
      busy_extra_min INTEGER NOT NULL DEFAULT 0 CHECK (busy_extra_min BETWEEN 0 AND 120),
      slot_minutes INTEGER NOT NULL DEFAULT 10 CHECK (slot_minutes IN (5,10,15,20,30,60)),
      slot_capacity INTEGER NOT NULL DEFAULT 6 CHECK (slot_capacity >= 0),
      sort INTEGER NOT NULL DEFAULT 0,
      -- RushMeal's fee: none, a % of each sale (basis points, 500 = 5%), or a flat monthly amount in rupees.
      -- Nothing is charged before fee_free_until (IST yyyy-mm-dd; null = no free period).
      fee_mode TEXT NOT NULL DEFAULT 'none' CHECK (fee_mode IN ('none','percent','monthly')),
      fee_percent_bps INTEGER NOT NULL DEFAULT 0 CHECK (fee_percent_bps BETWEEN 0 AND 5000),
      fee_monthly INTEGER NOT NULL DEFAULT 0 CHECK (fee_monthly >= 0),
      fee_free_until TEXT,
      gateway_fee_payer TEXT NOT NULL DEFAULT 'rushmeal' CHECK (gateway_fee_payer IN ('rushmeal','shop')),
      payout_details TEXT NOT NULL DEFAULT '', -- UPI id or bank account, for the payouts CSV
      pickup_enabled INTEGER NOT NULL DEFAULT 1,
      delivery_enabled INTEGER NOT NULL DEFAULT 0,
      delivery_fee INTEGER NOT NULL DEFAULT 0 CHECK (delivery_fee BETWEEN 0 AND 500), -- rupees, free by default
      delivery_area TEXT NOT NULL DEFAULT '',     -- shown to students, e.g. "Boys hostels BH1-BH8"
      delivery_blocks TEXT NOT NULL DEFAULT '[]', -- JSON list of blocks; empty = any 1-3 letters/digits
      created_at INTEGER NOT NULL
    );
    -- Category id is its path ("indian.combo_meals"); the parent is the id minus its last part.
    CREATE TABLE IF NOT EXISTS menu_categories (
      shop_id INTEGER NOT NULL REFERENCES shops(id),
      id TEXT NOT NULL,
      title TEXT NOT NULL,
      sort INTEGER NOT NULL,
      PRIMARY KEY (shop_id, id)
    );
    CREATE TABLE IF NOT EXISTS menu_items (
      shop_id INTEGER NOT NULL REFERENCES shops(id),
      id TEXT NOT NULL,
      category_id TEXT NOT NULL,
      name TEXT NOT NULL,
      price TEXT NOT NULL,         -- JSON: rupees, or {"regular":150,"family":250}
      choices TEXT,                -- JSON array or null
      available INTEGER NOT NULL DEFAULT 1,
      image TEXT,
      sort INTEGER NOT NULL,
      PRIMARY KEY (shop_id, id)
    );
    CREATE TABLE IF NOT EXISTS students (
      phone TEXT PRIMARY KEY,
      name TEXT,
      last_inbound_at INTEGER,
      block TEXT,                 -- last delivery address, offered next time
      room INTEGER,
      session TEXT NOT NULL DEFAULT '{}'
    );
    CREATE TABLE IF NOT EXISTS orders (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      number TEXT UNIQUE,
      shop_id INTEGER NOT NULL REFERENCES shops(id),
      phone TEXT NOT NULL,
      name TEXT NOT NULL,
      type TEXT NOT NULL DEFAULT 'pickup' CHECK (type IN ('pickup','delivery')),
      block TEXT,
      room INTEGER,
      state TEXT NOT NULL,
      scheduled_for INTEGER,       -- chosen ready time; null = "now"
      slot_start INTEGER NOT NULL, -- capacity slot this order holds
      visible_at INTEGER NOT NULL, -- when the shop should see it
      service_date TEXT NOT NULL,  -- IST yyyy-mm-dd, scopes pickup codes
      ready_by INTEGER,
      pickup_code TEXT,
      subtotal INTEGER NOT NULL,
      delivery_fee INTEGER NOT NULL DEFAULT 0,
      total INTEGER NOT NULL,
      payment_link_id TEXT,
      payment_link_url TEXT,
      expires_at INTEGER,
      paid_at INTEGER,
      payment_id TEXT,
      gateway_fee_paise INTEGER,   -- Razorpay's fee + tax on the payment, when the webhook tells us
      accepted_at INTEGER,
      ready_at INTEGER,
      collected_at INTEGER,
      cancel_reason TEXT,
      cancel_requested_at INTEGER,
      -- timers worker: each reminder is claimed by setting its column, so it goes out once
      accept_nudged_at INTEGER,
      leave_sent_at INTEGER,
      overdue_alerted_at INTEGER,
      uncollected_sent_at INTEGER,
      created_at INTEGER NOT NULL,
      updated_at INTEGER NOT NULL
    );
    CREATE INDEX IF NOT EXISTS orders_slot ON orders(shop_id, slot_start);
    CREATE INDEX IF NOT EXISTS orders_phone ON orders(phone);
    CREATE INDEX IF NOT EXISTS orders_state ON orders(state);
    CREATE INDEX IF NOT EXISTS orders_shop_day ON orders(shop_id, service_date);
    CREATE UNIQUE INDEX IF NOT EXISTS orders_code ON orders(shop_id, service_date, pickup_code) WHERE pickup_code IS NOT NULL;
    CREATE TABLE IF NOT EXISTS order_items (
      id INTEGER PRIMARY KEY,
      order_id INTEGER NOT NULL REFERENCES orders(id),
      item_id TEXT NOT NULL,
      label TEXT NOT NULL,
      size TEXT,
      choice TEXT,
      qty INTEGER NOT NULL,
      unit INTEGER NOT NULL,
      amount INTEGER NOT NULL
    );
    CREATE INDEX IF NOT EXISTS order_items_order ON order_items(order_id);
    CREATE TABLE IF NOT EXISTS payment_links (
      id TEXT PRIMARY KEY,
      order_id INTEGER NOT NULL REFERENCES orders(id),
      amount_paise INTEGER NOT NULL,
      created_at INTEGER NOT NULL
    );
    -- One full refund per Razorpay payment: the UNIQUE stops a double refund.
    CREATE TABLE IF NOT EXISTS refunds (
      id INTEGER PRIMARY KEY,
      order_id INTEGER NOT NULL REFERENCES orders(id),
      payment_id TEXT NOT NULL UNIQUE,
      amount_paise INTEGER NOT NULL,
      reason TEXT NOT NULL,
      status TEXT NOT NULL CHECK (status IN ('queued','sent','processed','failed')),
      razorpay_refund_id TEXT UNIQUE,
      requested_by TEXT NOT NULL,
      error TEXT,
      created_at INTEGER NOT NULL,
      updated_at INTEGER NOT NULL
    );
    CREATE TABLE IF NOT EXISTS slot_caps (
      shop_id INTEGER NOT NULL REFERENCES shops(id),
      slot_start INTEGER NOT NULL,
      capacity INTEGER NOT NULL CHECK (capacity >= 0),
      PRIMARY KEY (shop_id, slot_start)
    );
    CREATE TABLE IF NOT EXISTS riders (
      id INTEGER PRIMARY KEY,
      shop_id INTEGER NOT NULL REFERENCES shops(id),
      name TEXT NOT NULL,
      phone TEXT NOT NULL,
      active INTEGER NOT NULL DEFAULT 1,
      created_at INTEGER NOT NULL,
      UNIQUE (shop_id, phone)
    );
    -- One row per delivery order once the shop accepts it. declined: rider ids who passed on it.
    CREATE TABLE IF NOT EXISTS deliveries (
      order_id INTEGER PRIMARY KEY REFERENCES orders(id),
      rider_id INTEGER REFERENCES riders(id),
      declined TEXT NOT NULL DEFAULT '[]',
      assigned_at INTEGER,
      reminded_at INTEGER,
      owner_alerted_at INTEGER,
      taken_at INTEGER,
      picked_at INTEGER,
      delivered_at INTEGER
    );
    CREATE TABLE IF NOT EXISTS order_events (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      order_id INTEGER NOT NULL REFERENCES orders(id),
      type TEXT NOT NULL,
      data TEXT,
      at INTEGER NOT NULL
    );
    -- Shop logins. shortcut: one phone belongs to one shop; a person working at two shops needs a second number.
    CREATE TABLE IF NOT EXISTS shop_users (
      id INTEGER PRIMARY KEY,
      shop_id INTEGER NOT NULL REFERENCES shops(id),
      phone TEXT NOT NULL UNIQUE,
      name TEXT NOT NULL,
      password_hash TEXT NOT NULL,
      role TEXT NOT NULL CHECK (role IN ('owner','staff')),
      active INTEGER NOT NULL DEFAULT 1,
      created_at INTEGER NOT NULL
    );
    -- Server-side sessions: only the SHA-256 of the cookie token is stored, so a DB leak can't log anyone in.
    CREATE TABLE IF NOT EXISTS sessions (
      token_hash TEXT PRIMARY KEY,
      role TEXT NOT NULL,
      user_id INTEGER NOT NULL,
      expires_at INTEGER NOT NULL,
      created_at INTEGER NOT NULL
    );
    -- Money owed to shops, in paise, signed. Written once per event (ref is unique), never edited;
    -- a payout claims every unpaid entry up to its date, so late refunds land in the next payout.
    CREATE TABLE IF NOT EXISTS ledger_entries (
      id INTEGER PRIMARY KEY,
      shop_id INTEGER NOT NULL REFERENCES shops(id),
      order_id INTEGER REFERENCES orders(id),
      kind TEXT NOT NULL CHECK (kind IN ('sale','platform_fee','fee_reversal','monthly_fee','gateway_fee','refund','adjustment')),
      amount_paise INTEGER NOT NULL,
      entry_date TEXT NOT NULL,    -- IST yyyy-mm-dd the money moved
      ref TEXT NOT NULL UNIQUE,
      note TEXT,
      payout_id INTEGER REFERENCES payouts(id),
      created_at INTEGER NOT NULL
    );
    CREATE INDEX IF NOT EXISTS ledger_unpaid ON ledger_entries(shop_id, payout_id, entry_date);
    CREATE TABLE IF NOT EXISTS payouts (
      id INTEGER PRIMARY KEY,
      shop_id INTEGER NOT NULL REFERENCES shops(id),
      upto_date TEXT NOT NULL,
      amount_paise INTEGER NOT NULL CHECK (amount_paise > 0),
      reference TEXT NOT NULL,     -- UTR / UPI ref of the bank transfer
      paid_by TEXT NOT NULL,
      paid_at INTEGER NOT NULL
    );
    CREATE TABLE IF NOT EXISTS audit_log (
      id INTEGER PRIMARY KEY,
      actor TEXT NOT NULL,         -- admin | shop:<user id> | system
      action TEXT NOT NULL,
      target TEXT,
      data TEXT,
      at INTEGER NOT NULL
    );
    -- Talk-to-a-person: what the student wrote while the bot was quiet, and the admin's replies.
    CREATE TABLE IF NOT EXISTS chat_messages (
      id INTEGER PRIMARY KEY,
      phone TEXT NOT NULL,
      dir TEXT NOT NULL CHECK (dir IN ('in','out')),
      text TEXT NOT NULL,
      at INTEGER NOT NULL
    );
    CREATE INDEX IF NOT EXISTS chat_phone ON chat_messages(phone, at);
    CREATE TABLE IF NOT EXISTS settings (key TEXT PRIMARY KEY, value TEXT NOT NULL);
    CREATE TABLE IF NOT EXISTS webhook_events (
      source TEXT NOT NULL,
      event_id TEXT NOT NULL,
      at INTEGER NOT NULL,
      PRIMARY KEY (source, event_id)
    );
  `);
  migrate(db);
  return db;
}

// Schema changes after launch. The CREATE TABLEs above are the launch schema and stay as they are;
// every later change (ALTER TABLE, new index, data fix) is appended here, never edited or reordered.
// PRAGMA user_version counts the steps a DB has had; each step runs once, in a transaction.
export const MIGRATIONS: ((db: DB) => void)[] = [];

export function migrate(db: DB, steps = MIGRATIONS) {
  const at = db.pragma('user_version', { simple: true }) as number;
  if (at > steps.length) throw new Error(`Database is at schema ${at} but this code knows ${steps.length}: deploy the newer code`);
  for (let v = at; v < steps.length; v++) {
    db.transaction(() => {
      steps[v](db);
      db.pragma(`user_version = ${v + 1}`);
    })();
  }
}

// Idempotency: true only the first time an event id is seen.
export const claimEvent = (db: DB, source: string, eventId: string) =>
  db.prepare('INSERT OR IGNORE INTO webhook_events (source, event_id, at) VALUES (?, ?, ?)').run(source, eventId, Date.now()).changes === 1;

export function touchStudent(db: DB, phone: string, now = Date.now()) {
  db.prepare(`INSERT INTO students (phone, last_inbound_at) VALUES (?, ?)
    ON CONFLICT(phone) DO UPDATE SET last_inbound_at = excluded.last_inbound_at`).run(phone, now);
}

export const lastInboundAt = (db: DB, phone: string) =>
  (db.prepare('SELECT last_inbound_at FROM students WHERE phone = ?').get(phone) as { last_inbound_at: number | null } | undefined)?.last_inbound_at ?? null;

export const studentName = (db: DB, phone: string) =>
  (db.prepare('SELECT name FROM students WHERE phone = ?').get(phone) as { name: string | null } | undefined)?.name ?? null;

export function setStudentName(db: DB, phone: string, name: string) {
  db.prepare(`INSERT INTO students (phone, name) VALUES (?, ?) ON CONFLICT(phone) DO UPDATE SET name = excluded.name`).run(phone, name);
}

export function getSession<T>(db: DB, phone: string, fallback: T): T {
  const row = db.prepare('SELECT session FROM students WHERE phone = ?').get(phone) as { session: string } | undefined;
  const s = row ? JSON.parse(row.session) : {};
  return Object.keys(s).length ? s : fallback;
}

export function saveSession(db: DB, phone: string, session: unknown) {
  db.prepare(`INSERT INTO students (phone, session) VALUES (?, ?)
    ON CONFLICT(phone) DO UPDATE SET session = excluded.session`).run(phone, JSON.stringify(session));
}

export const audit = (db: DB, actor: string, action: string, target: string | number | null, data?: unknown, at = Date.now()) =>
  db.prepare('INSERT INTO audit_log (actor, action, target, data, at) VALUES (?, ?, ?, ?, ?)')
    .run(actor, action, target === null ? null : String(target), data === undefined ? null : JSON.stringify(data), at);

// Admin's switch for all ordering (existing orders, payments and the shops' dashboards keep working).
export const orderingPaused = (db: DB) => (db.prepare("SELECT value FROM settings WHERE key = 'ordering_paused'").get() as { value: string } | undefined)?.value === '1';
export const setOrderingPaused = (db: DB, paused: boolean) =>
  db.prepare("INSERT INTO settings (key, value) VALUES ('ordering_paused', ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value").run(paused ? '1' : '0');

export const logChat = (db: DB, phone: string, dir: 'in' | 'out', text: string, at = Date.now()) =>
  db.prepare('INSERT INTO chat_messages (phone, dir, text, at) VALUES (?, ?, ?, ?)').run(phone, dir, text.slice(0, 2000), at);
