// Multi-view (v1, 2027-01-02): the camera-angle versions David can pick, and the angle pictures he approves before a render.
//   - LAYOUTS is the list the page shows. Each one needs the same id and order in LAYOUTS of multiview.py on the VPS,
//     which refuses an id it doesn't know before anything is spent. To add a version: add it in both places, and a
//     sample picture per new angle (see SAMPLE_DIR).
//   - Pictures belong to an outfit, not a video: one accepted set is used for every later video in that outfit.
//     The VPS helper makes them with kie.ai (prompts live in multiview.py only). Nothing here spends money itself.
//   - queueRender copies the accepted set onto the video (research_extra.multiview_views), where the render looks first,
//     so the render uses exactly the pictures David saw and buys none.
import { q, one } from "./db.js";
import { channelFor } from "./pipeline.js";
import { storeFor, VIDEO_TABLES } from "./store.js";
import { sb, signPaths, savePhoto } from "../supabase.js";

export const PIC_CREDITS = 4;          // kie.ai, Nano Banana 3 at 1K
const MAX_TRACK_S = 200;               // multiview.py: longest audio per clip
const STALE_MIN = 15;                  // a picture the helper claimed but never reported is handed out again (it never pays twice)
const SAMPLE_DIR = "samples/multiview"; // private "avatars" bucket: <angle>.jpg, frames from David's own test videos

/** Angles. `made` = kie.ai makes a picture for it; the others come from the outfit photo for free. */
export const ANGLES = {
  front: { name: "Front", made: false },
  close: { name: "Close-up", made: false },
  wide: { name: "Wide, at the desk", made: true },
  three_quarter: { name: "Side, looking away", made: true, away: true },
  side_eyes: { name: "Side, looking at the camera", made: true },
};
export const LAYOUTS = [
  { id: "v2", name: "Version 2", about: "Front, side and close-up. No wide shot.", order: ["front", "three_quarter", "close", "three_quarter"] },
  { id: "v3", name: "Version 3", about: "All four angles, starting wide.", order: ["wide", "front", "close", "three_quarter"] },
  { id: "v4", name: "Version 4", about: "Wide, front and close-up. You always look at the camera.", order: ["wide", "front", "close", "front"] },
  { id: "v5", name: "Version 5", about: "All four angles. You look at the camera from the side too.", order: ["wide", "front", "close", "side_eyes"] },
];
export const DEFAULT_LAYOUT = "v3";    // what multi-view meant before there was a choice
export const layoutById = id => LAYOUTS.find(l => l.id === id) || null;
export const madeAngles = layout => [...new Set(layout.order)].filter(a => ANGLES[a].made);

/** RunPod clips a layout needs (flat price each). Mirrors estimate_clips() in multiview.py. */
export function layoutClips(layout, chars) {
  const shots = {}, seconds = chars / 16;
  for (const a of layout.order) { const clip = a === "close" ? "front" : a; shots[clip] = (shots[clip] || 0) + 1; }
  return Object.values(shots).reduce((n, s) => n + Math.ceil(seconds * s / layout.order.length / MAX_TRACK_S), 0);
}

async function ready(ws, outfitId) {
  const ch = channelFor(ws), store = await storeFor(ch.table);
  if (store.kind !== "supabase") throw Object.assign(new Error("Multi-view needs renders to read from Supabase"), { status: 400, expose: true });
  const outfit = await store.outfit(outfitId);
  if (!outfit || !outfit.image_path) throw Object.assign(new Error("Pick an outfit for this channel"), { status: 400, expose: true });
  return { outfit, table: VIDEO_TABLES[ch.table] };
}

/** The newest picture per angle that David hasn't discarded. */
async function current(outfitPath) {
  const rows = await q(`SELECT DISTINCT ON (view) * FROM yt_view_jobs WHERE outfit_path=$1 AND status <> 'discarded' ORDER BY view, id DESC`, [outfitPath]);
  return Object.fromEntries(rows.map(r => [r.view, r]));
}

/** Pictures an earlier render already paid for in this outfit: offer them instead of buying the same again. */
async function adopt(ws, outfit, table, have) {
  const missing = Object.keys(ANGLES).filter(a => ANGLES[a].made && !have[a]);
  if (!missing.length) return false;
  const known = await q(`SELECT image_path FROM yt_view_jobs WHERE outfit_path=$1 AND image_path IS NOT NULL`, [outfit.image_path]);
  const seen = new Set(known.map(r => r.image_path));
  const rows = await sb("GET", `/rest/v1/${table.table}`, { query: { select: "id,views:research_extra->multiview_views",
    "research_extra->multiview_views->>source": `eq.${outfit.image_path}`, order: "updated_at.desc", limit: 5 } });
  let added = false;
  for (const a of missing) {
    const path = rows.map(r => r.views?.[a]?.path).find(p => p && !seen.has(p));
    if (!path) continue;
    await q(`INSERT INTO yt_view_jobs(workspace_id, outfit_id, outfit_path, view, status, image_path, note)
      SELECT $1,$2,$3,$4,'done',$5,'From an earlier render' WHERE NOT EXISTS (SELECT 1 FROM yt_view_jobs WHERE outfit_path=$3 AND image_path=$5)`,
      [ws.id, outfit.id, outfit.image_path, a, path]);
    added = true;
  }
  return added;
}

