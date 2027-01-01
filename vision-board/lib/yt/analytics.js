// YouTube Analytics for the My videos tab: impressions, click-through rate and view duration.
// These numbers are private to the channel owner, so they need David's Google sign-in (OAuth), once per channel.
//   /api/youtube/connect?ws=<id>  sends him to Google (read-only scopes)
//   /api/youtube/callback         Google sends him back; we keep the refresh token, encrypted, in Neon yt_oauth
// Env: GOOGLE_CLIENT_ID, GOOGLE_CLIENT_SECRET (Google Cloud OAuth client, redirect URI below), SESSION_SECRET.
// Tokens never leave the server and are never shown on the page. Numbers come straight from the
// YouTube Analytics API; a metric the API doesn't return is left blank, never estimated.
import { q, one } from "./db.js";

export const SCOPES = [
  "https://www.googleapis.com/auth/yt-analytics.readonly",
  "https://www.googleapis.com/auth/youtube.readonly"
];
const CACHE_HOURS = 6;
const DAYS = 28;   // the same window YouTube Studio shows by default

export const redirectUri = origin => `${origin}/api/youtube/callback`;
export const oauthReady = () => !!(process.env.GOOGLE_CLIENT_ID && process.env.GOOGLE_CLIENT_SECRET && process.env.SESSION_SECRET);

