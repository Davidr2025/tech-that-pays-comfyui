// Video Pipeline board (videos.html): reads the video records from Supabase. Read only.
//   GET /api/videos?channel=tech-that-pays        every video, card fields only
//   GET /api/videos?channel=...&id=<uuid>         one video, every field
// The Supabase secret key stays on the server. It bypasses row security, so only fixed tables are reachable.
import { requestIsAuthed } from "../lib/auth.js";

export const config = { runtime: "edge" };

const TABLES = { "tech-that-pays": "tech_that_pays_videos", "limitless-mortgages": "limitless_mortgages_videos" };
const CARD = [
  "id", "video_title", "working_title", "stage", "format", "is_test", "approved", "date_added", "created_at", "niche", "keywords",
  "hook_category", "idea_score", "opportunity_score", "title_score", "final_video_url", "youtube_url",
  "script_scene:script_json->segments->0->>script"
].join(",");
const PAGE = 500;

export default async function handler(request) {
  if (!(await requestIsAuthed(request, process.env.SESSION_SECRET))) return json({ error: "Not signed in" }, 401);
  if (request.method !== "GET") return json({ error: "Method not allowed" }, 405);

  const params = new URL(request.url).searchParams;
  const channel = params.get("channel");
  if (!Object.hasOwn(TABLES, channel || "")) return json({ error: "Unknown channel" }, 400);
  if (!process.env.SUPABASE_URL || !process.env.SUPABASE_SECRET_KEY) {
    return json({ error: "Supabase isn't connected yet. Add SUPABASE_URL and SUPABASE_SECRET_KEY in Vercel, then redeploy.", setup: true }, 503);
  }

  try {
    const id = params.get("id");
    if (id !== null) {
      if (!/^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/.test(id)) return json({ error: "Bad id" }, 400);
      const rows = await select(TABLES[channel], { select: "*", id: `eq.${id}` });
      return rows.length ? json(rows[0]) : json({ error: "That video is no longer in Supabase" }, 404);
    }

    const videos = [];
    for (let offset = 0; ; offset += PAGE) {
      const rows = await select(TABLES[channel], { select: CARD, order: "date_added.desc.nullslast,id", limit: PAGE, offset });
      // the card only needs to know a script exists, not its text
      for (const { script_scene, ...v } of rows) videos.push({ ...v, has_script: !!script_scene });
      if (rows.length < PAGE) break;
    }
    return json({ videos });
  } catch (err) {
    console.error(err);
    return json({ error: "Supabase didn't answer. Try again in a minute." }, 502);
  }
}

async function select(table, query) {
  const key = process.env.SUPABASE_SECRET_KEY;
  const res = await fetch(`${process.env.SUPABASE_URL.replace(/\/+$/, "")}/rest/v1/${table}?${new URLSearchParams(query)}`, {
    headers: { apikey: key, authorization: `Bearer ${key}` }
  });
  if (!res.ok) throw new Error(`Supabase ${table}: ${res.status} ${(await res.text()).slice(0, 200)}`);
  return res.json();
}

function json(data, status = 200) {
  return new Response(JSON.stringify(data), { status, headers: { "content-type": "application/json", "cache-control": "no-store" } });
}
