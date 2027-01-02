// Create thumbnail (v1, 2027-01-02): David picks a video and how many concepts he wants (1 to 3); the VPS helper has Claude
// design them and vidIQ draw them, wearing the video's outfit, from his real photos. Nothing here spends money itself.
//   - vidIQ charges per picture, so the count he picked is the most that can be ordered: the helper enforces it.
//   - A run that stops halfway is never restarted by itself, because its pictures may already be paid for.
//   - Each picture is copied to our storage and put on the card at once, in an empty spare slot (2 or 3). Slot 1, the one that
//     goes on YouTube, only changes when he picks (lib/yt/card.js).
import { q, one } from "./db.js";
import { channelFor } from "./pipeline.js";
import { storeFor, VIDEO_TABLES, isRecordId, idFilter } from "./store.js";
import { cardSlots, putOnCard } from "./card.js";
import { sb, signPaths, supabaseReady } from "../supabase.js";

export const CONCEPT_CREDITS = 22;      // vidIQ credits per thumbnail, read from vidIQ's tool description 2027-01-01
const MAX = 3, STALE_MIN = 25, OPEN = ["queued", "working"], BUCKET = "thumbnails";
const BRAND = {
  "tech-that-pays": "Tech That Pays: near-black navy #0A0E1A background, red #FF0000 accent, white text, bold Poppins lettering",
  "limitless-mortgages": "Limitless Mortgages: navy #0A2540 background, gold #FFCC00 accent, white text, bold Inter or Playfair Display lettering",
};

function tableFor(ws) {
  const t = VIDEO_TABLES[channelFor(ws).table];
  if (!t) throw Object.assign(new Error("No video table for this workspace"), { status: 400, expose: true });
  if (!supabaseReady()) throw Object.assign(new Error("Supabase isn't connected"), { status: 503, expose: true });
  return t;
}
const base = () => process.env.SUPABASE_URL.replace(/\/+$/, "");
export async function signThumbs(paths, seconds = 6 * 3600) {
  if (!paths.length) return new Map();
  const rows = await sb("POST", `/storage/v1/object/sign/${BUCKET}`, { body: { expiresIn: seconds, paths } });
  return new Map(rows.filter(r => r.signedURL).map(r => [r.path, `${base()}/storage/v1${r.signedURL}`]));
}
const expire = () => q(`UPDATE yt_concept_jobs SET status='failed', error='It stopped before finishing. vidIQ credits may have been used, so it was not started again.', updated_at=now()
  WHERE status='working' AND updated_at < now() - interval '${STALE_MIN} minutes'`);

/** The clothes he can wear in a thumbnail. First and default: this video's own outfit, or the channel's default outfit
 *  (what the video will be rendered in) when none has been picked for it yet. */
async function clothesFor(ws, row) {
  const outfits = await (await storeFor(channelFor(ws).table)).outfits("16:9");
  const list = outfits.filter(o => o.image_path).map(o => ({ id: o.id, name: o.name, image: o.image, path: o.image_path, main: o.default }));
  const own = row.render_image_path;
  let first = own ? list.find(o => o.path === own) : list.find(o => o.main) || list[0];
  if (own && !first) first = { id: "video", name: "This video's outfit", image: (await signPaths([own])).get(own) || null, path: own };
  return first ? [first, ...list.filter(o => o !== first)] : [];
}

/** Concept runs for this channel, or for one video. */
export async function conceptList(ws, recordId) {
  await expire();
  const t = tableFor(ws);
  if (recordId && !isRecordId(recordId)) return { error: "Bad video id", status: 400 };
  const jobs = await q(`SELECT * FROM yt_concept_jobs WHERE video_table=$1 AND status <> 'discarded' AND ($2::text IS NULL OR record_id=$2) ORDER BY id DESC LIMIT 60`,
    [t.table, recordId || null]);
  const [video] = recordId ? await sb("GET", `/rest/v1/${t.table}`, { query: { select: "id,render_image_path", ...idFilter(recordId) } }) : [];
  const clothes = video ? (await clothesFor(ws, video)).map(({ id, name, image }) => ({ id, name, image })) : [];
  const card = video ? await cardSlots(t.table, recordId) : null;
  const live = j => (j.concepts || []).map((c, i) => ({ ...c, i })).filter(c => !c.discarded);
  const urls = await signThumbs(jobs.flatMap(j => live(j).map(c => c.path)).filter(Boolean));
  const paid = await one(`SELECT credits FROM yt_thumb_jobs WHERE size='yt' AND credits IS NOT NULL ORDER BY id DESC LIMIT 1`);   // what the last final really cost
  return { credits_each: CONCEPT_CREDITS, final_credits: paid ? Number(paid.credits) : null, max: MAX, card: card?.slots || null, clothes, clothes_picked: !!video?.render_image_path, jobs: jobs.map(j => ({ id: j.id, record_id: j.record_id, title: j.video_title, count: j.count, note: j.note,
    status: j.status, stage: j.stage, error: j.error, created_at: j.created_at,
    concepts: live(j).map(c => ({ i: c.i, slot: card?.slotOf(c.path) ?? null, image: urls.get(c.path) || null, score: c.score ?? null, label: c.label || "", text: c.text || "", why: c.why || "" })) }))
    .filter(j => OPEN.includes(j.status) || j.status === "failed" || j.concepts.length) };
}

