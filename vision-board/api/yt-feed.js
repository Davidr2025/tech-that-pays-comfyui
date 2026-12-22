// "Get today's ideas" button on the YouTube Research page (see lib/yt/feed.js).
// Scans the workspace's channels, picks today's ideas and leaves a breakdown request for the PC helper.
// Signed-in browser, or the "Get today's ideas" shortcut on David's PC (Bearer CONTENT_MACHINE_TOKEN). Node runtime so it can run up to 300 s (vercel.json); a scan of ~60 channels takes about a minute.
import { requestIsAuthed } from "../lib/auth.js";
import { runFeed } from "../lib/yt/feed.js";

function tokenOk(request) {
  const want = process.env.CONTENT_MACHINE_TOKEN;
  const got = (request.headers.get("authorization") || "").replace(/^Bearer\s+/i, "");
  return !!want && got.length === want.length && got === want;
}

const json = (data, status = 200) => new Response(JSON.stringify(data), { status, headers: { "content-type": "application/json" } });

export async function POST(request) {
  if (!tokenOk(request) && !(await requestIsAuthed(request, process.env.SESSION_SECRET))) return json({ error: "Not signed in" }, 401);
  const p = new URL(request.url).searchParams;
  if (!p.get("workspace")) return json({ error: "workspace missing" }, 400);
  try {
    return json(await runFeed({ workspaceId: +p.get("workspace"), scan: p.get("scan") !== "0" }));
  } catch (e) {
    console.error(e);
    return json({ error: `${e.name}: ${e.message}` }, 500);
  }
}
