// Google sends David back here after the YouTube sign-in. Must stay at this exact path: it's the redirect URI
// registered on the Google OAuth client (https://ceo-dashboard-ls.vercel.app/api/youtube/callback).
import { finishSignIn, readState } from "../../lib/yt/analytics.js";
import { one } from "../../lib/yt/db.js";

const back = (origin, params) => Response.redirect(`${origin}/youtube.html?${new URLSearchParams(params)}`, 302);

export async function GET(request) {
  const url = new URL(request.url), p = url.searchParams;
  if (p.get("error")) return back(url.origin, { yt_error: p.get("error") === "access_denied" ? "You cancelled the Google sign-in." : `Google said: ${p.get("error")}` });
  const ws = await readState(p.get("state"));
  if (ws === null) return back(url.origin, { yt_error: "That sign-in link expired. Press Connect YouTube again." });
  try {
    const ch = await finishSignIn(url.origin, p.get("code"));
    const w = ws ? await one(`SELECT my_channel_id FROM yt_workspaces WHERE id=$1`, [ws]) : null;
    const params = { yt_connected: ch.title, ws: String(ws || "") };
    if (w?.my_channel_id && w.my_channel_id !== ch.channel_id) params.yt_mismatch = "1";
    return back(url.origin, params);
  } catch (e) {
    return back(url.origin, { yt_error: e.message });
  }
}