/** Everything the multi-view picker shows for one outfit. */
export async function viewsBoard(ws, outfitId) {
  const { outfit, table } = await ready(ws, outfitId);
  let rows = await current(outfit.image_path);
  if (await adopt(ws, outfit, table, rows)) rows = await current(outfit.image_path);
  const samples = Object.keys(ANGLES).map(a => `${SAMPLE_DIR}/${a}.jpg`);
  const links = await signPaths([...samples, ...Object.values(rows).map(r => r.image_path).filter(Boolean)]);
  return {
    layouts: LAYOUTS.map(l => ({ ...l, makes: madeAngles(l) })), default_layout: DEFAULT_LAYOUT, pic_credits: PIC_CREDITS,
    angles: Object.fromEntries(Object.entries(ANGLES).map(([a, x]) => [a, { ...x, sample: links.get(`${SAMPLE_DIR}/${a}.jpg`) || null }])),
    outfit: { id: outfit.id, image: outfit.image },
    views: Object.fromEntries(Object.entries(rows).map(([a, r]) => [a, { id: r.id, status: r.status, error: r.error, note: r.note,
      image: r.image_path ? links.get(r.image_path) || null : null }])),
  };
}

/** Queue pictures. Without `again`, an angle that already has one (or is being made) is left alone, so nothing is bought twice. */
export async function makeViews(ws, b) {
  const { outfit } = await ready(ws, b.outfit_id);
  const want = [...new Set(Array.isArray(b.views) ? b.views : [])].filter(a => ANGLES[a]?.made);
  if (!want.length) return { error: "Pick an angle to make", status: 400 };
  const have = await current(outfit.image_path), queued = [];
  for (const a of want) {
    const s = have[a]?.status;
    if (["queued", "working"].includes(s) || (!b.again && ["done", "accepted"].includes(s))) continue;
    // one open picture per outfit and angle (unique index), so a double click can't order two
    const r = await one(`INSERT INTO yt_view_jobs(workspace_id, outfit_id, outfit_path, view) VALUES($1,$2,$3,$4) ON CONFLICT DO NOTHING RETURNING id`,
      [ws.id, outfit.id, outfit.image_path, a]);
    if (r) queued.push(a);
  }
  return { ok: true, queued };
}

/** David accepts the pictures he was looking at (by id, so one that changed meanwhile isn't accepted unseen). */
export async function acceptViews(ws, b) {
  const ids = (Array.isArray(b.ids) ? b.ids : []).map(Number).filter(Number.isInteger);
  if (!ids.length) return { error: "Nothing to accept", status: 400 };
  const rows = await q(`UPDATE yt_view_jobs SET status='accepted', updated_at=now() WHERE id = ANY($1::int[]) AND workspace_id=$2
    AND status IN ('done','accepted') AND image_path IS NOT NULL RETURNING id`, [ids, ws.id]);
  return rows.length === ids.length ? { ok: true } : { error: "One of those pictures changed. Look again, then accept.", status: 409 };
}

/** Discarding a new picture brings back the one before it, if there was one. */
export async function discardView(ws, id) {
  const r = await one(`UPDATE yt_view_jobs SET status='discarded', updated_at=now()
    WHERE id=$1 AND workspace_id=$2 AND status IN ('queued','done','failed') RETURNING id`, [id, ws.id]);
  return r ? { ok: true } : { error: "Can't remove that one now", status: 409 };
}

/** For queueRender: the accepted pictures in the shape multiview.py reads, or null if any isn't accepted yet. */
export async function acceptedViews(outfitPath, layout) {
  const have = await current(outfitPath), out = { source: outfitPath };
  for (const a of madeAngles(layout)) {
    if (have[a]?.status !== "accepted") return null;
    out[a] = { path: have[a].image_path, credits: have[a].credits === null ? null : Number(have[a].credits) };
  }
  return out;
}

// ------------------------------------------------------------------ the VPS helper's side (bearer token)
export async function nextView() {
  await q(`UPDATE yt_view_jobs SET status='queued' WHERE status='working' AND updated_at < now() - interval '${STALE_MIN} minutes'`);
  const r = await one(`UPDATE yt_view_jobs SET status='working', updated_at=now()
    WHERE id = (SELECT id FROM yt_view_jobs WHERE status='queued' ORDER BY id LIMIT 1 FOR UPDATE SKIP LOCKED) RETURNING *`);
  if (!r) return { job: null };
  const image_url = (await signPaths([r.outfit_path])).get(r.outfit_path);
  if (!image_url) {
    await q(`UPDATE yt_view_jobs SET status='failed', error='The outfit photo could not be opened, so nothing was made or charged' WHERE id=$1`, [r.id]);
    return { job: null };
  }
  return { job: { id: r.id, view: r.view, image_url } };
}

export async function viewDone(id, b) {
  const j = await one(`SELECT * FROM yt_view_jobs WHERE id=$1 AND status='working'`, [id]);
  if (!j) return { error: "Job not in progress", status: 409 };
  const credits = Number(b.credits) || null;
  const fail = async msg => {
    await q(`UPDATE yt_view_jobs SET status='failed', error=$1, credits=$2, updated_at=now() WHERE id=$3`, [String(msg).slice(0, 400), credits, id]);
    return { ok: true, saved: false };
  };
  if (!/^https:\/\//.test(b.result_url || "")) return fail(b.error || "No image came back");
  const img = await fetch(b.result_url);
  if (!img.ok) return fail(`Couldn't download the picture from kie.ai (${img.status})`);
  const path = `${j.outfit_path.split("/")[0]}/multiview/outfits/${j.outfit_id}/${j.view}-${j.id}.png`;
  await savePhoto(path, new Uint8Array(await img.arrayBuffer()), "image/png");
  await q(`UPDATE yt_view_jobs SET status='done', image_path=$1, error=NULL, credits=$2, updated_at=now() WHERE id=$3`, [path, credits, id]);
  return { ok: true, saved: true };
}