// ------------------------------------------------------------------ small crypto helpers (Web Crypto: Node and Edge)
const enc = new TextEncoder();
const b64u = bytes => Buffer.from(bytes).toString("base64url");
const unb64u = s => new Uint8Array(Buffer.from(s, "base64url"));
async function aesKey() {
  const raw = await crypto.subtle.digest("SHA-256", enc.encode(`${process.env.SESSION_SECRET}:yt-oauth-v1`));
  return crypto.subtle.importKey("raw", raw, "AES-GCM", false, ["encrypt", "decrypt"]);
}
async function seal(text) {
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const ct = await crypto.subtle.encrypt({ name: "AES-GCM", iv }, await aesKey(), enc.encode(text));
  return `${b64u(iv)}.${b64u(new Uint8Array(ct))}`;
}
async function unseal(s) {
  const [iv, ct] = s.split(".");
  return new TextDecoder().decode(await crypto.subtle.decrypt({ name: "AES-GCM", iv: unb64u(iv) }, await aesKey(), unb64u(ct)));
}
async function hmac(msg) {
  const k = await crypto.subtle.importKey("raw", enc.encode(`${process.env.SESSION_SECRET}:yt-oauth-state`), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  return b64u(new Uint8Array(await crypto.subtle.sign("HMAC", k, enc.encode(msg))));
}
/** state = ws.timestamp.signature, so the callback only accepts a sign-in this server started in the last 15 minutes. */
export async function makeState(wsId) { const m = `${wsId}.${Date.now()}`; return `${m}.${await hmac(m)}`; }
export async function readState(state) {
  const [ws, ts, sig] = String(state || "").split(".");
  if (!ws || !ts || !sig || sig !== await hmac(`${ws}.${ts}`) || Date.now() - Number(ts) > 15 * 60 * 1000) return null;
  return Number(ws);
}

export function authUrl(origin, state) {
  const u = new URL("https://accounts.google.com/o/oauth2/v2/auth");
  u.search = new URLSearchParams({
    client_id: process.env.GOOGLE_CLIENT_ID, redirect_uri: redirectUri(origin), response_type: "code",
    scope: SCOPES.join(" "), access_type: "offline", prompt: "consent select_account", include_granted_scopes: "true", state
  });
  return u.toString();
}

async function tokenCall(params) {
  const r = await fetch("https://oauth2.googleapis.com/token", {
    method: "POST", headers: { "content-type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({ client_id: process.env.GOOGLE_CLIENT_ID, client_secret: process.env.GOOGLE_CLIENT_SECRET, ...params })
  });
  const j = await r.json().catch(() => ({}));
  if (!r.ok) throw Object.assign(new Error(j.error_description || j.error || `Google sign-in failed (${r.status})`), { code: j.error });
  return j;
}

/** Finish the sign-in: swap the code for tokens, find which channel the account chose, store the refresh token. */
export async function finishSignIn(origin, code) {
  const t = await tokenCall({ code, grant_type: "authorization_code", redirect_uri: redirectUri(origin) });
  if (!t.refresh_token) throw new Error("Google didn't send a long-term token. Remove the app's access at myaccount.google.com/permissions, then connect again.");
  const r = await fetch("https://www.googleapis.com/youtube/v3/channels?part=snippet&mine=true", { headers: { authorization: `Bearer ${t.access_token}` } });
  const j = await r.json().catch(() => ({}));
  const ch = j.items?.[0];
  if (!ch) throw new Error("That Google account has no YouTube channel. Sign in again and pick the account (or brand account) that owns the channel.");
  await q(`INSERT INTO yt_oauth(channel_id, channel_title, refresh_token_enc, scope, connected_at, last_error)
      VALUES($1,$2,$3,$4,now(),NULL)
      ON CONFLICT (channel_id) DO UPDATE SET channel_title=$2, refresh_token_enc=$3, scope=$4, connected_at=now(), last_error=NULL`,
    [ch.id, ch.snippet?.title || "", await seal(t.refresh_token), t.scope || ""]);
  await q(`DELETE FROM yt_analytics_cache WHERE channel_id=$1`, [ch.id]);
  return { channel_id: ch.id, title: ch.snippet?.title || "" };
}

async function accessToken(channelId) {
  const row = await one(`SELECT refresh_token_enc FROM yt_oauth WHERE channel_id=$1`, [channelId]);
  if (!row) return null;
  try {
    return (await tokenCall({ refresh_token: await unseal(row.refresh_token_enc), grant_type: "refresh_token" })).access_token;
  } catch (e) {
    const msg = e.code === "invalid_grant" ? "Google sign-in expired or was removed. Connect YouTube again." : e.message;
    await q(`UPDATE yt_oauth SET last_error=$1 WHERE channel_id=$2`, [msg, channelId]);
    throw new Error(msg);
  }
}

const ymd = d => d.toISOString().slice(0, 10);
async function report(token, params) {
  const u = new URL("https://youtubeanalytics.googleapis.com/v2/reports");
  u.search = new URLSearchParams({ ids: "channel==MINE", ...params });
  const r = await fetch(u, { headers: { authorization: `Bearer ${token}` } });
  const j = await r.json().catch(() => ({}));
  if (!r.ok) throw new Error(j.error?.message || `YouTube Analytics error ${r.status}`);
  const cols = (j.columnHeaders || []).map(c => c.name);
  return (j.rows || []).map(row => Object.fromEntries(cols.map((c, i) => [c, row[i]])));
}

const BASE = "views,estimatedMinutesWatched,averageViewDuration,averageViewPercentage";
const REACH = "videoThumbnailImpressions,videoThumbnailImpressionsClickRate";

/** Last-28-day numbers per video (top 200 by views) and for the channel. Cached for a few hours. */
async function fetchStats(channelId) {
  const token = await accessToken(channelId);
  const end = new Date(Date.now() - 2 * 864e5), start = new Date(end.getTime() - (DAYS - 1) * 864e5);  // YouTube data lags ~2 days
  const range = { startDate: ymd(start), endDate: ymd(end) };
  const notes = [];
  // Views/watch time and reach (impressions, CTR) are asked for in separate queries: if YouTube refuses the
  // reach metrics, the rest still shows, and the reason is shown on the page and logged instead of a silent blank.
  const rows = await report(token, { ...range, dimensions: "video", metrics: BASE, sort: "-views", maxResults: "200" });
  const [total] = await report(token, { ...range, metrics: BASE });
  let reachRows = [], reachTotal = null;
  try {
    reachRows = await report(token, { ...range, dimensions: "video", metrics: REACH, sort: "-videoThumbnailImpressions", maxResults: "200" });
  } catch (e) {
    console.error("yt analytics: per-video impressions refused:", e.message);
    notes.push(`YouTube didn't return impressions and CTR per video (${e.message}).`);
  }
  try { [reachTotal] = await report(token, { ...range, metrics: REACH }); }
  catch (e) {
    console.error("yt analytics: channel impressions refused:", e.message);
    notes.push(`YouTube didn't return the channel's impressions and CTR (${e.message}).`);
  }
  const reachBy = Object.fromEntries(reachRows.map(r => [r.video, r]));
  const num = v => (v === undefined || v === null ? null : Number(v));
  const pick = r => ({
    views: num(r.views), minutes_watched: num(r.estimatedMinutesWatched), avg_view_duration_s: num(r.averageViewDuration),
    avg_view_pct: num(r.averageViewPercentage), impressions: num(r.videoThumbnailImpressions),
    // the API returns the click rate as a percentage already (e.g. 4.2 = 4.2%)
    ctr_pct: num(r.videoThumbnailImpressionsClickRate)
  });
  const ids = [...new Set([...rows.map(r => r.video), ...reachRows.map(r => r.video)])];
  return { period: range, days: DAYS, notes, channel: total ? pick({ ...total, ...(reachTotal || {}) }) : null,
    videos: Object.fromEntries(ids.map(id => [id, pick({ ...(rows.find(r => r.video === id) || {}), ...(reachBy[id] || {}) })])) };
}

/** What the My videos tab gets: whether this channel is connected, and its numbers if so. */
export async function channelAnalytics(channelId, { fresh = false } = {}) {
  if (!oauthReady()) return { ready: false, connected: false };
  const c = await one(`SELECT channel_title, connected_at, last_error FROM yt_oauth WHERE channel_id=$1`, [channelId]);
  if (!c) return { ready: true, connected: false };
  if (!fresh) {
    const hit = await one(`SELECT data, fetched_at FROM yt_analytics_cache WHERE channel_id=$1 AND fetched_at > now() - interval '${CACHE_HOURS} hours'`, [channelId]);
    if (hit) return { ready: true, connected: true, title: c.channel_title, fetched_at: hit.fetched_at, ...hit.data };
  }
  try {
    const data = await fetchStats(channelId);
    const r = await one(`INSERT INTO yt_analytics_cache(channel_id, data, fetched_at) VALUES($1,$2,now())
        ON CONFLICT (channel_id) DO UPDATE SET data=$2, fetched_at=now() RETURNING fetched_at`, [channelId, JSON.stringify(data)]);
    await q(`UPDATE yt_oauth SET last_error=NULL WHERE channel_id=$1`, [channelId]);
    return { ready: true, connected: true, title: c.channel_title, fetched_at: r.fetched_at, ...data };
  } catch (e) {
    return { ready: true, connected: true, title: c.channel_title, error: e.message };
  }
}

export async function disconnect(channelId) {
  await q(`DELETE FROM yt_analytics_cache WHERE channel_id=$1`, [channelId]);
  await q(`DELETE FROM yt_oauth WHERE channel_id=$1`, [channelId]);
  return { ok: true };
}
