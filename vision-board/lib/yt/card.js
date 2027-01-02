// The thumbnails on a video's card (v1, 2027-01-02): columns thumbnail_concept_1..3 of the two video tables.
//   - Slot 1 is David's final pick. Limitless Edit v2 reads it when it uploads to YouTube. Slots 2 and 3 are other versions.
//   - A slot holds one https link straight to a PNG or JPG (16:9, at least 1280x720) that opens without signing in.
//   - The picture itself is in our private bucket "thumbnails"; the card gets a signed link that works for LINK_YEARS.
//   - Nothing is ever dropped from a card by itself: a new picture takes an empty slot, a new pick swaps places with the old
//     one, and with all three full David is asked. Scores (thumbnail_concept_scores) move along with their picture.
// Links that a skill saved straight on a card are copied to the bucket and swapped for our own link (keepCard). Neon
// yt_card_links remembers every outside link, so the original is never lost; state "held" = copied, but the link on the
// card stays as it is until David agrees.
import { q, one } from "./db.js";
import { channelFor } from "./pipeline.js";
import { VIDEO_TABLES, isRecordId, idFilter } from "./store.js";
import { sb, sbAll, supabaseReady } from "../supabase.js";

const BUCKET = "thumbnails", LINK_YEARS = 5, YEAR = 365 * 86400;
const COLS = [1, 2, 3].map(n => `thumbnail_concept_${n}`);
const SELECT = `id,airtable_record_id,video_title,working_title,format,updated_at,thumbnail_concept_scores,${COLS.join(",")}`;
const say = (msg, status = 409) => Object.assign(new Error(msg), { status, expose: true });
const base = () => process.env.SUPABASE_URL.replace(/\/+$/, "");
const title = r => r.video_title || r.working_title || "(untitled)";

/** The path in our bucket when a link is one of ours, else null. */
export function ownPath(link) {
  const start = `${base()}/storage/v1/object/sign/${BUCKET}/`;
  return String(link || "").startsWith(start) ? decodeURIComponent(link.slice(start.length).split("?")[0]) : null;
}
/** A link of ours that stops working within a year is renewed. */
function endsSoon(link) {
  try { return JSON.parse(atob(link.split("token=")[1].split(".")[1].replace(/-/g, "+").replace(/_/g, "/"))).exp < Date.now() / 1000 + YEAR; }
  catch { return false; }
}
async function longLink(path) {
  const [r] = await sb("POST", `/storage/v1/object/sign/${BUCKET}`, { body: { expiresIn: LINK_YEARS * YEAR, paths: [path] } });
  if (!r?.signedURL) throw say("That picture is no longer in storage", 404);
  return `${base()}/storage/v1${r.signedURL}`;
}

/** {type, w, h} read from the picture's own bytes (a link's name or content type can be wrong), or null. */
export function imageInfo(b) {
  const v = new DataView(b.buffer, b.byteOffset, b.byteLength);
  if (b.length >= 24 && v.getUint32(0) === 0x89504e47) return { type: "image/png", ext: "png", w: v.getUint32(16), h: v.getUint32(20) };
  if (b.length < 4 || v.getUint16(0) !== 0xffd8) return null;
  for (let i = 2; i + 9 < b.length;) {
    if (b[i] !== 0xff) return null;
    const m = b[i + 1];
    if (m === 0xff) { i++; continue; }
    if (m >= 0xc0 && m <= 0xcf && ![0xc4, 0xc8, 0xcc].includes(m)) return { type: "image/jpeg", ext: "jpg", h: v.getUint16(i + 5), w: v.getUint16(i + 7) };
    i += 2 + v.getUint16(i + 2);
  }
  return null;
}
/** Open a link the way YouTube's uploader would: no sign-in. {bytes, info} or {why}. */
async function openPicture(link) {
  let bytes;
  try {
    const res = await fetch(link, { signal: AbortSignal.timeout(15000) });
    if (!res.ok) return { why: `its link no longer opens (${res.status})`, gone: [403, 404, 410].includes(res.status) };
    bytes = new Uint8Array(await res.arrayBuffer());
  } catch { return { why: "its link didn't answer" }; }
  const info = imageInfo(bytes);
  if (!info) return { why: "its link isn't a PNG or JPG picture" };
  if (info.w < 1280 || info.h < 720) return { why: `the picture is only ${info.w}x${info.h}` };
  if (Math.abs(info.w / info.h - 16 / 9) > 0.03) return { why: `the picture isn't 16:9 (${info.w}x${info.h})` };
  return { bytes, info };
}

