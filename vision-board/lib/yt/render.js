// Render tab (v1, 2026-12-22): approve a scripted video, pick an avatar outfit, render it, watch it, and make new
// outfits with AI. Nothing here spends money itself:
//   - Renders run on the VPS (produce_video.py: Fish Audio + Runpod, about $0.25 per ~60 s clip). The page queues a job
//     here; the always-on Content Machine helper on the VPS claims it, fires the local render trigger, one at a time
//     (Fish Audio refuses parallel work), and posts progress back.
//   - Outfit images are made by the same helper with kie.ai (Nano Banana edit or GPT Image 2). The kie.ai key lives
//     only on the VPS, never here.
// How the outfit reaches the render: it is put on the video record (Supabase: render_image_path, Airtable:
// `reference_image`), which produce_video.py prefers over the channel's avatar.
// Records and outfits are read and saved through store.js, which follows the Airtable/Supabase switch.
// The Video Pipeline board (videos.html) starts renders through queueRender too, so there is one queue and one check.
import { q, one } from "./db.js";
import { channelFor } from "./pipeline.js";
import { storeFor, isRecordId, VIDEO_TABLES } from "./store.js";
import { layoutById, layoutClips, acceptedViews, LAYOUTS, DEFAULT_LAYOUT } from "./views.js";
import { checkCard } from "./card.js";

const LONG_FORMAT = "16:9";                      // the Render tab covers the two long-form tables for now
const CHANNEL_NAME = { tblLeJUl8iwpcpDXq: "Tech That Pays", tbl88nDLHsYQaQjzs: "Limitless Mortgages" };
const RENDER_STAGES = ["Scripting", "Start Production", "Creation In Progress", "Render Failed", "Done"];
const FIELDS = ["Video Title", "Stage", "Script JSON", "Approved", "Final Video URL", "reference_image", "Date Added",
  "Final Thumbnail URL", "Thumbnail Concept 1", "Render Cost USD"];
const CLIP_COST = 0.25;          // produce_video.py ENDPOINT_COST_PER_CLIP
const CHUNK_CHARS = 3200;        // ENDPOINT_CHUNK_CHARS as set in the VPS .env (code default 1200), checked 2026-12-22
const RENDER_STALE_H = 3;        // a render with no word from the helper for this long is marked failed
const OUTFIT_STALE_MIN = 10;     // an outfit job the helper claimed but never finished goes back in the queue
const MODELS = { nano: "Nano Banana", gpt: "GPT Image 2" };

const wsStore = ws => storeFor(channelFor(ws).table);
const seen = () => q(`INSERT INTO yt_feed_pc(id, seen_at) VALUES(1, now()) ON CONFLICT(id) DO UPDATE SET seen_at=now()`);

// ------------------------------------------------------------------ script → clips (mirrors produce_video.py)
/** Same packing as split_script_into_chunks(): paragraphs grouped into <=CHUNK_CHARS clips, long paragraphs split on sentences. */
export function countClips(scriptJson) {
  let segs;
  try { segs = JSON.parse(scriptJson || "{}").segments; } catch { return { error: "Script JSON isn't valid JSON" }; }
  if (!Array.isArray(segs) || !segs.length) return { error: "Script JSON has no segments" };
  const texts = segs.map(s => String(s.script || "").trim());
  if (texts.some(t => !t)) return { error: "A script segment is empty" };
  const pieces = [];
  for (const p of texts.join("\n\n").split(/\n\s*\n/).map(x => x.trim()).filter(Boolean)) {
    if (p.length <= CHUNK_CHARS) pieces.push(p);
    else pieces.push(...p.split(/(?<=[.!?])\s+/).map(x => x.trim()).filter(Boolean));
  }
  let clips = 0, cur = "";
  for (const piece of pieces) {
    if (cur && cur.length + 2 + piece.length > CHUNK_CHARS) { clips++; cur = piece; }
    else cur = cur ? `${cur}\n\n${piece}` : piece;
  }
  if (cur) clips++;
  const words = texts.join(" ").split(/\s+/).filter(Boolean).length;
  const chars = pieces.reduce((n, p) => n + p.length, 0);
  // what each multi-view version would cost on RunPod for this script
  const multiview = Object.fromEntries(LAYOUTS.map(l => { const n = layoutClips(l, chars); return [l.id, { clips: n, cost: Math.round(n * CLIP_COST * 100) / 100 }]; }));
  return { clips, words, multiview, minutes: Math.round(words / 150 * 10) / 10, cost: Math.round(clips * CLIP_COST * 100) / 100 };
}

