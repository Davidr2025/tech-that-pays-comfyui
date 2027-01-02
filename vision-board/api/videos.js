// Video Pipeline board (videos.html): the video records in Supabase.
//   GET  /api/videos?channel=tech-that-pays        every video, card fields only
//   GET  /api/videos?channel=...&id=<id>           one video, every field
//   POST /api/videos {channel, id, from, to}       move a card to another stage
// Starting a render is not done here: the board sends it to the Render tab's queue (/api/yt), which has the only
// "start" there is. The Supabase secret key stays on the server and bypasses row security, so only fixed tables are reachable.
import { requestIsAuthed } from "../lib/auth.js";
import { sb, sbAll, supabaseReady } from "../lib/supabase.js";
import { checkCard } from "../lib/yt/card.js";
import { q } from "../lib/yt/db.js";
import { VIDEO_TABLES, isRecordId, idFilter } from "../lib/yt/store.js";

export const config = { runtime: "edge" };

const TABLES = Object.fromEntries(Object.values(VIDEO_TABLES).map(t => [t.slug, t.table]));
const STAGES = ["Research", "Ideas", "Idea Bank", "Title", "Thumbnail", "Scripting", "Production", "Render Failed", "Editing", "Done", "Live", "Tracking", "Delete"];
const IN_PRODUCTION = ["Start Production", "Production", "Creation In Progress", "Render Failed", "Editing"];
const CARD = [
  "id", "airtable_record_id", "video_title", "working_title", "stage", "format", "is_test", "approved", "date_added", "niche", "keywords",
  "idea_score", "final_video_url", "youtube_url", "script_scene:script_json->segments->0->>script"
].join(",");

export default async function handler(request) {
  if (!(await requestIsAuthed(request, process.env.SESSION_SECRET))) return json({ error: "Not signed in" }, 401);
  if (!["GET", "POST"].includes(request.method)) return json({ error: "Method not allowed" }, 405);
  const p = request.method === "POST" ? await request.json().catch(() => ({})) : Object.fromEntries(new URL(request.url).searchParams);
  if (!p || !Object.hasOwn(TABLES, p.channel || "")) return json({ error: "Unknown channel" }, 400);
  if (!supabaseReady()) {
    return json({ error: "Supabase isn't connected yet. Add SUPABASE_URL and SUPABASE_SECRET_KEY in Vercel, then redeploy." }, 503);
  }
  const table = TABLES[p.channel];
  if (p.id !== undefined && !isRecordId(p.id)) return json({ error: "Bad id" }, 400);

  try {
    if (request.method === "POST") return await move(table, p);
    if (p.id) {
      const [row] = await sb("GET", `/rest/v1/${table}`, { query: { select: "*", ...idFilter(p.id) } });
      return row ? json(row) : json({ error: "That video is no longer in Supabase" }, 404);
    }
    const rows = await sbAll(table, { select: CARD, order: "date_added.desc.nullslast,id" });
    // the card only needs to know a script exists, not its text
    return json({ videos: rows.map(({ script_scene, ...v }) => ({ ...v, has_script: !!script_scene })) });
  } catch (err) {
    console.error(err);
    return json({ error: "Supabase didn't answer. Try again in a minute." }, 502);
  }
}

async function move(table, { id, from, to, no_thumbnail }) {
  if (to === "Start Production" || to === "Creation In Progress") return json({ error: "Rendering sets that stage. Drop the card on Start Production to start a render." }, 400);
  if (!id || !STAGES.includes(to) || typeof from !== "string") return json({ error: "Unknown stage" }, 400);
  const [row] = await sb("GET", `/rest/v1/${table}`, { query: { select: "id,airtable_record_id,stage", ...idFilter(id) } });
  if (!row) return json({ error: "That video is no longer in Supabase" }, 404);
  const jobs = await q(`SELECT status FROM yt_render_jobs WHERE record_id IN ($1,$2) AND status IN ('preparing','queued','rendering')`, [row.id, row.airtable_record_id || row.id]);
  if (jobs.length) {
    return json({ error: jobs[0].status === "rendering" ? "This video is rendering. It moves by itself when the render ends." : "This video is waiting to render. Cancel it in YouTube Research, Render tab, to move it." }, 409);
  }
  // into production only with a YouTube thumbnail that opens, unless he says to go on without one
  if (!no_thumbnail && ["Production", "Editing"].includes(to) && !IN_PRODUCTION.includes(from)) {
    const t = await checkCard(table, row.id);
    if (!t.ok) return json({ error: t.why, code: "no_thumbnail" }, 409);
  }
  // only if it is still where this page last saw it, so an old tab can't undo a newer move
  const [saved] = await sb("PATCH", `/rest/v1/${table}`, { query: { id: `eq.${row.id}`, stage: `eq.${from}`, select: "id,stage" }, body: { stage: to } });
  return saved ? json(saved) : json({ error: `This video was moved to ${row.stage} in the meantime. The board has been refreshed.`, stale: true }, 409);
}

function json(data, status = 200) {
  return new Response(JSON.stringify(data), { status, headers: { "content-type": "application/json", "cache-control": "no-store" } });
}