/** Long-form videos to pick from on the Thumbnails tab. */
export async function conceptVideos(ws) {
  const rows = await sb("GET", `/rest/v1/${tableFor(ws).table}`, { query: { select: "id,airtable_record_id,video_title,working_title,stage",
    format: "eq.Long Form", stage: "neq.Delete", order: "date_added.desc.nullslast,id", limit: 150 } });
  return { videos: rows.filter(r => r.video_title || r.working_title).map(r => ({ id: r.airtable_record_id || r.id, title: r.video_title || r.working_title, stage: r.stage })) };
}

/** Queue a run. The button he pressed showed the price for this count. */
export async function queueConcepts(ws, b) {
  const t = tableFor(ws), count = Number(b.count);
  if (!isRecordId(b.record_id)) return { error: "Pick a video", status: 400 };
  if (!Number.isInteger(count) || count < 1 || count > MAX) return { error: `Pick 1 to ${MAX} thumbnails`, status: 400 };
  await expire();
  const [row] = await sb("GET", `/rest/v1/${t.table}`, { query: { select: "id,airtable_record_id,video_title,working_title,format,render_image_path", ...idFilter(b.record_id) } });
  if (!row) return { error: "That video is no longer in Supabase", status: 404 };
  if (row.format === "Shorts") return { error: "Thumbnails are for long-form videos", status: 400 };
  const title = row.video_title || row.working_title;
  if (!title) return { error: "Give this video a title first", status: 400 };
  const clothes = await clothesFor(ws, row), wear = b.outfit_id ? clothes.find(o => o.id === b.outfit_id) : clothes[0];
  if (b.outfit_id && !wear) return { error: "That outfit is gone. Pick another.", status: 400 };
  // one open run per video (unique index), so a double click can't pay twice
  const r = await one(`INSERT INTO yt_concept_jobs(workspace_id, video_table, record_id, video_title, count, note, outfit_path) VALUES($1,$2,$3,$4,$5,$6,$7) ON CONFLICT DO NOTHING RETURNING id`,
    [ws.id, t.table, row.airtable_record_id || row.id, title, count, String(b.note || "").trim().slice(0, 500) || null, wear?.path || null]);
  return r ? { ok: true, id: r.id } : { error: "Thumbnails are already being made for this video", status: 409 };
}

/** Hide one concept, or a whole run that failed or hasn't started. */
export async function discardConcept(ws, id, i) {
  const t = tableFor(ws).table;
  if (i === null) {
    const r = await one(`UPDATE yt_concept_jobs SET status='discarded', updated_at=now() WHERE id=$1 AND video_table=$2 AND status IN ('queued','failed') RETURNING id`, [id, t]);
    return r ? { ok: true } : { error: "Can't remove that one now", status: 409 };
  }
  const r = await one(`UPDATE yt_concept_jobs SET concepts = jsonb_set(concepts, ARRAY[$3::text,'discarded'], 'true'::jsonb), updated_at=now()
    WHERE id=$1 AND video_table=$2 AND status='done' AND jsonb_array_length(concepts) > $3::int RETURNING id`, [id, t, String(i)]);
  return r ? { ok: true } : { error: "That concept is gone", status: 404 };
}

/** For "Make final": where the concept image is, and what it shows. */
export async function conceptFor(table, id, i) {
  const j = await one(`SELECT * FROM yt_concept_jobs WHERE id=$1 AND video_table=$2 AND status='done'`, [id, table]), c = j?.concepts?.[i];
  return c && !c.discarded && c.path ? { record_id: j.record_id, title: j.video_title, url: `storage:${c.path}`, expression: c.expression || null } : null;
}

