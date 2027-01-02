// Thumbnails tab (YouTube Research). Two parts:
//   - Concepts: what the /thumbnail skill saved on each video (thumbnail_concept_1..3, made with VidIQ from David's
//     real headshot) and their VidIQ scores (thumbnail_concept_scores, only when the skill saved them; never guessed).
//   - Finals: David presses "Make final" on a concept. Nothing here spends money itself: the job waits in
//     yt_thumb_jobs until the Content Machine helper on the VPS claims it and runs kie.ai with the key it holds.
//     When the helper reports the result, this server copies the image to Supabase storage straight away
//     (kie.ai links expire) and the gallery serves it from there with short-lived signed links.
// Sizes: 1280x720 is the YouTube thumbnail; 4K is for ads only.
// Video records are read straight from the Supabase video tables (data_switch is "supabase" for both channels).
import { q, one } from "./db.js";
import { channelFor } from "./pipeline.js";
import { VIDEO_TABLES, isRecordId, idFilter } from "./store.js";
import { conceptFor, signThumbs as sign } from "./concepts.js";
import { cardSlots, putOnCard, keepSoon } from "./card.js";
import { sb, sbAll, supabaseReady } from "../supabase.js";

export const SIZES = { yt: { label: "YouTube 1280×720", w: 1280, h: 720 }, "4k": { label: "4K for ads (3840×2160)", w: 3840, h: 2160 } };
const BUCKET = "thumbnails";               // private Supabase storage bucket
const STALE_MIN = 15;                      // a job the helper claimed but never finished goes back in the queue
const OPEN = ["queued", "working"];

function tableFor(ws) {
  const t = VIDEO_TABLES[channelFor(ws).table];
  if (!t) throw Object.assign(new Error("No video table for this workspace"), { status: 400 });
  if (!supabaseReady()) throw Object.assign(new Error("Supabase isn't connected"), { status: 503 });
  return t;
}

const base = () => process.env.SUPABASE_URL.replace(/\/+$/, "");

/** The final prompt the helper sends to kie.ai with the concept (and David's headshot) as reference images. */
export function finalPrompt(size, expression) {
  const s = SIZES[size];
  return `Recreate this YouTube thumbnail concept as a finished, high-quality ${s.w}x${s.h} (16:9) image. ` +
    "Keep the same layout, text, colors and composition as the concept image. The person must be the man in the " +
    "headshot reference: same face, identical facial features, skin tone and hair. His clothes stay exactly as in the concept image, " +
    "not those in the headshot. " +
    (expression ? `Expression and styling: ${expression}. ` : "") +
    "Sharp, clean, professional. Spell any text exactly as in the concept. No watermark.";
}

const pub = (j, urls) => j && ({ id: j.id, record_id: j.record_id, video_title: j.video_title, concept_url: j.concept_url,
  size: j.size, size_label: SIZES[j.size]?.label || j.size, status: j.status, error: j.error, credits: j.credits,
  image_url: j.image_path ? urls.get(j.image_path) || null : null, created_at: j.created_at, updated_at: j.updated_at });

/** concept_url -> vidIQ score, for concepts made on the dashboard. A final is redrawn by kie.ai and isn't scored itself. */
async function conceptScores(table) {
  const rows = await q(`SELECT c->>'path' AS path, c->>'score' AS score FROM yt_concept_jobs, jsonb_array_elements(concepts) c WHERE video_table=$1 AND c->>'score' IS NOT NULL`, [table]);
  return new Map(rows.map(r => [`storage:${r.path}`, Number(r.score)]));
}