// ---- reading and saving a card
const rowOf = async (table, id) => (await sb("GET", `/rest/v1/${table}`, { query: { select: SELECT, ...idFilter(id) } }))[0];
const slotsOf = row => COLS.map((c, i) => ({ url: row[c] || null, score: row.thumbnail_concept_scores?.[i + 1] ?? null }));
/** Only if nobody changed the card since it was read, so two saves at once can't push a picture off it. */
async function save(table, row, slots) {
  const scores = Object.fromEntries(slots.flatMap((s, i) => s.url && s.score !== null ? [[i + 1, s.score]] : []));
  const body = { ...Object.fromEntries(COLS.map((c, i) => [c, slots[i].url])), thumbnail_concept_scores: Object.keys(scores).length ? scores : null };
  const [saved] = await sb("PATCH", `/rest/v1/${table}`, { query: { id: `eq.${row.id}`, updated_at: `eq.${row.updated_at}`, select: SELECT }, body });
  if (!saved) throw say("This card was just changed somewhere else. Try again.");
  return saved;
}

/** What is on a card: [{slot, url, score}] and which slot holds a given picture of ours. */
export async function cardSlots(table, id) {
  const row = await rowOf(table, id), s = row ? slotsOf(row) : [];
  return { slots: s.map((x, i) => ({ slot: i + 1, ...x })), slotOf: path => 1 + s.findIndex(x => x.url && ownPath(x.url) === path) || null };
}

/** Put a picture on a card. from: {path, score} in our bucket, or {slot} already on the card.
 *  pick = it goes on YouTube (slot 1). Without pick it only ever takes an empty spare slot.
 *  Returns {slot}, or {full: true} when something would have to come off the card (`replace`: 2 or 3 says which). */
export async function putOnCard(table, id, from, { pick = false, replace = null } = {}) {
  const row = await rowOf(table, id);
  if (!row) throw say("That video is no longer in Supabase", 404);
  const s = slotsOf(row), at = from.slot ? from.slot - 1 : s.findIndex(x => x.url && ownPath(x.url) === from.path);
  if (at >= 0 && !s[at]?.url) throw say("That slot is empty", 404);
  if (at === 0 || (at > 0 && !pick)) return { slot: at + 1 };
  const item = at > 0 ? s[at] : { url: await longLink(from.path), score: from.score ?? null };
  const p = await openPicture(item.url);
  if (p.why) throw say(`Not put on the card: ${p.why}.`);
  let free = at > 0 ? at : [1, 2].find(i => !s[i].url) ?? -1;
  if (pick && !s[0].url) { if (at > 0) s[at] = { url: null, score: null }; s[0] = item; }
  else {
    if (free < 0 && pick && [2, 3].includes(replace)) free = replace - 1;
    if (free < 0) return { slot: null, full: true };
    if (pick) { s[free] = s[0]; s[0] = item; } else s[free] = item;
  }
  await save(table, row, s);
  return { slot: pick ? 1 : free + 1 };
}

/** A picture link that came with a script (YSM). It becomes the pick on a card without one; else it waits in a spare slot. */
export async function putLink(table, id, link) {
  const row = await rowOf(table, id), s = slotsOf(row);
  if (s.some(x => x.url === link)) return { slot: 1 + s.findIndex(x => x.url === link) };
  const free = [0, 1, 2].find(i => !s[i].url);
  if (free === undefined) return { slot: null, full: true };
  s[free] = { url: link, score: null };
  await keepCard(table, await save(table, row, s)).catch(e => console.error("card picture", e.message));   // tried again later
  return { slot: free + 1 };
}