// ------------------------------------------------------------------ outfits
const sortOutfits = list => list.sort((a, b) => (b.default - a.default) || a.name.localeCompare(b.name));
const NO_OUTFIT = { error: "Outfit not found for this channel", status: 404 };

/** One default per channel + format. */
export async function setDefaultOutfit(ws, id) {
  const store = await wsStore(ws), o = await store.outfit(id);
  if (!o) return NO_OUTFIT;
  await store.setDefaultOutfit(o);
  return { ok: true };
}

export async function updateOutfit(ws, id, b) {
  const store = await wsStore(ws), o = await store.outfit(id);
  if (!o) return NO_OUTFIT;
  const change = {};
  if (typeof b.name === "string" && b.name.trim()) change.name = b.name.trim().slice(0, 100);
  if (typeof b.tested === "boolean") change.tested = b.tested;
  if (b.archived === true) { if (o.default) return { error: "Pick another default before hiding this one", status: 409 }; change.archived = true; }
  if (!Object.keys(change).length) return { error: "Nothing to change", status: 400 };
  return { ok: true, outfit: await store.updateOutfit(id, change) };
}

/** A photo David uploads (already resized in the browser). */
export async function uploadOutfit(ws, b) {
  const type = /^image\/(png|jpeg|webp)$/.test(b.content_type || "") ? b.content_type : null;
  const data = String(b.data_b64 || "").replace(/^data:[^,]+,/, "");
  if (!type || !data) return { error: "Send a PNG, JPEG or WebP image", status: 400 };
  if (data.length > 4_500_000) return { error: "That image is too big. Use one under 3 MB.", status: 413 };
  const store = await wsStore(ws);
  return { ok: true, outfit: await store.addOutfit({ name: String(b.name || "Uploaded outfit").trim().slice(0, 100), format: LONG_FORMAT, made_with: "Upload" },
    { type, bytes: Uint8Array.from(atob(data), c => c.charCodeAt(0)) }) };
}

// ------------------------------------------------------------------ AI outfit maker (kie.ai, run by the VPS helper)
/** The edit instruction. Keeps everything InfiniteTalk relies on: same face, closed neutral mouth, same framing. */
export function outfitPrompt(desc) {
  return `Edit this photo. Change ONLY the clothing: the man is now wearing ${desc}. ` +
    "Keep everything else exactly the same: the same person and face, identical facial features, skin tone and hair, " +
    "the same neutral expression with the mouth gently closed, the same head position looking straight at the camera, " +
    "the same body pose, camera angle, framing and crop, the same background, lighting and color grade. " +
    "Photorealistic, natural fabric folds that fit his posture. No text, no logos, no watermark.";
}

const pubJob = r => r && ({ id: r.id, status: r.status, model: r.model, model_name: MODELS[r.model], prompt: r.prompt,
  base_outfit_id: r.base_outfit_id, result_url: r.result_url, error: r.error, outfit_id: r.airtable_id,
  created_at: r.created_at, updated_at: r.updated_at });

export async function makeOutfit(ws, b) {
  const desc = String(b.prompt || "").trim().slice(0, 400);
  if (desc.length < 3) return { error: "Describe the outfit, e.g. navy suit with a white open-collar shirt", status: 400 };
  const model = MODELS[b.model] ? b.model : "nano";
  const base = await (await wsStore(ws)).outfit(b.base_outfit_id);
  const channel = CHANNEL_NAME[channelFor(ws).table];
  if (!base || !base.image_full) return { error: "Pick the outfit photo to start from", status: 400 };
  const open = await one(`SELECT count(*)::int AS n FROM yt_outfit_jobs WHERE workspace_id=$1 AND status IN ('queued','working')`, [ws.id]);
  if (open.n >= 4) return { error: "Four outfits are already being made. Wait for those first.", status: 429 };
  const r = await one(`INSERT INTO yt_outfit_jobs(workspace_id, channel, format, base_outfit_id, base_image_url, prompt, model)
      VALUES($1,$2,$3,$4,$5,$6,$7) RETURNING *`, [ws.id, channel, base.format, base.id, base.image_full, desc, model]);
  return { ok: true, job: pubJob(r) };
}

export async function listOutfitJobs(wsId) {
  const rows = await q(`SELECT * FROM yt_outfit_jobs WHERE workspace_id=$1
      AND (status IN ('queued','working','done','failed') AND created_at > now() - interval '2 days') ORDER BY id DESC LIMIT 12`, [wsId]);
  return rows.map(pubJob);
}

