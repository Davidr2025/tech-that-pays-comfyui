// Ideas (v1, 2026-12-21; shown on the Production board since 2026-12-31): every video idea, whatever its source, is a video record at Stage "Ideas"
// (in Supabase or Airtable: store.js follows the switch). Sources:
//   - YSM / VidIQ research skill (writes there itself; older records have Idea Source blank)
//   - Outlier feed: "Add to ideas" on a Today's ideas card (ideaToPipeline in api/yt.js)
//   - My idea: the New idea form on the Ideas board
// "Script it" moves a record to Stage "Scripting", where the existing script → Start Production → render flow takes over.
// Only the two long-form tables have Ideas/Scripting stages; the Shorts tables start at Production, so a short idea
// is kept in the long table with Planned Format = Short.
import { storeFor, isRecordId } from "./store.js";

const CHANNELS = {
  tech: { table: "tblLeJUl8iwpcpDXq", label: "Tech That Pays" },
  mortgage: { table: "tbl88nDLHsYQaQjzs", label: "Mortgages, Money & Wealth" },
};
const IDEA_STAGES = ["Ideas", "Idea"];            // the Mortgage table also has a stray "Idea"
const MOVABLE_STAGES = ["Ideas", "Scripting", "Delete"];   // all the board may set (Delete = the pipeline's review-before-deleting column)
const SOURCES = ["YSM / VidIQ", "Outlier feed", "My idea"];
const FORMATS = ["Long", "Short", "Both"];
const FIELDS = ["Video Title", "Stage", "Idea Source", "Planned Format", "Topic Notes", "Keywords", "Differentiation Angle",
  "Title Option 2", "Title Option 3", "Outlier Reference", "Idea Score", "VidIQ Title Score", "Date Added"];

/** Which content table a YouTube Research workspace feeds. */
export function channelFor(ws) {
  return /mortgage/i.test(`${ws.name} ${ws.niche || ""}`) ? CHANNELS.mortgage : CHANNELS.tech;
}

const today = () => new Intl.DateTimeFormat("en-CA", { timeZone: "America/Toronto" }).format(new Date());

function toItem(r, store) {
  const f = r.fields || {};
  return {
    id: r.id, title: f["Video Title"] || "(untitled)", stage: f.Stage || "", source: f["Idea Source"] || "YSM / VidIQ",
    format: f["Planned Format"] || "Long", notes: f["Topic Notes"] || "", keywords: f.Keywords || "", angle: f["Differentiation Angle"] || "",
    alt_titles: [f["Title Option 2"], f["Title Option 3"]].filter(Boolean), reference: f["Outlier Reference"] || "",
    idea_score: f["Idea Score"] ?? null, vidiq_title_score: f["VidIQ Title Score"] ?? null, date: f["Date Added"] || r.createdTime?.slice(0, 10) || "",
    url: store.url(r.id),
  };
}

