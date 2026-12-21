// Runs on every request before anything else — static pages included.
// This is what actually makes the board private: without it, board.html
// and the CEO view pages would just be plain files anyone with the URL
// could open, cookie or not.
import { next } from "@vercel/edge";
import { requestIsAuthed } from "./lib/auth.js";

// The PWA files carry no data; browsers fetch the manifest and icons without the cookie.
// /api/hub-mcp is where agents connect: it checks each agent's own key itself (api/hub-mcp.js).
const PUBLIC_PATHS = new Set([
  "/login.html", "/api/login", "/api/hub-mcp",
  "/manifest.webmanifest", "/sw.js", "/icons/icon-192.png", "/icons/icon-512.png", "/icons/apple-touch-icon.png"
]);

export default async function middleware(request) {
  const { pathname } = new URL(request.url);

  if (PUBLIC_PATHS.has(pathname)) return next();

  // The content machine on David's PC has no browser cookie; it sends a bearer token instead.
  // api/yt.js verifies that token itself and only allows a short list of routes with it.
  if ((pathname === "/api/yt" || pathname === "/api/yt-feed") && /^Bearer\s+\S+/i.test(request.headers.get("authorization") || "")) return next();

  const authed = await requestIsAuthed(request, process.env.SESSION_SECRET);

  if (!authed) {
    if (pathname.startsWith("/api/")) {
      return new Response(JSON.stringify({ error: "Not signed in" }), {
        status: 401,
        headers: { "content-type": "application/json" }
      });
    }
    return Response.redirect(new URL("/login.html", request.url), 302);
  }

  if (pathname === "/") {
    return Response.redirect(new URL("/board.html", request.url), 302);
  }

  return next();
}

export const config = {
  matcher: "/:path*"
};