/** Keep a finished preview: save it to the outfit library (copied from kie.ai's link, which expires). */
export async function keepOutfit(ws, id, b) {
  const j = await one(`SELECT * FROM yt_outfit_jobs WHERE id=$1 AND workspace_id=$2`, [id, ws.id]);
  if (!j || j.status !== "done" || !j.result_url) return { error: "That preview isn't ready", status: 409 };
  const name = String(b.name || j.prompt).trim().slice(0, 100);
  const img = await fetch(j.result_url);
  if (!img.ok) return { error: "kie.ai no longer has that preview. Make it again.", status: 502 };
  const type = (img.headers.get("content-type") || "").split(";")[0];
  const outfit = await (await wsStore(ws)).addOutfit({ name, format: j.format, made_with: MODELS[j.model], prompt: j.prompt },
    { type: /^image\/(png|jpeg|webp)$/.test(type) ? type : "image/png", bytes: new Uint8Array(await img.arrayBuffer()) });
  await q(`UPDATE yt_outfit_jobs SET status='kept', airtable_id=$1, updated_at=now() WHERE id=$2`, [outfit.id, id]);
  return { ok: true, outfit };
}

export async function discardOutfit(ws, id) {
  const r = await one(`UPDATE yt_outfit_jobs SET status='discarded', updated_at=now()
      WHERE id=$1 AND workspace_id=$2 AND status IN ('queued','done','failed') RETURNING id`, [id, ws.id]);
  return r ? { ok: true } : { error: "Can't remove that one now", status: 409 };
}

// VPS side (token routes)
export async function nextOutfit() {
  await seen();
  await q(`UPDATE yt_outfit_jobs SET status='queued' WHERE status='working' AND updated_at < now() - interval '${OUTFIT_STALE_MIN} minutes'`);
  const r = await one(`UPDATE yt_outfit_jobs SET status='working', updated_at=now()
      WHERE id = (SELECT id FROM yt_outfit_jobs WHERE status='queued' ORDER BY id LIMIT 1) RETURNING *`);
  if (!r) return { job: null };
  return { job: { id: r.id, model: r.model, format: r.format, image_url: r.base_image_url, prompt: outfitPrompt(r.prompt) } };
}

export async function outfitDone(id, b) {
  const url = /^https:\/\//.test(b.result_url || "") ? b.result_url : null;
  const r = await one(`UPDATE yt_outfit_jobs SET status=$1, result_url=$2, error=$3, credits=$4, updated_at=now()
      WHERE id=$5 AND status='working' RETURNING id`,
    [url ? "done" : "failed", url, url ? null : String(b.error || "No image came back").slice(0, 400), Number(b.credits) || null, id]);
  return r ? { ok: true } : { error: "Job not in progress", status: 409 };
}

// ------------------------------------------------------------------ the render queue
const pubRender = r => r && ({ id: r.id, record_id: r.record_id, title: r.title, status: r.status, outfit_id: r.outfit_id,
  outfit_name: r.outfit_name, multiview: !!r.multiview, mv_layout: r.mv_layout || null, stages: r.stages || [], clips_total: r.clips_total, clips_done: r.clips_done, cost: r.cost,
  drive_url: r.drive_url, error: r.error, requested_at: r.requested_at, started_at: r.started_at, finished_at: r.finished_at });

function toVideo(r, store) {
  const f = r.fields || {}, est = countClips(f["Script JSON"]);
  return { id: r.id, title: f["Video Title"] || "(untitled)", stage: f.Stage || "", approved: !!f.Approved, date: f["Date Added"] || "",
    has_script: !!f["Script JSON"], est: est.error ? null : est, script_error: f["Script JSON"] ? est.error || null : "No script yet",
    final_url: f["Final Video URL"] || null, thumb: f["Thumbnail Concept 1"] || f["Final Thumbnail URL"] || null,
    cost: f["Render Cost USD"] ?? null, image: (f.reference_image || [])[0]?.thumbnails?.large?.url || null,
    image_path: r.image_path || null, multiview: !!f.Multiview,
    mv_layout: layoutById(f.multiview_layout)?.id || DEFAULT_LAYOUT, url: store.url(r.id) };
}

