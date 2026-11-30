// One schema, used as is by the Durable Object (SQLite) and by the Node tests and benchmark (node:sqlite).
export const SCHEMA = [
  `CREATE TABLE IF NOT EXISTS meta (k TEXT PRIMARY KEY, v TEXT)`,
  `CREATE TABLE IF NOT EXISTS contacts (id INTEGER PRIMARY KEY, name TEXT NOT NULL, created_at INTEGER NOT NULL)`,
  // One row per number per person. Two people may share a number (a landline); the desk then shows both, never merges.
  `CREATE TABLE IF NOT EXISTS phones (e164 TEXT NOT NULL, contact_id INTEGER NOT NULL, typed_as TEXT, PRIMARY KEY (e164, contact_id))`,
  `CREATE TABLE IF NOT EXISTS houses (id INTEGER PRIMARY KEY, addr_key TEXT UNIQUE, street TEXT NOT NULL, city TEXT, county TEXT, situation TEXT)`,
  `CREATE TABLE IF NOT EXISTS contact_houses (contact_id INTEGER NOT NULL, house_id INTEGER NOT NULL, PRIMARY KEY (contact_id, house_id))`,
  `CREATE TABLE IF NOT EXISTS leads (id INTEGER PRIMARY KEY, house_id INTEGER NOT NULL UNIQUE, status TEXT NOT NULL DEFAULT 'active',
     source TEXT NOT NULL, last_source TEXT, assigned_rep TEXT NOT NULL, attempts INTEGER NOT NULL DEFAULT 0, callback_due INTEGER,
     created_at INTEGER NOT NULL, last_touch INTEGER NOT NULL, needs_check TEXT)`,
  // Call history. The task that a rep acts on lives in `tasks`, never here.
  `CREATE TABLE IF NOT EXISTS calls (call_sid TEXT PRIMARY KEY, lead_id INTEGER, from_e164 TEXT, to_e164 TEXT, line TEXT,
     direction TEXT NOT NULL, status TEXT NOT NULL, status_seq INTEGER NOT NULL DEFAULT -1, dial_call_sid TEXT, dial_status TEXT,
     leg_status TEXT, leg_seq INTEGER NOT NULL DEFAULT -1, bridged INTEGER, created_at INTEGER NOT NULL)`,
  `CREATE TABLE IF NOT EXISTS messages (message_sid TEXT PRIMARY KEY, lead_id INTEGER, direction TEXT NOT NULL, from_e164 TEXT,
     to_e164 TEXT, body TEXT, status TEXT NOT NULL, status_rank INTEGER NOT NULL, error_code TEXT, created_at INTEGER NOT NULL)`,
  // What a rep must do. Opened by an event, closed only by a person (handled_by, handled_at).
  `CREATE TABLE IF NOT EXISTS tasks (id INTEGER PRIMARY KEY, kind TEXT NOT NULL, ref_sid TEXT NOT NULL, lead_id INTEGER,
     state TEXT NOT NULL DEFAULT 'open', owner TEXT, version INTEGER NOT NULL DEFAULT 1, opened_at INTEGER NOT NULL,
     claimed_at INTEGER, handled_by TEXT, handled_at INTEGER, detail TEXT, voicemail_sid TEXT, voicemail_secs INTEGER,
     reply_sid TEXT, note TEXT, UNIQUE (kind, ref_sid))`,
  `CREATE TABLE IF NOT EXISTS webhook_keys (k TEXT PRIMARY KEY, response TEXT, at INTEGER NOT NULL)`,
  `CREATE TABLE IF NOT EXISTS wire (id INTEGER PRIMARY KEY, at INTEGER NOT NULL, hook TEXT NOT NULL, summary TEXT NOT NULL,
     sig TEXT NOT NULL, verdict TEXT NOT NULL, tone TEXT NOT NULL)`,
  `CREATE TABLE IF NOT EXISTS events (seq INTEGER PRIMARY KEY AUTOINCREMENT, at INTEGER NOT NULL, kind TEXT NOT NULL, data TEXT NOT NULL)`,
  `CREATE TABLE IF NOT EXISTS outbox (id INTEGER PRIMARY KEY, due INTEGER NOT NULL, payload TEXT NOT NULL)`,
  // The two screens a rep keeps open. Both indexes are partial: they only hold what is still live.
  `CREATE INDEX IF NOT EXISTS idx_leads_rep_active ON leads (assigned_rep) WHERE status = 'active'`,
  `CREATE INDEX IF NOT EXISTS idx_tasks_open ON tasks (opened_at) WHERE state = 'open'`,
  `CREATE INDEX IF NOT EXISTS idx_tasks_lead_open ON tasks (lead_id, opened_at) WHERE state = 'open'`,
  `CREATE INDEX IF NOT EXISTS idx_phones_contact ON phones (contact_id)`,
  `CREATE INDEX IF NOT EXISTS idx_contact_houses_house ON contact_houses (house_id)`,
  `CREATE INDEX IF NOT EXISTS idx_calls_dial ON calls (dial_call_sid)`,
];
export const TABLES = ['meta', 'contacts', 'phones', 'houses', 'contact_houses', 'leads', 'calls', 'messages', 'tasks',
  'webhook_keys', 'wire', 'events', 'outbox'];