// Production board (2026-12-31): the pipeline record is the one source of truth and the board is a view of its stages,
// so it always matches the Video pipeline board. Research, Idea Bank and Delete are not on it.
const BOARD_COLUMNS = [
  ["waiting", "Waiting for script", ["Ideas", "Idea", "Title", "Thumbnail"]],
  ["scripted", "Script ready", ["Scripting"]],
  ["producing", "In production", ["Start Production", "Production", "Creation In Progress", "Render Failed", "Editing"]],
  ["live", "Done / Live", ["Done", "Live", "Tracking"]],
];
const BOARD_FIELDS = [...FIELDS, "Final Thumbnail URL", "Thumbnail Concept 1", "Final Video URL", "Published Video URL", "Content Machine Script"];
const WAITING_STAGES = BOARD_COLUMNS[0][2];
const url = s => (/^https?:\/\//.test(s || "") ? s : null);
/** The YouTube video a reference points at: a watch / youtu.be / shorts link, or a bare id with a digit in it. */
export function ytId(ref) {
  const s = String(ref || "").trim();
  const m = s.match(/(?:[?&]v=|youtu\.be\/|\/shorts\/)([\w-]{11})/);
  return m ? m[1] : /^[\w-]{11}$/.test(s) && /\d/.test(s) ? s : null;
}

/** Every record on the Production board for this workspace's channel, with the column it sits in. */
export async function listBoard(ws) {
  const ch = channelFor(ws);
  const store = await storeFor(ch.table);
  const col = new Map(BOARD_COLUMNS.flatMap(([k, , stages]) => stages.map(s => [s, k])));
  const items = (await store.list([...col.keys()], BOARD_FIELDS)).map(r => {
    const f = r.fields || {}, it = toItem(r, store);
    return { ...it, column: col.get(it.stage), video_id: ytId(it.reference), thumb: url(f["Final Thumbnail URL"]) || url(f["Thumbnail Concept 1"]),
      final_url: url(f["Final Video URL"]), published_url: url(f["Published Video URL"]), cm_script: f["Content Machine Script"] || "" };
  });
  items.sort((a, b) => (b.date || "").localeCompare(a.date || ""));
  return { channel: ch.label, table: ch.table, store: store.kind, columns: BOARD_COLUMNS.map(([key, label, stages]) => ({ key, label, stages })), items };
}

/** The pipeline record for a YouTube video (starred, Produce, or an old Production card): the one that already
 *  references it, else a new one. `v`: {id, title}. `stage` here may be any board stage (used by the one-time copy). */
export async function ideaForVideo(ws, v, { format = "Long", notes = "", stage = "Ideas", extra = {} } = {}) {
  const store = await storeFor(channelFor(ws).table);
  const hit = await store.findRef(v.id);
  if (hit) return { existing: true, item: toItem(hit, store) };
  const fields = { "Video Title": String(v.title || v.id).slice(0, 200), Stage: stage, "Idea Source": "Outlier feed",
    "Planned Format": FORMATS.includes(format) ? format : "Long", "Date Added": today(), "Outlier Reference": `https://www.youtube.com/watch?v=${v.id}` };
  if (notes && String(notes).trim()) fields["Topic Notes"] = String(notes).trim().slice(0, 20000);
  // Fields without a column of their own (kept in research_extra) only exist in Supabase.
  if (store.kind === "supabase") for (const [k, val] of Object.entries(extra)) if (val) fields[k] = String(val).slice(0, 100000);
  return { ok: true, item: toItem(await store.create(fields), store) };
}

/** The content machine's rewrite for a pipeline card: kept on the record, and a waiting card moves to Scripting
 *  (Script ready). A card that has already moved on keeps its stage. */
export async function saveMachineScript(ws, recId, script) {
  if (!isRecordId(recId)) return { error: "Bad record id", status: 400 };
  const store = await storeFor(channelFor(ws).table);
  const rec = await store.get(recId);
  const fields = {};
  if (store.kind === "supabase") fields["Content Machine Script"] = String(script).slice(0, 100000);
  if (WAITING_STAGES.includes(rec.fields?.Stage)) fields.Stage = "Scripting";
  if (Object.keys(fields).length) await store.patch(recId, fields);
  return { ok: true, stage: fields.Stage || rec.fields?.Stage };
}

/** Every Ideas-stage record for this workspace's channel, newest first. */
export async function listIdeas(ws) {
  const ch = channelFor(ws);
  const store = await storeFor(ch.table);
  const items = (await store.list(IDEA_STAGES, FIELDS)).map(r => toItem(r, store));
  items.sort((a, b) => (b.date || "").localeCompare(a.date || ""));
  return { channel: ch.label, table: ch.table, store: store.kind, items };
}

/** Create an idea record. `idea`: {title, source, format, stage, notes, angle, titles[], reference, keywords}. */
export async function createIdea(ws, idea) {
  const title = String(idea.title || "").trim().slice(0, 200);
  if (!title) return { error: "A title is needed", status: 400 };
  const ch = channelFor(ws);
  const fields = {
    "Video Title": title,
    Stage: idea.stage === "Scripting" ? "Scripting" : "Ideas",
    "Idea Source": SOURCES.includes(idea.source) ? idea.source : "My idea",
    "Planned Format": FORMATS.includes(idea.format) ? idea.format : "Long",
    "Date Added": today(),
  };
  const opt = { "Topic Notes": idea.notes, "Differentiation Angle": idea.angle, Keywords: idea.keywords, "Outlier Reference": idea.reference,
    "Title Option 2": idea.titles?.[0], "Title Option 3": idea.titles?.[1] };
  for (const [k, v] of Object.entries(opt)) if (v && String(v).trim()) fields[k] = String(v).trim().slice(0, 20000);
  const store = await storeFor(ch.table);
  return { ok: true, item: toItem(await store.create(fields), store) };
}

/** Move a record between Ideas and Scripting (nothing else: later stages belong to the render flow). */
export async function setStage(ws, recId, stage) {
  if (!isRecordId(recId)) return { error: "Bad record id", status: 400 };
  if (!MOVABLE_STAGES.includes(stage)) return { error: `Stage must be ${MOVABLE_STAGES.join(" or ")}`, status: 400 };
  const store = await storeFor(channelFor(ws).table);
  return { ok: true, item: toItem(await store.patch(recId, { Stage: stage }), store) };
}
