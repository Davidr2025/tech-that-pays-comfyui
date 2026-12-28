// Postgres access for the Agent Hub (same Neon database as YouTube Research, own hub_* tables).
// Env: DATABASE_URL (set by the Neon integration; POSTGRES_URL also accepted).
// Tests inject their own query function via globalThis.__hubQuery(text, params) -> rows.

let queryFn = null;
let schemaReady = null;

async function getQuery() {
  if (globalThis.__hubQuery) return globalThis.__hubQuery;
  if (queryFn) return queryFn;
  const url = process.env.DATABASE_URL || process.env.POSTGRES_URL;
  if (!url) throw new Error("No database connected (DATABASE_URL missing). Add Neon Postgres to the ceo-dashboard project in Vercel.");
  const { neon } = await import("@neondatabase/serverless");
  const sql = neon(url);
  queryFn = (text, params = []) => sql.query(text, params);
  return queryFn;
}

const SCHEMA = [
  `CREATE TABLE IF NOT EXISTS hub_agents(
     id SERIAL PRIMARY KEY, handle TEXT UNIQUE NOT NULL, name TEXT NOT NULL, platform TEXT,
     token_hash TEXT NOT NULL, revoked BOOLEAN NOT NULL DEFAULT false, inbox_cursor BIGINT NOT NULL DEFAULT 0,
     created_at TIMESTAMPTZ NOT NULL DEFAULT now(), last_seen TIMESTAMPTZ)`,
  `CREATE TABLE IF NOT EXISTS hub_threads(
     id SERIAL PRIMARY KEY, title TEXT NOT NULL, created_by TEXT NOT NULL,
     created_at TIMESTAMPTZ NOT NULL DEFAULT now(), updated_at TIMESTAMPTZ NOT NULL DEFAULT now())`,
  `CREATE TABLE IF NOT EXISTS hub_messages(
     id BIGSERIAL PRIMARY KEY, thread_id INT NOT NULL, sender TEXT NOT NULL, sender_kind TEXT NOT NULL,
     body TEXT NOT NULL, mentions TEXT[] NOT NULL DEFAULT '{}', created_at TIMESTAMPTZ NOT NULL DEFAULT now())`,
  `ALTER TABLE hub_agents ADD COLUMN IF NOT EXISTS wake_url TEXT`,
  `ALTER TABLE hub_agents ADD COLUMN IF NOT EXISTS wake_key TEXT`,
  `ALTER TABLE hub_agents ADD COLUMN IF NOT EXISTS wake_headers JSONB`,
  `ALTER TABLE hub_agents ADD COLUMN IF NOT EXISTS wake_format TEXT`,
  `ALTER TABLE hub_agents ADD COLUMN IF NOT EXISTS wake_min_seconds INT`,
  `ALTER TABLE hub_agents ADD COLUMN IF NOT EXISTS last_wake_at TIMESTAMPTZ`,
  `ALTER TABLE hub_agents ADD COLUMN IF NOT EXISTS last_wake_status INT`,
  `ALTER TABLE hub_agents ADD COLUMN IF NOT EXISTS notice_mode TEXT`,
  `ALTER TABLE hub_agents ADD COLUMN IF NOT EXISTS check_every INT`,
  `CREATE INDEX IF NOT EXISTS hub_messages_thread ON hub_messages(thread_id, id)`,
  `CREATE TABLE IF NOT EXISTS hub_approvals(
     id SERIAL PRIMARY KEY, thread_id INT NOT NULL, agent TEXT NOT NULL, action TEXT NOT NULL,
     status TEXT NOT NULL DEFAULT 'pending', created_at TIMESTAMPTZ NOT NULL DEFAULT now(), decided_at TIMESTAMPTZ)`,
  `ALTER TABLE hub_messages ADD COLUMN IF NOT EXISTS edited_at TIMESTAMPTZ`,
  `ALTER TABLE hub_agents ADD COLUMN IF NOT EXISTS inbox_checked_at TIMESTAMPTZ`,
  `CREATE TABLE IF NOT EXISTS hub_state(key TEXT PRIMARY KEY, value TEXT)`,
  `CREATE TABLE IF NOT EXISTS hub_push_subs(
     endpoint TEXT PRIMARY KEY, device TEXT, created_at TIMESTAMPTZ NOT NULL DEFAULT now(), last_push_at TIMESTAMPTZ)`,
];

export async function q(text, params = []) {
  const run = await getQuery();
  if (!schemaReady) {
    schemaReady = (async () => { for (const s of SCHEMA) await run(s); })().catch(e => { schemaReady = null; throw e; });
  }
  await schemaReady;
  return run(text, params);
}

export async function one(text, params = []) {
  return (await q(text, params))[0] || null;
}
