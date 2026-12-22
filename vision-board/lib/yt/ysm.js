// YSM from the dashboard (v1, 2026-12-21). David's YSM skill (research → titles → thumbnail → script → Airtable)
// runs in Claude Code on his PC, on his Claude subscription, through the same helper as the idea breakdowns.
//   - "Run YSM" on the Ideas board: YSM picks the topic itself.
//   - "Script it" on an idea: YSM runs on that idea and fills in that same Airtable record (no duplicate).
// The page queues a row here; content_machine.py (watch / get-ideas) claims it, posts each stage as YSM works,
// and reports the record it saved. Nothing here calls Claude or VidIQ.
import { q, one } from "./db.js";
import { channelFor } from "./pipeline.js";

const STALE_MIN = 60;          // a run the PC claimed but never finished goes back in the queue after this
const MAX_STAGES = 40;

const pub = r => r && ({ id: r.id, workspace_id: r.workspace_id, topic: r.topic, source_rec: r.source_rec, status: r.status,
  stages: r.stages || [], record_id: r.record_id, title: r.title, error: r.error,
  requested_at: r.requested_at, claimed_at: r.claimed_at, finished_at: r.finished_at });

/** Queue a run. `topic` empty = YSM finds the best opportunity. `source_rec` = the Ideas record to fill in. */
export async function queueYsm(ws, { topic = "", source_rec = null } = {}) {
  topic = String(topic || "").trim().slice(0, 1500);
  if (source_rec && !/^rec[A-Za-z0-9]{14}$/.test(source_rec)) return { error: "Bad record id", status: 400 };
  if (source_rec && !topic) return { error: "Script it needs the idea's title", status: 400 };
  if (source_rec) {
    const open = await one(`SELECT * FROM yt_ysm_runs WHERE source_rec=$1 AND status IN ('queued','working')`, [source_rec]);
    if (open) return { existing: true, run: pub(open) };
  }
  const r = await one(`INSERT INTO yt_ysm_runs(workspace_id, topic, source_rec) VALUES($1,$2,$3) RETURNING *`,
    [ws.id, topic || null, source_rec]);
  return { ok: true, run: pub(r) };
}

/** Recent runs for the page (open ones first). */
export async function listYsm(wsId) {
  const rows = await q(`SELECT * FROM yt_ysm_runs WHERE workspace_id=$1
      AND (status IN ('queued','working') OR finished_at > now() - interval '3 days') ORDER BY id DESC LIMIT 12`, [wsId]);
  return rows.map(pub);
}

export async function cancelYsm(id) {
  const r = await one(`UPDATE yt_ysm_runs SET status='failed', error='Cancelled', finished_at=now()
      WHERE id=$1 AND status='queued' RETURNING *`, [id]);
  return r ? { ok: true } : { error: "Only a run still waiting for the PC can be cancelled", status: 409 };
}

// ------------------------------------------------------------------ PC side (token routes)
/** The helper asks for the oldest queued run. Also marks the PC as online. */
export async function nextYsm() {
  await q(`INSERT INTO yt_feed_pc(id, seen_at) VALUES(1, now()) ON CONFLICT(id) DO UPDATE SET seen_at=now()`);
  await q(`UPDATE yt_ysm_runs SET status='queued', stages='[]'::jsonb WHERE status='working' AND updated_at < now() - interval '${STALE_MIN} minutes'`);
  const r = await one(`UPDATE yt_ysm_runs SET status='working', claimed_at=now(), updated_at=now()
      WHERE id = (SELECT id FROM yt_ysm_runs WHERE status='queued' ORDER BY id LIMIT 1) RETURNING *`);
  if (!r) return { run: null };
  const ws = await one(`SELECT id, name, niche FROM yt_workspaces WHERE id=$1`, [r.workspace_id]);
  const ch = channelFor(ws);
  const mortgage = ch.table === "tbl88nDLHsYQaQjzs";
  return { run: { ...pub(r), workspace: ws, channel: ch.label, table: ch.table, ysm_option: mortgage ? 3 : 1 } };
}

/** One progress line from the PC ("Scoring titles in VidIQ"). */
export async function ysmProgress(id, text) {
  text = String(text || "").trim().slice(0, 240);
  if (!text) return { ok: true };
  await q(`INSERT INTO yt_feed_pc(id, seen_at) VALUES(1, now()) ON CONFLICT(id) DO UPDATE SET seen_at=now()`);
  const entry = JSON.stringify([{ at: new Date().toISOString(), text }]);
  const r = await one(`UPDATE yt_ysm_runs SET updated_at=now(),
      stages = (CASE WHEN jsonb_array_length(stages) >= ${MAX_STAGES} THEN stages - 0 ELSE stages END) || $1::jsonb
      WHERE id=$2 AND status='working' RETURNING id`, [entry, id]);
  return r ? { ok: true } : { error: "Run not in progress", status: 409 };
}

/** The PC reports the result: {record_id, title} or {error}. */
export async function ysmDone(id, b) {
  const rec = /^rec[A-Za-z0-9]{14}$/.test(b.record_id || "") ? b.record_id : null;
  const ok = !b.error && rec;
  const r = await one(`UPDATE yt_ysm_runs SET status=$1, record_id=$2, title=$3, error=$4, finished_at=now(), updated_at=now()
      WHERE id=$5 RETURNING *`,
    [ok ? "done" : "failed", rec, b.title ? String(b.title).slice(0, 200) : null,
     ok ? null : String(b.error || "YSM finished without saving a record").slice(0, 500), id]);
  return r ? { ok: true, run: pub(r) } : { error: "Run not found", status: 404 };
}
