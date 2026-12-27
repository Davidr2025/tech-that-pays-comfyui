// Tech That Pays CEO page: stages and render cost from the video records (Supabase) and the render queue,
// published videos and views from the YouTube data YouTube Research collects every day.
import { requestIsAuthed } from "../lib/auth.js";
import { sbAll, supabaseReady } from "../lib/supabase.js";
import { q } from "../lib/yt/db.js";
import { countClips } from "../lib/yt/render.js";
import { channelFor } from "../lib/yt/pipeline.js";

export const config = { runtime: "edge" };

const TABLE_ID = "tblLeJUl8iwpcpDXq"; // how the render queue names this channel's long-form videos
const WAITING = new Set(["Scripting", "Script Bank", "Start Production"]);
const cents = n => Math.round(n * 100) / 100;

export default async function handler(request) {
  if (!(await requestIsAuthed(request, process.env.SESSION_SECRET))) return json({ error: "Not signed in" }, 401);
  if (request.method !== "GET") return json({ error: "Method not allowed" }, 405);
  if (!supabaseReady()) return json({ error: "Supabase isn't connected. Add SUPABASE_URL and SUPABASE_SECRET_KEY in Vercel, then redeploy." }, 503);
  try {
    const [pipeline, youtube] = await Promise.all([
      loadPipeline(),
      loadYoutube().catch(err => { console.error(err); return { error: "YouTube numbers couldn't be loaded" }; }),
    ]);
    return json({ ...pipeline, youtube });
  } catch (err) {
    console.error(err);
    return json({ error: "The video records couldn't be loaded. Try again in a minute." }, 502);
  }
}

async function loadPipeline() {
  const [rows, jobs] = await Promise.all([
    sbAll("tech_that_pays_videos", { select: "id,airtable_record_id,stage,format,final_video_url,render_cost_usd,script_json", is_test: "is.false", order: "id" }),
    q(`SELECT record_id, SUM(cost) AS cost FROM yt_render_jobs WHERE table_id=$1 AND cost IS NOT NULL GROUP BY record_id`, [TABLE_ID]),
  ]);
  const byStage = {};
  const waiting = { videos: 0, cost: 0 };
  // The queue knows every attempt, including re-renders; a video's own cost only counts if the queue has none for it.
  const queued = new Set(jobs.map(j => j.record_id));
  let spent = jobs.reduce((sum, j) => sum + Number(j.cost), 0);
  for (const r of rows) {
    byStage[r.stage] = (byStage[r.stage] || 0) + 1;
    if (!queued.has(r.id) && !queued.has(r.airtable_record_id)) spent += Number(r.render_cost_usd) || 0;
    if (WAITING.has(r.stage) && r.format === "Long Form" && !r.final_video_url && r.script_json) {
      const est = countClips(typeof r.script_json === "string" ? r.script_json : JSON.stringify(r.script_json));
      if (!est.error) { waiting.videos++; waiting.cost += est.cost; }
    }
  }
  return { total: rows.length, byStage, spent: cents(spent), waiting: { ...waiting, cost: cents(waiting.cost) } };
}

async function loadYoutube() {
  const workspaces = await q(`SELECT id, name, niche, my_channel_id FROM yt_workspaces WHERE my_channel_id IS NOT NULL ORDER BY id`);
  const ws = workspaces.find(w => channelFor(w).table === TABLE_ID);
  if (!ws) return { linked: false };
  const [channel] = await q(`SELECT title, handle, subs, scanned_at FROM yt_channels WHERE id=$1`, [ws.my_channel_id]);
  if (!channel?.scanned_at) return { linked: true, scanned: false };
  // week_ago: the last count taken 7 to 10 days ago
  const videos = await q(`SELECT v.id, v.title, v.published_at, v.is_short, v.views,
      (SELECT s.views FROM yt_video_snaps s WHERE s.video_id=v.id AND s.ts <= now() - interval '7 days' AND s.ts > now() - interval '10 days'
        ORDER BY s.ts DESC LIMIT 1) AS week_ago
    FROM yt_videos v WHERE v.channel_id=$1 AND NOT COALESCE(v.is_live, false) ORDER BY v.published_at DESC`, [ws.my_channel_id]);
  const week = v => {
    if (v.views == null) return null;
    if (Date.now() - new Date(v.published_at) < 7 * 864e5) return Number(v.views);   // all of its views are from this week
    return v.week_ago == null ? null : Math.max(0, Number(v.views) - Number(v.week_ago));
  };
  return {
    linked: true, scanned: true, handle: channel.handle, scanned_at: channel.scanned_at,
    published: videos.length, views: videos.reduce((sum, v) => sum + Number(v.views || 0), 0),
    recent: videos.slice(0, 8).map(v => ({ id: v.id, title: v.title, published_at: v.published_at, short: !!v.is_short,
      views: v.views == null ? null : Number(v.views), week: week(v) })),
  };
}

function json(data, status = 200) {
  return new Response(JSON.stringify(data), { status, headers: { "content-type": "application/json", "cache-control": "no-store" } });
}
