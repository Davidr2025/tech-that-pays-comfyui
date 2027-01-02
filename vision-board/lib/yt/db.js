// Postgres access for YouTube Research (Neon via the Vercel Marketplace).
// Airtable stays the home for the board's business data; this feature needs a real
// database because it tracks thousands of videos and their view history.
//
// Env: DATABASE_URL (set automatically by the Neon integration; POSTGRES_URL also accepted).
// Local tests can inject their own query function via globalThis.__ytQuery(text, params) -> rows.

let queryFn = null;
let schemaReady = null;

async function getQuery() {
  if (globalThis.__ytQuery) return globalThis.__ytQuery;
  if (queryFn) return queryFn;
  const url = process.env.DATABASE_URL || process.env.POSTGRES_URL;
  if (!url) throw new Error("No database connected yet (DATABASE_URL missing). Add Neon Postgres to the ceo-dashboard project in Vercel.");
  const { neon } = await import("@neondatabase/serverless");
  const sql = neon(url);
  queryFn = (text, params = []) => sql.query(text, params);
  return queryFn;
}

const SCHEMA = [
  `CREATE TABLE IF NOT EXISTS yt_channels(
     id TEXT PRIMARY KEY, title TEXT, handle TEXT, uploads TEXT, subs BIGINT, video_count INT, view_count BIGINT,
     thumb TEXT, source TEXT, added_at TIMESTAMPTZ DEFAULT now(), scanned_at TIMESTAMPTZ, baseline_at TIMESTAMPTZ)`,
  `CREATE TABLE IF NOT EXISTS yt_videos(
     id TEXT PRIMARY KEY, channel_id TEXT, title TEXT, published_at TIMESTAMPTZ, duration INT, is_short BOOLEAN,
     is_live BOOLEAN DEFAULT false, thumb TEXT, views BIGINT, likes BIGINT, comments BIGINT, last_ts TIMESTAMPTZ)`,
  `CREATE INDEX IF NOT EXISTS yt_videos_channel ON yt_videos(channel_id)`,
  `CREATE TABLE IF NOT EXISTS yt_video_snaps(
     video_id TEXT, ts TIMESTAMPTZ, views BIGINT, likes BIGINT, comments BIGINT, PRIMARY KEY(video_id, ts))`,
  `CREATE TABLE IF NOT EXISTS yt_workspaces(
     id SERIAL PRIMARY KEY, name TEXT NOT NULL, my_channel_id TEXT, niche TEXT, color TEXT, created_at TIMESTAMPTZ DEFAULT now())`,
  `CREATE TABLE IF NOT EXISTS yt_workspace_channels(
     workspace_id INT, channel_id TEXT, added_at TIMESTAMPTZ DEFAULT now(), PRIMARY KEY(workspace_id, channel_id))`,
  `CREATE TABLE IF NOT EXISTS yt_saved(workspace_id INT, video_id TEXT, saved_at TIMESTAMPTZ DEFAULT now(), PRIMARY KEY(workspace_id, video_id))`,
  `CREATE TABLE IF NOT EXISTS yt_hidden(workspace_id INT, video_id TEXT, PRIMARY KEY(workspace_id, video_id))`,
  `CREATE TABLE IF NOT EXISTS yt_transcripts(video_id TEXT PRIMARY KEY, lang TEXT, text TEXT, fetched_at TIMESTAMPTZ DEFAULT now(), source TEXT)`,
  `CREATE TABLE IF NOT EXISTS yt_transcript_requests(video_id TEXT PRIMARY KEY, requested_at TIMESTAMPTZ DEFAULT now(), reason TEXT)`,
  `CREATE TABLE IF NOT EXISTS yt_productions(
     id SERIAL PRIMARY KEY, workspace_id INT, source_video_id TEXT, format TEXT, status TEXT, notes TEXT, script TEXT,
     scripted_at TIMESTAMPTZ, my_video_id TEXT, created_at TIMESTAMPTZ DEFAULT now(), updated_at TIMESTAMPTZ DEFAULT now())`,
  `CREATE TABLE IF NOT EXISTS yt_links(
     workspace_id INT, my_video_id TEXT, original_video_id TEXT, source TEXT, created_at TIMESTAMPTZ DEFAULT now(),
     PRIMARY KEY(my_video_id, original_video_id))`,
  `CREATE TABLE IF NOT EXISTS yt_quota(day TEXT PRIMARY KEY, units INT DEFAULT 0)`,
  // Daily idea feed (lib/yt/feed.js). One row per suggested video per workspace; a video is never suggested twice.
  `CREATE TABLE IF NOT EXISTS yt_ideas(
     id SERIAL PRIMARY KEY, day DATE NOT NULL, workspace_id INT NOT NULL, video_id TEXT NOT NULL, perf_score REAL,
     status TEXT NOT NULL DEFAULT 'pending', basis TEXT, breakdown JSONB, fit INT, error TEXT, attempts INT NOT NULL DEFAULT 0,
     production_id INT, created_at TIMESTAMPTZ DEFAULT now(), updated_at TIMESTAMPTZ DEFAULT now(), UNIQUE(workspace_id, video_id))`,
  `CREATE INDEX IF NOT EXISTS yt_ideas_day ON yt_ideas(workspace_id, day)`,
  // Airtable content-pipeline record an outlier idea was sent to (Ideas board, lib/yt/pipeline.js)
  `ALTER TABLE yt_ideas ADD COLUMN IF NOT EXISTS airtable_id TEXT`,
  // Production card's "Get scripting": the YSM run it started (lib/yt/ysm.js).
  `ALTER TABLE yt_productions ADD COLUMN IF NOT EXISTS ysm_run_id INT`,
  // 2026-12-31: Production is a view of the content pipeline. The pipeline record an old card was copied to
  // (the card is then read-only here), and the record a starred video got.
  `ALTER TABLE yt_productions ADD COLUMN IF NOT EXISTS pipeline_id TEXT`,
  `ALTER TABLE yt_saved ADD COLUMN IF NOT EXISTS pipeline_id TEXT`,
  // A job ticket for the content machine: a pipeline card (pipeline_id) it should rewrite. The card stays the record.
  `ALTER TABLE yt_productions ADD COLUMN IF NOT EXISTS ticket BOOLEAN NOT NULL DEFAULT false`,
  // The content machine switch per pipeline card: on = the helper may rewrite it. Starring and Produce turn it on.
  // A row with on=false remembers a card David switched off, so the seed below never turns it back on.
  `CREATE TABLE IF NOT EXISTS yt_machine(pipeline_id TEXT PRIMARY KEY, workspace_id INT, "on" BOOLEAN NOT NULL, changed_at TIMESTAMPTZ DEFAULT now())`,
  `INSERT INTO yt_machine(pipeline_id, workspace_id, "on") SELECT pipeline_id, workspace_id, true FROM yt_saved WHERE pipeline_id IS NOT NULL ON CONFLICT DO NOTHING`,
  `CREATE TABLE IF NOT EXISTS yt_feed_runs(id SERIAL PRIMARY KEY, day DATE, started_at TIMESTAMPTZ DEFAULT now(), finished_at TIMESTAMPTZ, info JSONB)`,
  // "Get today's ideas" leaves a request here; the helper on David's PC claims it and breaks the ideas down.
  `CREATE TABLE IF NOT EXISTS yt_feed_requests(id SERIAL PRIMARY KEY, workspace_id INT NOT NULL, status TEXT NOT NULL DEFAULT 'queued',
     requested_at TIMESTAMPTZ DEFAULT now(), claimed_at TIMESTAMPTZ, finished_at TIMESTAMPTZ, message TEXT)`,
  `CREATE TABLE IF NOT EXISTS yt_feed_pc(id INT PRIMARY KEY, seen_at TIMESTAMPTZ)`,
  // YSM runs queued from the Ideas board; the PC helper runs the skill and posts stages (lib/yt/ysm.js)
  `CREATE TABLE IF NOT EXISTS yt_ysm_runs(id SERIAL PRIMARY KEY, workspace_id INT NOT NULL, topic TEXT, source_rec TEXT,
     status TEXT NOT NULL DEFAULT 'queued', stages JSONB NOT NULL DEFAULT '[]'::jsonb, record_id TEXT, title TEXT, error TEXT,
     requested_at TIMESTAMPTZ DEFAULT now(), claimed_at TIMESTAMPTZ, finished_at TIMESTAMPTZ, updated_at TIMESTAMPTZ DEFAULT now())`,
  // Render tab (lib/yt/render.js): renders queued from the dashboard, run one at a time by the VPS helper
  `CREATE TABLE IF NOT EXISTS yt_render_jobs(id SERIAL PRIMARY KEY, workspace_id INT NOT NULL, table_id TEXT NOT NULL, record_id TEXT NOT NULL,
     title TEXT, outfit_id TEXT, outfit_name TEXT, status TEXT NOT NULL DEFAULT 'queued', stages JSONB NOT NULL DEFAULT '[]'::jsonb,
     clips_total INT, clips_done INT, cost NUMERIC, drive_url TEXT, error TEXT, requested_at TIMESTAMPTZ DEFAULT now(),
     started_at TIMESTAMPTZ, finished_at TIMESTAMPTZ, updated_at TIMESTAMPTZ DEFAULT now())`,
  // what the Airtable record looked like before "Approve & render", put back if the render is cancelled
  `ALTER TABLE yt_render_jobs ADD COLUMN IF NOT EXISTS prev_stage TEXT, ADD COLUMN IF NOT EXISTS prev_approved BOOLEAN`,
  // The multi-view choice made when the render was queued (the record's own column multiview is what the render reads).
  `ALTER TABLE yt_render_jobs ADD COLUMN IF NOT EXISTS multiview BOOLEAN NOT NULL DEFAULT false`,
  // One open render per video, however it was started (skipped if old rows already break the rule)
  `DO $$ BEGIN CREATE UNIQUE INDEX IF NOT EXISTS yt_render_jobs_one_open ON yt_render_jobs(record_id) WHERE status IN ('preparing','queued','rendering');
     EXCEPTION WHEN unique_violation THEN NULL; END $$`,
  // AI outfit maker: previews made by the VPS helper with kie.ai, kept ones go to Airtable "Avatar Outfits"
  `CREATE TABLE IF NOT EXISTS yt_outfit_jobs(id SERIAL PRIMARY KEY, workspace_id INT NOT NULL, channel TEXT, format TEXT,
     base_outfit_id TEXT, base_image_url TEXT, prompt TEXT, model TEXT, status TEXT NOT NULL DEFAULT 'queued', result_url TEXT,
     error TEXT, credits NUMERIC, airtable_id TEXT, created_at TIMESTAMPTZ DEFAULT now(), updated_at TIMESTAMPTZ DEFAULT now())`,
  // My videos: Google sign-in per channel (refresh token AES-GCM encrypted with a key from SESSION_SECRET) and a short cache
  `CREATE TABLE IF NOT EXISTS yt_oauth(channel_id TEXT PRIMARY KEY, channel_title TEXT, refresh_token_enc TEXT NOT NULL,
     scope TEXT, connected_at TIMESTAMPTZ DEFAULT now(), last_error TEXT)`,
  `CREATE TABLE IF NOT EXISTS yt_analytics_cache(channel_id TEXT PRIMARY KEY, data JSONB NOT NULL, fetched_at TIMESTAMPTZ DEFAULT now())`,
  // Thumbnails tab: final images made by the VPS helper with kie.ai from a chosen concept, saved to Supabase storage at once
  `CREATE TABLE IF NOT EXISTS yt_thumb_jobs(id SERIAL PRIMARY KEY, workspace_id INT NOT NULL, video_table TEXT NOT NULL,
     record_id TEXT NOT NULL, video_title TEXT, concept_url TEXT NOT NULL, size TEXT NOT NULL, prompt TEXT,
     status TEXT NOT NULL DEFAULT 'queued', image_path TEXT, error TEXT, credits NUMERIC,
     created_at TIMESTAMPTZ DEFAULT now(), updated_at TIMESTAMPTZ DEFAULT now())`,
  // Multi-view angle pictures per outfit (lib/yt/views.js); the version picked is kept with the render
  `CREATE TABLE IF NOT EXISTS yt_view_jobs(id SERIAL PRIMARY KEY, workspace_id INT NOT NULL, outfit_id TEXT NOT NULL, outfit_path TEXT NOT NULL,
     view TEXT NOT NULL, status TEXT NOT NULL DEFAULT 'queued', image_path TEXT, note TEXT, error TEXT, credits NUMERIC,
     created_at TIMESTAMPTZ DEFAULT now(), updated_at TIMESTAMPTZ DEFAULT now())`,
  `CREATE UNIQUE INDEX IF NOT EXISTS yt_view_jobs_one_open ON yt_view_jobs(outfit_path, view) WHERE status IN ('queued','working')`,
  `ALTER TABLE yt_render_jobs ADD COLUMN IF NOT EXISTS mv_layout TEXT`,
  // Create thumbnail (lib/yt/concepts.js): 1 to 3 concepts per run, made by the VPS helper with Claude and vidIQ
  `CREATE TABLE IF NOT EXISTS yt_concept_jobs(id SERIAL PRIMARY KEY, workspace_id INT NOT NULL, video_table TEXT NOT NULL, record_id TEXT NOT NULL,
     video_title TEXT, count INT NOT NULL, note TEXT, status TEXT NOT NULL DEFAULT 'queued', stage TEXT, concepts JSONB NOT NULL DEFAULT '[]'::jsonb,
     error TEXT, created_at TIMESTAMPTZ DEFAULT now(), updated_at TIMESTAMPTZ DEFAULT now())`,
  `ALTER TABLE yt_concept_jobs ADD COLUMN IF NOT EXISTS outfit_path TEXT`,   // the clothes he wears in it: the video's outfit unless he picks another
  `CREATE UNIQUE INDEX IF NOT EXISTS yt_concept_jobs_one_open ON yt_concept_jobs(video_table, record_id) WHERE status IN ('queued','working')`,
  // Outside picture links found on video cards, and our copy of each (lib/yt/card.js)
  `CREATE TABLE IF NOT EXISTS yt_card_links(url TEXT PRIMARY KEY, path TEXT, state TEXT NOT NULL, error TEXT, checked_at TIMESTAMPTZ DEFAULT now())`,
  // Tool balances (lib/yt/balances.js): last live reading, or a value recorded by hand / by an agent
  // Script compare (lib/yt/scripts.js): every script written for one pipeline card
  `CREATE TABLE IF NOT EXISTS yt_script_drafts(id SERIAL PRIMARY KEY, workspace_id INT NOT NULL, record_id TEXT NOT NULL, source TEXT NOT NULL,
     status TEXT NOT NULL DEFAULT 'done', script TEXT, script_json TEXT, text_hash TEXT, words INT, cost_usd NUMERIC, cost_note TEXT, model TEXT,
     error TEXT, kept_at TIMESTAMPTZ, created_at TIMESTAMPTZ DEFAULT now(), updated_at TIMESTAMPTZ DEFAULT now())`,
  `CREATE INDEX IF NOT EXISTS yt_script_drafts_rec ON yt_script_drafts(record_id)`,
  // Impressions and CTR from the YouTube Reporting API's daily Reach report (lib/yt/reach.js)
  `CREATE TABLE IF NOT EXISTS yt_reach_jobs(channel_id TEXT PRIMARY KEY, job_id TEXT NOT NULL, created_at TIMESTAMPTZ DEFAULT now())`,
  `CREATE TABLE IF NOT EXISTS yt_reach_reports(job_id TEXT NOT NULL, report_id TEXT NOT NULL, day DATE, created TIMESTAMPTZ, rows INT,
     loaded_at TIMESTAMPTZ DEFAULT now(), PRIMARY KEY(job_id, report_id))`,
  `CREATE TABLE IF NOT EXISTS yt_reach_days(channel_id TEXT NOT NULL, video_id TEXT NOT NULL, day DATE NOT NULL, impressions NUMERIC, ctr NUMERIC,
     report_created TIMESTAMPTZ, PRIMARY KEY(channel_id, video_id, day))`,
  // Subscribr script runs (lib/yt/subscribr.js): queued from Compare scripts, run by subscribr_helper.py on David's PC
  `CREATE TABLE IF NOT EXISTS yt_subscribr_jobs(id SERIAL PRIMARY KEY, workspace_id INT NOT NULL, record_id TEXT NOT NULL,
     state TEXT NOT NULL DEFAULT 'quote', brief TEXT, title TEXT, quote_credits NUMERIC, balance_credits NUMERIC, quote_note TEXT,
     project_url TEXT, credits_used NUMERIC, draft_id INT, error TEXT, claimed_at TIMESTAMPTZ,
     created_at TIMESTAMPTZ DEFAULT now(), updated_at TIMESTAMPTZ DEFAULT now())`,
  `CREATE INDEX IF NOT EXISTS yt_subscribr_jobs_rec ON yt_subscribr_jobs(record_id)`,
  `CREATE TABLE IF NOT EXISTS yt_helper_seen(name TEXT PRIMARY KEY, seen_at TIMESTAMPTZ DEFAULT now())`,
  `ALTER TABLE yt_script_drafts ADD COLUMN IF NOT EXISTS fact_check TEXT`,
  // Compare v2: expires_at = not picked, removed after this; ysm_fields = the titles, thumbnail etc. YSM made with its script
  `ALTER TABLE yt_script_drafts ADD COLUMN IF NOT EXISTS expires_at TIMESTAMPTZ, ADD COLUMN IF NOT EXISTS ysm_fields TEXT`,
  // compare = the run was started from Compare scripts: its script waits there and the card is left alone
  `ALTER TABLE yt_ysm_runs ADD COLUMN IF NOT EXISTS compare BOOLEAN NOT NULL DEFAULT false`,
  `CREATE TABLE IF NOT EXISTS yt_balances(service TEXT PRIMARY KEY, amount NUMERIC, unit TEXT, note TEXT, source TEXT, recorded_at TIMESTAMPTZ DEFAULT now())`,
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
  const rows = await q(text, params);
  return rows[0] || null;
}

/** Bulk upsert an array of plain objects into a table via json_populate_recordset. */
export async function bulkInsert(table, rows, { conflict = "DO NOTHING" } = {}) {
  if (!rows.length) return;
  for (let i = 0; i < rows.length; i += 500) {
    const chunk = rows.slice(i, i + 500);
    const cols = Object.keys(chunk[0]);
    const list = cols.map(c => `"${c}"`).join(",");
    await q(`INSERT INTO ${table}(${list}) SELECT ${list} FROM json_populate_recordset(null::${table}, $1::json) ON CONFLICT ${conflict}`,
      [JSON.stringify(chunk)]);
  }
}