// ------------------------------------------------------------------ the VPS helper's side (bearer token)
export async function nextConcepts() {
  await expire();
  const r = await one(`UPDATE yt_concept_jobs SET status='working', stage='Reading the script', updated_at=now()
    WHERE id = (SELECT id FROM yt_concept_jobs WHERE status='queued' ORDER BY id LIMIT 1 FOR UPDATE SKIP LOCKED) RETURNING *`);
  if (!r) return { job: null };
  const stop = async msg => { await q(`UPDATE yt_concept_jobs SET status='failed', error=$1, updated_at=now() WHERE id=$2`, [msg, r.id]); return { job: null }; };
  const t = Object.values(VIDEO_TABLES).find(x => x.table === r.video_table);
  const [[row], [face]] = await Promise.all([
    sb("GET", `/rest/v1/${r.video_table}`, { query: { select: "script_json,hook_category,differentiation_angle,keywords", ...idFilter(r.record_id) } }),
    sb("GET", "/rest/v1/avatars", { query: { select: "image_path", channel: `eq.${t.slug}`, purpose: "eq.thumbnail", limit: 1 } })]);
  const face_url = face?.image_path ? (await signPaths([face.image_path])).get(face.image_path) : null;
  if (!face_url) return stop("Your thumbnail headshot could not be opened, so nothing was made or charged");
  const outfit_url = r.outfit_path ? (await signPaths([r.outfit_path])).get(r.outfit_path) : null;
  if (r.outfit_path && !outfit_url) return stop("The outfit photo could not be opened, so nothing was made or charged");
  let s = row?.script_json; if (typeof s === "string") try { s = JSON.parse(s); } catch { s = null; }
  const script = (s?.segments || []).map(x => x.script || x.text || "").join("\n\n").slice(0, 7000);
  return { job: { id: r.id, title: r.video_title, channel: t.name, brand: BRAND[t.slug], count: r.count, note: r.note, script, face_url, outfit_url,
    hook: row?.hook_category || null, angle: row?.differentiation_angle || null, keywords: row?.keywords || null } };
}

export async function conceptProgress(id, b) {
  const r = await one(`UPDATE yt_concept_jobs SET stage=$1, updated_at=now() WHERE id=$2 AND status='working' RETURNING id`, [String(b.text || "").slice(0, 160), id]);
  return r ? { ok: true } : { error: "Job not in progress", status: 409 };
}

/** {concepts: [{image_url, score, label, text, expression, why}], error?}. Images are copied to our storage at once. */
export async function conceptsDone(id, b) {
  const j = await one(`SELECT * FROM yt_concept_jobs WHERE id=$1 AND status='working'`, [id]);
  if (!j) return { error: "Job not in progress", status: 409 };
  const str = (v, n) => String(v ?? "").slice(0, n), lost = [];
  const made = await Promise.all((Array.isArray(b.concepts) ? b.concepts : []).slice(0, MAX).map(async (c, n) => {
    try {
      if (!/^https:\/\//.test(c.image_url || "")) throw new Error("no link");
      const img = await fetch(c.image_url);
      if (!img.ok) throw new Error(`HTTP ${img.status}`);
      const type = (img.headers.get("content-type") || "").split(";")[0], ok = /^image\/(png|jpeg|webp)$/.test(type) ? type : "image/png";
      const path = `${j.video_table}/${j.record_id}/concept-${j.id}-${n + 1}.${ok.split("/")[1].replace("jpeg", "jpg")}`;
      await sb("POST", `/storage/v1/object/${BUCKET}/${path}`, { body: new Uint8Array(await img.arrayBuffer()), headers: { "content-type": ok, "x-upsert": "true" } });
      const score = Number(c.score);
      return { path, source_url: c.image_url, score: c.score != null && Number.isFinite(score) ? score : null, label: str(c.label, 80), text: str(c.text, 120),
        expression: str(c.expression, 300), why: str(c.why, 300) };
    } catch (e) { console.error("concept image", e.message); lost.push(c.image_url || "(no link)"); return null; }
  }));
  const concepts = made.filter(Boolean);
  const short = concepts.length < j.count ? `${concepts.length} of ${j.count} came back.` : "";
  const error = concepts.length ? short || null : str(b.error || (lost.length ? `The picture was made but couldn't be saved. Its link: ${lost[0]}` : "No thumbnail came back"), 500);
  await q(`UPDATE yt_concept_jobs SET status=$1, concepts=$2::jsonb, error=$3, stage=NULL, updated_at=now() WHERE id=$4`,
    [concepts.length ? "done" : "failed", JSON.stringify(concepts), error, id]);
  const slots = [];
  for (const c of concepts) slots.push((await putOnCard(j.video_table, j.record_id, c).catch(e => (console.error("card", e.message), null)))?.slot ?? null);
  return { ok: true, saved: concepts.length, slots };
}