/** Everything the Thumbnails tab shows for this workspace's channel. */
export async function thumbsBoard(ws) {
  const t = tableFor(ws);
  const rows = await sbAll(t.table, {
    select: "id,airtable_record_id,video_title,working_title,stage,date_added,thumbnail_concept_1,thumbnail_concept_2,thumbnail_concept_3,thumbnail_concept_scores,thumbnail_expression",
    or: "(thumbnail_concept_1.not.is.null,thumbnail_concept_2.not.is.null,thumbnail_concept_3.not.is.null)",
    order: "date_added.desc.nullslast,id"
  });
  const jobs = await q(`SELECT * FROM yt_thumb_jobs WHERE video_table=$1 AND status <> 'discarded' ORDER BY id DESC LIMIT 200`, [t.table]);
  const urls = await sign(jobs.map(j => j.image_path).filter(Boolean));
  const lastAll = await q(`SELECT DISTINCT ON (size) size, credits FROM yt_thumb_jobs WHERE credits IS NOT NULL ORDER BY size, id DESC`);
  const videos = rows.map(r => {
    const id = r.airtable_record_id || r.id, scores = r.thumbnail_concept_scores || {};
    return {
      id, title: r.video_title || r.working_title || "(untitled)", stage: r.stage || "", expression: r.thumbnail_expression || "",
      concepts: [1, 2, 3].map(n => ({ n, url: r[`thumbnail_concept_${n}`], score: scores[n] ?? scores[String(n)] ?? null }))
        .filter(c => /^https:\/\//.test(c.url || ""))
    };
  });
  const scores = await conceptScores(t.table);
  for (const c of videos.flatMap(v => v.concepts)) if (c.score !== null) scores.set(c.url, c.score);
  return {
    channel: t.name, sizes: SIZES, videos,
    jobs: jobs.map(j => ({ ...pub(j, urls), concept_score: scores.get(j.concept_url) ?? null })),
    last_credits: Object.fromEntries(lastAll.map(r => [r.size, Number(r.credits)]))
  };
}

/** One video's finals, for the Create thumbnail panel. */
export async function finalsFor(ws, recordId) {
  const scores = await conceptScores(tableFor(ws).table);
  const jobs = await q(`SELECT * FROM yt_thumb_jobs WHERE video_table=$1 AND record_id=$2 AND status <> 'discarded' ORDER BY id DESC LIMIT 12`, [tableFor(ws).table, recordId]);
  const urls = await sign(jobs.map(j => j.image_path).filter(Boolean)), card = await cardSlots(tableFor(ws).table, recordId);
  return jobs.map(j => ({ ...pub(j, urls), slot: j.image_path ? card.slotOf(j.image_path) : null, concept_score: scores.get(j.concept_url) ?? null }));
}

/** Queue a final. The page has already shown David the price and he confirmed. */
export async function queueFinal(ws, b) {
  const t = tableFor(ws);
  if (!isRecordId(b.record_id)) return { error: "Bad video id", status: 400 };
  if (!SIZES[b.size]) return { error: "Pick a size", status: 400 };
  const fresh = b.concept_job ? await conceptFor(t.table, Number(b.concept_job), Number(b.concept_i)) : null;   // made from the dashboard
  if (b.concept_job && fresh?.record_id !== b.record_id) return { error: "That concept is gone", status: 404 };
  const n = fresh ? 1 : Number(b.concept);
  if (![1, 2, 3].includes(n)) return { error: "Pick a concept", status: 400 };
  const [row] = await sb("GET", `/rest/v1/${t.table}`, { query: {
    select: `id,airtable_record_id,video_title,working_title,thumbnail_concept_${n},thumbnail_expression`, ...idFilter(b.record_id) } });
  const concept = fresh ? fresh.url : row?.[`thumbnail_concept_${n}`];
  if (!row || !/^(https:\/\/|storage:)/.test(concept || "")) return { error: "That concept is no longer on the video", status: 404 };
  const open = await one(`SELECT count(*)::int AS n FROM yt_thumb_jobs WHERE status = ANY($1)`, [OPEN]);
  if (open.n >= 4) return { error: "Four thumbnails are already being made. Wait for those first.", status: 429 };
  const r = await one(`INSERT INTO yt_thumb_jobs(workspace_id, video_table, record_id, video_title, concept_url, size, prompt)
      VALUES($1,$2,$3,$4,$5,$6,$7) RETURNING *`,
    [ws.id, t.table, row.airtable_record_id || row.id, row.video_title || row.working_title || "", concept, b.size,
     finalPrompt(b.size, fresh ? fresh.expression : row.thumbnail_expression)]);
  return { ok: true, job: pub(r, new Map()) };
}

export async function discardFinal(ws, id) {
  // hides it from the gallery; the image stays in storage
  const r = await one(`UPDATE yt_thumb_jobs SET status='discarded', updated_at=now()
      WHERE id=$1 AND video_table=$2 AND status IN ('queued','failed','done') RETURNING id`, [id, tableFor(ws).table]);
  return r ? { ok: true } : { error: "Can't remove that one now", status: 409 };
}

// ------------------------------------------------------------------ the VPS helper's side (bearer token)
/** The helper claims the oldest waiting job. It gets the concept and David's thumbnail headshot as reference images. */
export async function nextFinal() {
  await keepSoon();
  await q(`UPDATE yt_thumb_jobs SET status='queued' WHERE status='working' AND updated_at < now() - interval '${STALE_MIN} minutes'`);
  const r = await one(`UPDATE yt_thumb_jobs SET status='working', updated_at=now()
      WHERE id = (SELECT id FROM yt_thumb_jobs WHERE status='queued' ORDER BY id LIMIT 1) RETURNING *`);
  if (!r) return { job: null };
  const slug = Object.values(VIDEO_TABLES).find(t => t.table === r.video_table)?.slug;
  const [face] = await sb("GET", "/rest/v1/avatars", { query: { select: "image_path", channel: `eq.${slug}`, purpose: "eq.thumbnail", limit: 1 } });
  let headshot = null;
  if (face?.image_path) {
    const [s] = await sb("POST", "/storage/v1/object/sign/avatars", { body: { expiresIn: 3600, paths: [face.image_path] } });
    if (s?.signedURL) headshot = `${base()}/storage/v1${s.signedURL}`;
  }
  const s = SIZES[r.size], stored = r.concept_url.match(/^storage:(.+)$/)?.[1];
  const concept = stored ? (await sign([stored], 3600)).get(stored) : r.concept_url;
  return { job: { id: r.id, size: r.size, width: s.w, height: s.h, aspect_ratio: "16:9", resolution: r.size === "4k" ? "4K" : "1K",
    prompt: r.prompt, image_urls: [concept, headshot].filter(Boolean) } };
}

/** The helper reports back. A good result is copied into Supabase storage now, because kie.ai's link expires. */
export async function finalDone(id, b) {
  const j = await one(`SELECT * FROM yt_thumb_jobs WHERE id=$1 AND status='working'`, [id]);
  if (!j) return { error: "Job not in progress", status: 409 };
  const credits = Number.isFinite(Number(b.credits)) && b.credits !== null && b.credits !== "" ? Number(b.credits) : null;
  const fail = async msg => {
    await q(`UPDATE yt_thumb_jobs SET status='failed', error=$1, credits=$2, updated_at=now() WHERE id=$3`, [String(msg).slice(0, 400), credits, id]);
    return { ok: true, saved: false };
  };
  if (!/^https:\/\//.test(b.result_url || "")) return fail(b.error || "No image came back");
  const img = await fetch(b.result_url);
  if (!img.ok) return fail(`Couldn't download the image from kie.ai (${img.status})`);
  const type = (img.headers.get("content-type") || "").split(";")[0];
  const ext = { "image/jpeg": "jpg", "image/webp": "webp" }[type] || "png";
  const path = `${j.video_table}/${j.record_id}/${j.id}-${j.size}.${ext}`;
  await sb("POST", `/storage/v1/object/${BUCKET}/${path.split("/").map(encodeURIComponent).join("/")}`, {
    body: new Uint8Array(await img.arrayBuffer()), headers: { "content-type": /^image\//.test(type) ? type : "image/png", "x-upsert": "true" } });
  await q(`UPDATE yt_thumb_jobs SET status='done', image_path=$1, error=NULL, credits=$2, updated_at=now() WHERE id=$3`, [path, credits, id]);
  // "Make final" was his pick, so it goes on the card as the YouTube one; the old pick moves to a spare slot. With no room it
  // waits in the gallery, where he can choose. 4K is for ads and too big for YouTube, so it never goes on a card.
  const card = j.size === "yt" ? await putOnCard(j.video_table, j.record_id, { path }, { pick: true }).catch(e => (console.error("card", e.message), null)) : null;
  return { ok: true, saved: true, slot: card?.slot ?? null };
}
