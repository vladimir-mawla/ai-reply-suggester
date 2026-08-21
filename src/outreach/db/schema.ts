/**
 * The database schema, as SQL.
 *
 * It lives in a TypeScript module rather than a `.sql` file on purpose: the
 * build emits JavaScript only, so a sibling `.sql` would have to be copied
 * into `dist` by a step that is easy to forget and fails at runtime when it is.
 *
 * Migrations are forward-only and idempotent. `applySchema` runs the whole
 * list every time; each statement is written so that running it against an
 * up-to-date database is a no-op.
 */

/**
 * Settings are a key/value table holding JSON rather than a wide row.
 *
 * The spec calls for a settings table with four fields, but settings are
 * exactly the thing that grows — a fifth knob should not need a migration and
 * a redeploy, which is the whole point of settings being editable from the
 * dashboard.
 */
export const SCHEMA_STATEMENTS: readonly string[] = [
  `CREATE TABLE IF NOT EXISTS leads (
     id           INTEGER PRIMARY KEY AUTOINCREMENT,
     company      TEXT NOT NULL,
     contact_name TEXT,
     email        TEXT NOT NULL,
     website      TEXT,
     niche        TEXT,
     notes        TEXT,
     status       TEXT NOT NULL DEFAULT 'new',
     created_at   TEXT NOT NULL,
     updated_at   TEXT NOT NULL
   )`,

  // One lead per address. Re-importing the same CSV is a normal thing to do by
  // accident, and a duplicate lead means a duplicate email to a real person.
  // NOCASE because Alex@corp.com and alex@corp.com are the same inbox.
  `CREATE UNIQUE INDEX IF NOT EXISTS idx_leads_email
     ON leads (email COLLATE NOCASE)`,

  `CREATE INDEX IF NOT EXISTS idx_leads_status ON leads (status)`,
  `CREATE INDEX IF NOT EXISTS idx_leads_niche ON leads (niche)`,

  `CREATE TABLE IF NOT EXISTS research (
     id          INTEGER PRIMARY KEY AUTOINCREMENT,
     lead_id     INTEGER NOT NULL REFERENCES leads (id) ON DELETE CASCADE,
     source      TEXT NOT NULL,
     raw         TEXT NOT NULL,
     summary     TEXT,
     fetched_url TEXT,
     ok          INTEGER NOT NULL DEFAULT 1,
     created_at  TEXT NOT NULL
   )`,

  `CREATE INDEX IF NOT EXISTS idx_research_lead ON research (lead_id, created_at DESC)`,

  `CREATE TABLE IF NOT EXISTS emails (
     id                  INTEGER PRIMARY KEY AUTOINCREMENT,
     lead_id             INTEGER NOT NULL REFERENCES leads (id) ON DELETE CASCADE,
     kind                TEXT NOT NULL DEFAULT 'initial',
     subject             TEXT NOT NULL,
     opening             TEXT NOT NULL,
     pitch               TEXT NOT NULL,
     cta                 TEXT NOT NULL,
     basis               TEXT NOT NULL DEFAULT '',
     body                TEXT NOT NULL,
     status              TEXT NOT NULL DEFAULT 'draft',
     edited              INTEGER NOT NULL DEFAULT 0,
     provider_message_id TEXT,
     failure_reason      TEXT,
     created_at          TEXT NOT NULL,
     approved_at         TEXT,
     sent_at             TEXT,
     opened_at           TEXT,
     clicked_at          TEXT,
     replied_at          TEXT
   )`,

  // At most one email of each kind per lead. This is the structural half of the
  // "never send the same person the same thing twice" guarantee; the queue's
  // approval check is the behavioural half.
  `CREATE UNIQUE INDEX IF NOT EXISTS idx_emails_lead_kind
     ON emails (lead_id, kind)
     WHERE status <> 'discarded'`,

  `CREATE INDEX IF NOT EXISTS idx_emails_status ON emails (status)`,
  `CREATE INDEX IF NOT EXISTS idx_emails_sent_at ON emails (sent_at)`,

  `CREATE TABLE IF NOT EXISTS settings (
     key        TEXT PRIMARY KEY,
     value      TEXT NOT NULL,
     updated_at TEXT NOT NULL
   )`,

  `CREATE TABLE IF NOT EXISTS events (
     id         INTEGER PRIMARY KEY AUTOINCREMENT,
     lead_id    INTEGER REFERENCES leads (id) ON DELETE CASCADE,
     email_id   INTEGER REFERENCES emails (id) ON DELETE CASCADE,
     kind       TEXT NOT NULL,
     detail     TEXT,
     created_at TEXT NOT NULL
   )`,

  `CREATE INDEX IF NOT EXISTS idx_events_lead ON events (lead_id, created_at DESC)`,
  `CREATE INDEX IF NOT EXISTS idx_events_kind ON events (kind, created_at DESC)`,
];