// ---- our own copy of every picture
const note = (url, path, state, error = null) => q(`INSERT INTO yt_card_links(url, path, state, error, checked_at) VALUES($1,$2,$3,$4,now())
  ON CONFLICT(url) DO UPDATE SET path=COALESCE(EXCLUDED.path, yt_card_links.path), state=EXCLUDED.state, error=EXCLUDED.error, checked_at=now()`, [url, path, state, error]);

/** Copy the card's outside pictures into our bucket and put our own links on it. hold = copy only, leave the card alone. */
export async function keepCard(table, row, { hold = false } = {}) {
  const s = slotsOf(row), out = { copied: 0, linked: 0, failed: [] };
  for (const [i, x] of s.entries()) {
    const own = ownPath(x.url);
    if (!/^https:\/\//.test(x.url || "") || (own && !endsSoon(x.url))) continue;
    if (own) { x.url = await longLink(own); out.linked++; continue; }
    const known = await one(`SELECT *, checked_at > now() - interval '1 day' AS fresh FROM yt_card_links WHERE url=$1`, [x.url]);
    if (known?.state === "held" || (known?.state === "failed" && known.fresh && !hold)) continue;
    let path = known?.path;
    if (!path) {
      const p = await openPicture(x.url);
      if (p.why) { await note(x.url, null, "failed", p.why); out.failed.push({ title: title(row), slot: i + 1, why: p.why }); continue; }
      const hash = [...new Uint8Array(await crypto.subtle.digest("SHA-256", p.bytes))].slice(0, 8).map(n => n.toString(16).padStart(2, "0")).join("");
      path = `${table}/${row.airtable_record_id || row.id}/card-${hash}.${p.info.ext}`;
      await sb("POST", `/storage/v1/object/${BUCKET}/${path}`, { body: p.bytes, headers: { "content-type": p.info.type, "x-upsert": "true" } });   // same name = same picture
      out.copied++;
    }
    await note(x.url, path, hold ? "held" : "linked");
    if (!hold) { x.url = await longLink(path); out.linked++; }
  }
  if (out.linked) await save(table, row, s);
  return out;
}

/** Every card in both channels, a few at a time. mode "hold" copies what is there now; "release" lets the held links be swapped. */
export async function keepAll({ mode = null, limit = 5 } = {}) {
  // a hold run keeps the helper's own pass away for 5 minutes, so it can't swap a link this run hasn't reached yet
  if (mode === "hold") await q(`INSERT INTO yt_helper_seen(name, seen_at) VALUES('card-links', now()) ON CONFLICT(name) DO UPDATE SET seen_at=now()`);
  if (mode === "release") await q(`UPDATE yt_card_links SET state='ready' WHERE state='held'`);
  const known = new Map((await q(`SELECT url, state, checked_at > now() - interval '1 day' AS fresh FROM yt_card_links`)).map(r => [r.url, r]));
  const todo = url => { if (!/^https:\/\//.test(url || "")) return false; if (ownPath(url)) return endsSoon(url); const k = known.get(url); return !k || k.state === "ready" || k.state === "linked" || (k.state === "failed" && !k.fresh); };
  const out = { copied: 0, linked: 0, failed: [], left: 0 };
  for (const { table } of Object.values(VIDEO_TABLES)) {
    const rows = (await sbAll(table, { select: SELECT, or: `(${COLS.map(c => `${c}.not.is.null`).join(",")})`, order: "id" })).filter(r => COLS.some(c => todo(r[c])));
    for (const row of rows) {
      if (limit-- <= 0) { out.left++; continue; }
      const r = await keepCard(table, row, { hold: mode === "hold" }).catch(e => ({ copied: 0, linked: 0, failed: [{ title: title(row), why: e.message }] }));
      out.copied += r.copied; out.linked += r.linked; out.failed.push(...r.failed);
    }
  }
  return out;
}
/** Called while the VPS helper polls: at most every 5 minutes, and only once the cards that were there before are on hold. */
export async function keepSoon() {
  try {
    if (!(await one(`SELECT 1 AS x FROM yt_card_links LIMIT 1`))) return;
    const turn = await one(`INSERT INTO yt_helper_seen(name, seen_at) VALUES('card-links', now()) ON CONFLICT(name) DO UPDATE SET seen_at=now()
      WHERE yt_helper_seen.seen_at < now() - interval '5 minutes' RETURNING name`);
    if (turn) await keepAll();
  } catch (e) { console.error("card pictures", e.message); }
}

// ---- before production
/** Has this video a YouTube thumbnail that opens? Pictures still waiting beside the card are put on it first. {ok} or {ok: false, why}. */
export async function checkCard(table, id) {
  let row = await rowOf(table, id);
  if (!row || row.format === "Shorts") return { ok: true };
  await keepCard(table, row).catch(e => console.error("card picture", e.message));
  const key = [row.id, row.airtable_record_id || row.id];
  const waiting = [...(await q(`SELECT image_path AS path FROM yt_thumb_jobs WHERE video_table=$1 AND record_id = ANY($2) AND status='done' AND size='yt' AND image_path IS NOT NULL ORDER BY id DESC LIMIT 3`, [table, key])),
    ...(await q(`SELECT c->>'path' AS path, c->>'score' AS score FROM yt_concept_jobs, jsonb_array_elements(concepts) c WHERE video_table=$1 AND record_id = ANY($2) AND status='done'
      AND c->>'path' IS NOT NULL AND COALESCE(c->>'discarded','') <> 'true' ORDER BY id DESC LIMIT 3`, [table, key]))];
  for (const w of waiting) {
    const r = await putOnCard(table, row.id, { path: w.path, score: w.score == null ? null : Number(w.score) }).catch(e => (console.error("card picture", e.message), {}));
    if (r.full) break;
  }
  row = await rowOf(table, id);
  const [first, ...rest] = slotsOf(row), others = rest.filter(x => x.url).length;
  const why = !first.url ? "no thumbnail is picked for YouTube" : (await openPicture(first.url)).why;
  return why ? { ok: false, why: `"${title(row)}" has no working YouTube thumbnail: ${why}.${others ? ` ${others === 1 ? "One other version is" : `${others} other versions are`} on its card to pick from.` : ""}` } : { ok: true };
}

/** "Use on YouTube". b: {record_id, slot | concept_job + concept_i | final, replace}. */
export async function pickForCard(ws, b) {
  const t = VIDEO_TABLES[channelFor(ws).table];
  if (!t || !supabaseReady()) return { error: "Supabase isn't connected", status: 503 };
  if (!isRecordId(b.record_id)) return { error: "Bad video id", status: 400 };
  let from = null;
  if (b.slot) from = [1, 2, 3].includes(b.slot) ? { slot: b.slot } : null;
  else if (b.final) {
    const j = await one(`SELECT image_path FROM yt_thumb_jobs WHERE id=$1 AND video_table=$2 AND record_id=$3 AND status='done' AND size='yt'`, [Number(b.final) || 0, t.table, b.record_id]);
    from = j?.image_path ? { path: j.image_path } : null;
  } else if (b.concept_job) {
    const j = await one(`SELECT concepts FROM yt_concept_jobs WHERE id=$1 AND video_table=$2 AND record_id=$3 AND status='done'`, [Number(b.concept_job) || 0, t.table, b.record_id]), c = j?.concepts?.[Number(b.concept_i)];
    from = c?.path ? { path: c.path, score: c.score } : null;
  }
  if (!from) return { error: "That thumbnail is gone", status: 404 };
  return putOnCard(t.table, b.record_id, from, { pick: true, replace: b.replace });
}
