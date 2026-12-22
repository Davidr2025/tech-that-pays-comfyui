// Ideas board (v1, 2026-12-21): every video idea, whatever its source, lives in the Airtable content pipeline
// (base "LSFG Video Pipeline") at Stage "Ideas". Sources:
//   - YSM / VidIQ research skill (writes there itself; older records have Idea Source blank)
//   - Outlier feed: "Add to ideas" on a Today's ideas card (ideaToPipeline in api/yt.js)
//   - My idea: the New idea form on the Ideas board
// "Script it" moves a record to Stage "Scripting", where the existing script → Start Production → render flow takes over.
// Only the two long-form tables have Ideas/Scripting stages; the Shorts tables start at Production, so a short idea
// is kept in the long table with Planned Format = Short.
import { airtableFetch } from "../airtable.js";

const BASE = "appvUPdAwbwUMGoCA";
const CHANNELS = {
  tech: { table: "tblLeJUl8iwpcpDXq", label: "Tech That Pays" },
  mortgage: { table: "tbl88nDLHsYQaQjzs", label: "Mortgages, Money & Wealth" },
};
const IDEA_STAGES = ["Ideas", "Idea"];            // the Mortgage table also has a stray "Idea"
const MOVABLE_STAGES = ["Ideas", "Scripting"];     // all the board may set
const SOURCES = ["YSM / VidIQ", "Outlier feed", "My idea"];
const FORMATS = ["Long", "Short", "Both"];
const FIELDS = ["Video Title", "Stage", "Idea Source", "Planned Format", "Topic Notes", "Keywords", "Differentiation Angle",
  "Title Option 2", "Title Option 3", "Outlier Reference", "Idea Score", "VidIQ Title Score", "Date Added"];

const at = (path, opts) => (globalThis.__pipelineFetch || airtableFetch)(`https://api.airtable.com/v0/${BASE}/${path}`, opts);

/** Which content table a YouTube Research workspace feeds. */
export function channelFor(ws) {
  return /mortgage/i.test(`${ws.name} ${ws.niche || ""}`) ? CHANNELS.mortgage : CHANNELS.tech;
}

const today = () => new Intl.DateTimeFormat("en-CA", { timeZone: "America/Toronto" }).format(new Date());

function toItem(r, table) {
  const f = r.fields || {};
  return {
    id: r.id, title: f["Video Title"] || "(untitled)", stage: f.Stage || "", source: f["Idea Source"] || "YSM / VidIQ",
    format: f["Planned Format"] || "Long", notes: f["Topic Notes"] || "", keywords: f.Keywords || "", angle: f["Differentiation Angle"] || "",
    alt_titles: [f["Title Option 2"], f["Title Option 3"]].filter(Boolean), reference: f["Outlier Reference"] || "",
    idea_score: f["Idea Score"] ?? null, vidiq_title_score: f["VidIQ Title Score"] ?? null, date: f["Date Added"] || r.createdTime?.slice(0, 10) || "",
    url: `https://airtable.com/${BASE}/${table}/${r.id}`,
  };
}

/** Every Ideas-stage record for this workspace's channel, newest first. */
export async function listIdeas(ws) {
  const ch = channelFor(ws);
  const formula = encodeURIComponent(`OR(${IDEA_STAGES.map(s => `{Stage}='${s}'`).join(",")})`);
  const fields = FIELDS.map(f => `fields[]=${encodeURIComponent(f)}`).join("&");
  let items = [], offset;
  do {
    const page = await at(`${ch.table}?pageSize=100&filterByFormula=${formula}&${fields}${offset ? `&offset=${offset}` : ""}`);
    items = items.concat(page.records.map(r => toItem(r, ch.table)));
    offset = page.offset;
  } while (offset && items.length < 500);
  items.sort((a, b) => (b.date || "").localeCompare(a.date || ""));
  return { channel: ch.label, table: ch.table, items };
}

/** Create an idea record. `idea`: {title, source, format, stage, notes, angle, titles[], reference, keywords}. */
export async function createIdea(ws, idea) {
  const title = String(idea.title || "").trim().slice(0, 200);
  if (!title) return { error: "A title is needed", status: 400 };
  const ch = channelFor(ws);
  const fields = {
    "Video Title": title,
    Stage: MOVABLE_STAGES.includes(idea.stage) ? idea.stage : "Ideas",
    "Idea Source": SOURCES.includes(idea.source) ? idea.source : "My idea",
    "Planned Format": FORMATS.includes(idea.format) ? idea.format : "Long",
    "Date Added": today(),
  };
  const opt = { "Topic Notes": idea.notes, "Differentiation Angle": idea.angle, Keywords: idea.keywords, "Outlier Reference": idea.reference,
    "Title Option 2": idea.titles?.[0], "Title Option 3": idea.titles?.[1] };
  for (const [k, v] of Object.entries(opt)) if (v && String(v).trim()) fields[k] = String(v).trim().slice(0, 20000);
  const r = await at(ch.table, { method: "POST", body: JSON.stringify({ fields }) });
  return { ok: true, item: toItem(r, ch.table) };
}

/** Move a record between Ideas and Scripting (nothing else: later stages belong to the render flow). */
export async function setStage(ws, recId, stage) {
  if (!/^rec[A-Za-z0-9]{14}$/.test(recId || "")) return { error: "Bad record id", status: 400 };
  if (!MOVABLE_STAGES.includes(stage)) return { error: `Stage must be ${MOVABLE_STAGES.join(" or ")}`, status: 400 };
  const ch = channelFor(ws);
  const r = await at(`${ch.table}/${recId}`, { method: "PATCH", body: JSON.stringify({ fields: { Stage: stage } }) });
  return { ok: true, item: toItem(r, ch.table) };
}
