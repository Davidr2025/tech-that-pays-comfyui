// Starts the Google sign-in for YouTube Analytics (lib/yt/analytics.js). Only reachable when signed in to the board
// (middleware.js). ?ws=<workspace id> is carried through Google in a signed state so the callback can return there.
import { authUrl, makeState, oauthReady } from "../../lib/yt/analytics.js";

export async function GET(request) {
  const url = new URL(request.url);
  if (!oauthReady()) return new Response("Google sign-in isn't set up: GOOGLE_CLIENT_ID and GOOGLE_CLIENT_SECRET are missing in Vercel.", { status: 503 });
  const ws = Number(url.searchParams.get("ws")) || 0;
  return Response.redirect(authUrl(url.origin, await makeState(ws)), 302);
}