/** Everything the Render tab shows for this workspace's channel. */
export async function renderBoard(ws) {
  const ch = channelFor(ws), channel = CHANNEL_NAME[ch.table];
  const store = await storeFor(ch.table);
  const [recs, jobs, outfits, outfitJobs] = await Promise.all([
    store.list(RENDER_STAGES, FIELDS),
    q(`SELECT * FROM yt_render_jobs WHERE workspace_id=$1 AND (status IN ('queued','rendering') OR finished_at > now() - interval '7 days')
        ORDER BY id DESC LIMIT 40`, [ws.id]),
    store.outfits(LONG_FORMAT).then(sortOutfits), listOutfitJobs(ws.id)]);
  const jobFor = new Map();
  for (const j of jobs) if (!jobFor.has(j.record_id)) jobFor.set(j.record_id, pubRender(j));
  // "Done" videos only while they're recent renders from here; older finished ones live in Editing/Airtable
  const photo = new Map(outfits.map(o => [o.image_path, o.image]));
  const videos = recs.map(r => ({ ...toVideo(r, store), job: jobFor.get(r.id) || null }))
    .map(({ image_path, ...v }) => ({ ...v, image: v.image || (image_path && photo.get(image_path)) || null }))
    .filter(v => v.stage !== "Done" || v.job)
    .sort((a, b) => (b.date || "").localeCompare(a.date || ""));
  return { channel, table: ch.table, store: store.kind, format: LONG_FORMAT, clip_cost: CLIP_COST, videos, outfits, outfit_jobs: outfitJobs,
    queue: jobs.filter(j => ["queued", "rendering"].includes(j.status)).map(pubRender) };
}

/** Approve & render: put the outfit on the record, tick Approved, queue the job. The VPS starts it. */
export async function queueRender(ws, recId, b) {
  if (!isRecordId(recId)) return { error: "Bad record id", status: 400 };
  const ch = channelFor(ws), store = await storeFor(ch.table);
  await q(`UPDATE yt_render_jobs SET status='failed', finished_at=now(), error='It was never started' WHERE status='preparing' AND updated_at < now() - interval '2 minutes'`);
  const open = await one(`SELECT * FROM yt_render_jobs WHERE record_id=$1 AND status IN ('preparing','queued','rendering')`, [recId]);
  if (open) return { existing: true, job: pubRender(open) };
  const rec = await store.get(recId);
  const f = rec.fields || {};
  const prev = { stage: f.Stage || null, approved: !!f.Approved };   // read before the PATCH below changes them
  if (f.Stage === "Creation In Progress") return { error: "This video is already rendering", status: 409 };
  const est = countClips(f["Script JSON"]);
  if (est.error) return { error: `Can't render yet: ${est.error}`, status: 400 };
  const outfit = await store.outfit(b.outfit_id);
  if (!outfit || outfit.format !== LONG_FORMAT || !outfit.image_full)
    return { error: "Pick an outfit for this channel", status: 400 };
  // Every video needs its YouTube thumbnail on the card before production; he can still choose to go on without one.
  if (!b.no_thumbnail && store.kind === "supabase") {
    const t = await checkCard(VIDEO_TABLES[ch.table].table, recId);
    if (!t.ok) return { error: t.why, status: 409, code: "no_thumbnail" };
  }
  // The job goes in first: the database allows one open render per video, so two clicks (or the Render tab and the
  // Video Pipeline board at once) can't both start it. It waits as "preparing" until the record is ready.
  // Multi-view is stored on the record (column multiview), which the render reads. Only Supabase has that column.
  const multiview = !!b.multiview;
  if (multiview && store.kind !== "supabase") return { error: "Multi-view needs renders to read from Supabase", status: 400 };
  // Only with angle pictures David has accepted for this outfit: the render uses exactly those.
  const layout = multiview ? layoutById(b.layout) : null;
  if (multiview && !layout) return { error: "Pick a multi-view version. Refresh the page if you don't see them.", status: 400 };
  const views = layout ? await acceptedViews(outfit.image_path, layout) : null;
  if (layout && !views) return { error: "Preview and accept the camera angles for this outfit first", status: 409 };
  const r = await one(`INSERT INTO yt_render_jobs(workspace_id, table_id, record_id, title, outfit_id, outfit_name, clips_total, prev_stage, prev_approved, status, multiview, mv_layout)
      VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,'preparing',$10,$11) ON CONFLICT DO NOTHING RETURNING *`,
    [ws.id, ch.table, recId, f["Video Title"] || "(untitled)", outfit.id, outfit.name, layout ? est.multiview[layout.id].clips : est.clips, prev.stage, prev.approved, multiview, layout?.id || null]);
  if (!r) return { existing: true, job: pubRender(await one(`SELECT * FROM yt_render_jobs WHERE record_id=$1 ORDER BY id DESC LIMIT 1`, [recId])) };
  try {
    await store.setOutfit(recId, outfit, { Approved: true, "Render Command": `start render ${recId}`, Stage: "Start Production",
      ...(store.kind === "supabase" ? { Multiview: multiview } : {}),
      ...(layout ? { multiview_layout: layout.id, multiview_views: views } : {}) });
  } catch (e) {
    await q(`UPDATE yt_render_jobs SET status='failed', finished_at=now(), error='Could not save the outfit on the video, so nothing was started' WHERE id=$1`, [r.id]);
    throw e;
  }
  r.status = "queued";
  await q(`UPDATE yt_render_jobs SET status='queued', updated_at=now() WHERE id=$1`, [r.id]);
  return { ok: true, job: pubRender(r), est };
}

