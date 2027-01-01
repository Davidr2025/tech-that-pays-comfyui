// YSM from the dashboard (v1, 2026-12-21). David's YSM skill (research → titles → thumbnail → script → saved video)
// runs in Claude Code on his PC, on his Claude subscription, through the same helper as the idea breakdowns.
//   - "Run YSM" on the Ideas board: YSM picks the topic itself.
//   - "Script it" on an idea: YSM runs on that idea and fills in that same video record (no duplicate).
// The page queues a row here; content_machine.py (watch / get-ideas) claims it, posts each stage as YSM works,
// and reports the record it saved. Nothing here calls Claude or VidIQ.
// With the switch on Supabase, YSM saves nothing itself: the helper gets the recent videos and the thumbnail face with
// the job, sends the finished fields back, and ysmDone checks and saves them.
import { q, one } from "./db.js";
import { channelFor } from "./pipeline.js";
import { storeFor, isRecordId } from "./store.js";
import { countClips } from "./render.js";

const YSM_FIELDS = ["Video Title", "Script JSON", "Keywords", "Topic Notes", "Source Links", "Thumbnail Concept 1", "Thumbnail Expression",
  "Title Option 2", "Title Option 3", "VidIQ Title Score", "Idea Score", "Niche", "Demand Score", "Supply Score", "Velocity Score", "Opportunity Score"];
const NUMBERS = new Set(YSM_FIELDS.filter(f => f.endsWith("Score")));

const STALE_MIN = 60;          // a run the PC claimed but never finished goes back in the queue after this
const MAX_STAGES = 40;

const pub = r => r && ({ id: r.id, workspace_id: r.workspace_id, topic: r.topic, source_rec: r.source_rec, status: r.status,
  stages: r.stages || [], record_id: r.record_id, title: r.title, error: r.error,
  compare: !!r.compare, requested_at: r.requested_at, claimed_at: r.claimed_at, finished_at: r.finished_at });

/** `compare`: the script waits in Compare scripts as a draft; the card is only changed when David picks it.
 *  Queue a run. `topic` empty = YSM finds the best opportunity. `source_rec` = the Ideas record to fill in. */
export async function queueYsm(ws, { topic = "", source_rec = null, compare = false } = {}) {
  topic = String(topic || "").trim().slice(0, 1500);
  if (source_rec && !isRecordId(source_rec)) return { error: "Bad record id", status: 400 };
  if (source_rec && !topic) return { error: "Script it needs the idea's title", status: 400 };
  if (compare && !source_rec) return { error: "Compare needs a card", status: 400 };
  if (compare && (await storeFor(channelFor(ws).table)).kind !== "supabase") return { error: "YSM can only wait in Compare when the videos are in Supabase", status: 400 };
  if (source_rec) {
    const open = await one(`SELECT * FROM yt_ysm_runs WHERE source_rec=$1 AND status IN ('queued','working')`, [source_rec]);
    if (open) return { existing: true, run: pub(open) };
  }
  const r = await one(`INSERT INTO yt_ysm_runs(workspace_id, topic, source_rec, compare) VALUES($1,$2,$3,$4) RETURNING *`,
    [ws.id, topic || null, source_rec, !!compare]);
  return { ok: true, run: pub(r) };
}

/** Recent runs for the page (open ones first). */
export async function listYsm(wsId) {
  const rows = await q(`SELECT * FROM yt_ysm_runs WHERE workspace_id=$1
      AND (status IN ('queued','working') OR finished_at > now() - interval '3 days') ORDER BY id DESC LIMIT 12`, [wsId]);
  return rows.map(pub);
}

/** The latest YSM run on one card, for Compare scripts. */
export const ysmFor = async rec => pub(await one(`SELECT * FROM yt_ysm_runs WHERE source_rec=$1 ORDER BY id DESC LIMIT 1`, [rec]));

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
  const run = { ...pub(r), workspace: ws, channel: ch.label, table: ch.table, ysm_option: mortgage ? 3 : 1 };
  const store = await storeFor(ch.table);
  if (store.kind === "supabase") Object.assign(run, { save_via: "dashboard", history: await store.recent(30), face_url: await store.thumbnailFace() });
  return { run };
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

/** Check what YSM wrote and save it: on the idea it was started from, or as a new video. Returns {id, title} or {error}. */
async function saveYsm(run, given) {
  const fields = {};
  for (const name of YSM_FIELDS) {
    const v = given[name];
    if (v === undefined || v === null || v === "") continue;
    if (name === "Script JSON") fields[name] = typeof v === "string" ? v : JSON.stringify(v);
    else if (NUMBERS.has(name)) { if (Number.isFinite(Number(v))) fields[name] = Number(v); }
    else fields[name] = Array.isArray(v) ? v.join("\n") : String(v).slice(0, 20000);
  }
  if (!fields["Video Title"]) return { error: "YSM finished without a title, so nothing was saved" };
  const est = countClips(fields["Script JSON"]);
  if (est.error) return { error: `YSM's script can't be used (${est.error}), so nothing was saved` };
  const ws = await one(`SELECT id, name, niche FROM yt_workspaces WHERE id=$1`, [run.workspace_id]);
  if (run.compare) {
    const { addYsmDraft } = await import("./scripts.js");
    await addYsmDraft(ws.id, run.source_rec, fields);
    return { id: run.source_rec, title: fields["Video Title"] };
  }
  const store = await storeFor(channelFor(ws).table);
  Object.assign(fields, { Stage: "Scripting", Approved: false });
  const rec = run.source_rec ? await store.patch(run.source_rec, fields)
    : await store.create({ ...fields, "Idea Source": "YSM / VidIQ", "Planned Format": "Long",
        "Date Added": new Intl.DateTimeFormat("en-CA", { timeZone: "America/Toronto" }).format(new Date()) });
  await store.patch(rec.id, { "Render Command": `start render ${rec.id}` });
  return { id: rec.id, title: fields["Video Title"] };
}

/** The PC reports the result: {fields} to save here, {record_id, title} already saved in Airtable, or {error}. */
export async function ysmDone(id, b) {
  if (b.fields && !b.error) {
    const run = await one(`SELECT * FROM yt_ysm_runs WHERE id=$1`, [id]);
    if (!run) return { error: "Run not found", status: 404 };
    if (run.status === "done") return { ok: true, run: pub(run) };   // sent twice: save once
    const saved = await saveYsm(run, b.fields);
    b = saved.error ? { error: saved.error } : { record_id: saved.id, title: saved.title };
  }
  const rec = isRecordId(b.record_id) ? b.record_id : null;
  const ok = !b.error && rec;
  const r = await one(`UPDATE yt_ysm_runs SET status=$1, record_id=$2, title=$3, error=$4, finished_at=now(), updated_at=now()
      WHERE id=$5 RETURNING *`,
    [ok ? "done" : "failed", rec, b.title ? String(b.title).slice(0, 200) : null,
     ok ? null : String(b.error || "YSM finished without saving a record").slice(0, 500), id]);
  return r ? { ok: true, run: pub(r) } : { error: "Run not found", status: 404 };
}