export async function cancelRender(ws, id) {
  const r = await one(`UPDATE yt_render_jobs SET status='cancelled', finished_at=now(), error='Cancelled before it started'
      WHERE id=$1 AND workspace_id=$2 AND status='queued' RETURNING *`, [id, ws.id]);
  if (!r) return { error: "Only a render that hasn't started can be cancelled", status: 409 };
  // Put the record back as it was, so nothing that watches "Start Production" (the graphics watcher) picks it up.
  if (r.prev_stage) await storeFor(r.table_id).then(store => store.patch(r.record_id, {
    Stage: r.prev_stage, Approved: !!r.prev_approved, "Render Command": "" })).catch(e => console.error(e));
  return { ok: true };
}

// VPS side (token routes)
/** The helper asks for work. A render already marked as running comes back first (the helper restarted mid-render). */
export async function nextRender(resumeOnly = false) {
  await seen();
  await q(`UPDATE yt_render_jobs SET status='failed', finished_at=now(), error='Lost track of this render (no word from the server for ${RENDER_STALE_H} hours). Check the video card and the Drive folder.'
      WHERE status='rendering' AND updated_at < now() - interval '${RENDER_STALE_H} hours'`);
  const running = await one(`SELECT * FROM yt_render_jobs WHERE status='rendering' ORDER BY id LIMIT 1`);
  if (running) return { job: pubRender(running), table_id: running.table_id, resume: true };
  if (resumeOnly) return { job: null };   // a render started elsewhere is running: don't start another
  const r = await one(`UPDATE yt_render_jobs SET status='rendering', started_at=now(), updated_at=now()
      WHERE id = (SELECT id FROM yt_render_jobs WHERE status='queued' ORDER BY id LIMIT 1) RETURNING *`);
  if (!r) return { job: null };
  await storeFor(r.table_id).then(store => store.patch(r.record_id, { Stage: "Creation In Progress" })).catch(e => console.error(e));
  return { job: pubRender(r), table_id: r.table_id, resume: false };
}

/** Progress from the helper: a stage line and/or clip counts. */
export async function renderProgress(id, b) {
  await seen();
  const text = String(b.text || "").trim().slice(0, 240);
  const entry = JSON.stringify(text ? [{ at: new Date().toISOString(), text }] : []);
  const r = await one(`UPDATE yt_render_jobs SET updated_at=now(),
      clips_total = COALESCE($1, clips_total), clips_done = COALESCE($2, clips_done), cost = COALESCE($3, cost),
      stages = (CASE WHEN jsonb_array_length(stages) >= 40 THEN stages - 0 ELSE stages END) || $4::jsonb
      WHERE id=$5 AND status='rendering' RETURNING id`,
    [Number.isFinite(b.clips_total) ? b.clips_total : null, Number.isFinite(b.clips_done) ? b.clips_done : null,
     Number.isFinite(b.cost) ? b.cost : null, entry, id]);
  return r ? { ok: true } : { error: "Render not in progress", status: 409 };
}

/** The helper reports the end: {drive_url, cost} or {error}. produce_video.py has already set the Stage. */
export async function renderDone(id, b) {
  const url = /^https:\/\//.test(b.drive_url || "") ? b.drive_url : null;
  const r = await one(`UPDATE yt_render_jobs SET status=$1, drive_url=$2, cost=COALESCE($3, cost), error=$4, finished_at=now(), updated_at=now()
      WHERE id=$5 AND status='rendering' RETURNING *`,
    [url ? "done" : "failed", url, Number.isFinite(b.cost) ? b.cost : null, url ? null : String(b.error || "The render stopped without a video").slice(0, 600), id]);
  if (r) try {
    const store = await storeFor(r.table_id);
    if (url) { if (r.cost != null && store.kind === "supabase") await store.patch(r.record_id, { "Render Cost USD": Number(r.cost) }); }
    // produce_video.py sets Render Failed itself; if it never started, the record is still at Creation In Progress,
    // which would block "Try again". Only that stage is touched.
    else if ((await store.get(r.record_id)).fields.Stage === "Creation In Progress") await store.patch(r.record_id, { Stage: "Render Failed" });
  } catch (e) { console.error(e); }
  return r ? { ok: true, job: pubRender(r) } : { error: "Render not in progress", status: 409 };
}
