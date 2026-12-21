// Idea feed (Content Machine step 1, v2: manual button + breakdowns on David's PC).
//
// Nothing runs on a schedule. David presses "Get today's ideas" in the YouTube Research page:
//   1. Scan:  this server refreshes the channels the workspace follows, stalest first (YouTube Data API, free).
//   2. Pick:  up to 10 ideas from the existing scores (explode score, age-adjusted outlier), skipping anything
//             already suggested, queued for production, or hidden.
//   3. Ask the PC: a row in yt_feed_requests. The content-machine helper on David's PC (content_machine.py watch)
//             checks every minute, breaks each idea down with Claude Code on his Claude subscription, and posts
//             the results back (routes in api/yt.js). The page polls and fills in as breakdowns arrive.
// No Claude API key on the server, so no per-call cost here.
import { q, one } from "./db.js";
import { refreshChannels, QuotaError } from "./youtube.js";
import { compute } from "./engine.js";

export const FEED_SIZE = 10;            // ideas per workspace per day
const MAX_SHORTS = 3;                   // of those, at most this many shorts
const MAX_PER_CHANNEL = 2;              // keep one hot channel from taking the whole list
const PICK_WINDOW_DAYS = 21;            // only videos published in the last 3 weeks
const MIN_MEDIAN_VIEWS = 200;           // ignore tiny channels whose "median" is noise
const SCAN_BATCH = 12;                  // channels per refresh call (same as the browser uses)
const RESCAN_AFTER_H = 12;              // a channel scanned more recently than this is skipped
export const PC_ONLINE_S = 150;         // the PC helper counts as online if it checked in this recently

/** Today's date in Toronto (David's day), as YYYY-MM-DD. */
export const feedDay = (d = new Date()) => new Intl.DateTimeFormat("en-CA", { timeZone: "America/Toronto" }).format(d);

// ------------------------------------------------------------------ 1. scan
export async function scanWorkspace(wsId, deadline, log) {
  const rows = await q(`SELECT c.id FROM yt_channels c
      WHERE c.id IN (SELECT channel_id FROM yt_workspace_channels WHERE workspace_id=$1
                     UNION SELECT my_channel_id FROM yt_workspaces WHERE id=$1 AND my_channel_id IS NOT NULL)
        AND (c.scanned_at IS NULL OR c.scanned_at < now() - ($2 || ' hours')::interval)
      ORDER BY c.scanned_at NULLS FIRST`, [wsId, String(RESCAN_AFTER_H)]);
  const ids = rows.map(r => r.id);
  let done = 0;
  for (let i = 0; i < ids.length && Date.now() < deadline; i += SCAN_BATCH) {
    try { done += (await refreshChannels(ids.slice(i, i + SCAN_BATCH))).done; }
    catch (e) {
      if (e instanceof QuotaError) { log.push(`scan stopped: ${e.message}`); break; }
      log.push(`scan batch failed: ${e.message}`);
    }
  }
  return { stale: ids.length, scanned: done };
}

// ------------------------------------------------------------------ 2. pick
const perfScore = v => v.explode_score ?? (v.age_adj_multiplier ? v.age_adj_multiplier * 0.7 : v.multiplier * 0.5);

/** Choose up to FEED_SIZE ideas for today. Tops up if an earlier press picked fewer. */
export async function pickForWorkspace(ws, day) {
  const have = (await one(`SELECT COUNT(*)::int AS n FROM yt_ideas WHERE workspace_id=$1 AND day=$2`, [ws.id, day])).n;
  if (have >= FEED_SIZE) return 0;
  const chans = (await q(`SELECT channel_id FROM yt_workspace_channels WHERE workspace_id=$1`, [ws.id])).map(r => r.channel_id);
  if (!chans.length) return 0;
  const seen = new Set((await q(`SELECT video_id FROM yt_ideas WHERE workspace_id=$1
      UNION SELECT video_id FROM yt_hidden WHERE workspace_id=$1
      UNION SELECT source_video_id FROM yt_productions WHERE workspace_id=$1`, [ws.id])).map(r => r.video_id));
  const cands = (await compute(chans, PICK_WINDOW_DAYS))
    .filter(v => !seen.has(v.id) && v.median_views >= MIN_MEDIAN_VIEWS
      && ((v.explode_score ?? 0) >= 1.5 || v.multiplier >= 2.5))
    .map(v => ({ ...v, perf: perfScore(v) }))
    .sort((a, b) => b.perf - a.perf);
  const today = await q(`SELECT i.video_id, v.channel_id, v.is_short FROM yt_ideas i JOIN yt_videos v ON v.id=i.video_id
      WHERE i.workspace_id=$1 AND i.day=$2`, [ws.id, day]);
  const perChan = new Map(), pick = [];
  let shorts = today.filter(r => r.is_short).length;
  for (const r of today) perChan.set(r.channel_id, (perChan.get(r.channel_id) || 0) + 1);
  for (const v of cands) {
    if (have + pick.length >= FEED_SIZE) break;
    if ((perChan.get(v.channel_id) || 0) >= MAX_PER_CHANNEL) continue;
    if (v.is_short && shorts >= MAX_SHORTS) continue;
    pick.push(v); perChan.set(v.channel_id, (perChan.get(v.channel_id) || 0) + 1); if (v.is_short) shorts++;
  }
  for (const v of pick)
    await q(`INSERT INTO yt_ideas(day, workspace_id, video_id, perf_score, status) VALUES($1,$2,$3,$4,'pending')
             ON CONFLICT(workspace_id, video_id) DO NOTHING`, [day, ws.id, v.id, Math.round(v.perf * 100) / 100]);
  return pick.length;
}

// ------------------------------------------------------------------ 3. hand off to the PC
/** Queue a breakdown request for the PC helper, unless one for this workspace is already open. */
export async function requestBreakdowns(wsId) {
  const open = await one(`SELECT id FROM yt_feed_requests WHERE workspace_id=$1 AND status IN ('queued','working')`, [wsId]);
  if (open) return open.id;
  return (await one(`INSERT INTO yt_feed_requests(workspace_id) VALUES($1) RETURNING id`, [wsId])).id;
}

/** What the page shows: is the PC helper online, and the open/last request. */
export async function feedStatus(wsId) {
  const pc = await one(`SELECT seen_at FROM yt_feed_pc WHERE id=1`);
  const req = await one(`SELECT id, status, requested_at, claimed_at, finished_at, message FROM yt_feed_requests
      WHERE workspace_id=$1 ORDER BY id DESC LIMIT 1`, [wsId]);
  const pending = (await one(`SELECT COUNT(*)::int AS n FROM yt_ideas WHERE workspace_id=$1 AND status IN ('pending','working')`, [wsId])).n;
  const seen = pc?.seen_at ? new Date(pc.seen_at) : null;
  return { pc_seen_at: seen, pc_online: !!seen && Date.now() - seen < PC_ONLINE_S * 1000, request: req, pending };
}

/** The button: scan, pick, then ask the PC. Safe to press any number of times. */
export async function runFeed({ workspaceId, budgetMs = 200_000, scan = true }) {
  const t0 = Date.now(), log = [], day = feedDay();
  const ws = await one(`SELECT * FROM yt_workspaces WHERE id=$1`, [workspaceId]);
  if (!ws) throw new Error("Workspace not found");
  const run = await one(`INSERT INTO yt_feed_runs(day) VALUES($1) RETURNING id`, [day]);
  const result = { day };
  if (scan) result.scan = await scanWorkspace(ws.id, t0 + budgetMs, log);
  result.picked = await pickForWorkspace(ws, day);
  const pending = (await one(`SELECT COUNT(*)::int AS n FROM yt_ideas WHERE workspace_id=$1 AND status='pending'`, [ws.id])).n;
  if (pending) result.request_id = await requestBreakdowns(ws.id);
  result.pending = pending;
  result.today_total = (await one(`SELECT COUNT(*)::int AS n FROM yt_ideas WHERE workspace_id=$1 AND day=$2`, [ws.id, day])).n;
  result.log = log; result.seconds = Math.round((Date.now() - t0) / 1000);
  await q(`UPDATE yt_feed_runs SET finished_at=now(), info=$1::jsonb WHERE id=$2`, [JSON.stringify({ ws: ws.id, ...result }), run.id]);
  return result;
}

// ------------------------------------------------------------------ PC side of the hand-off (token routes)
/** Called by the PC helper every minute: records that it is online and hands it the oldest open request. */
export async function nextRequest() {
  await q(`INSERT INTO yt_feed_pc(id, seen_at) VALUES(1, now()) ON CONFLICT(id) DO UPDATE SET seen_at=now()`);
  // A request the PC claimed but never finished (PC shut down mid-run) goes back in the queue after 20 minutes.
  await q(`UPDATE yt_feed_requests SET status='queued' WHERE status='working' AND claimed_at < now() - interval '20 minutes'`);
  await q(`UPDATE yt_ideas SET status='pending' WHERE status='working' AND updated_at < now() - interval '20 minutes'`);
  const r = await one(`UPDATE yt_feed_requests SET status='working', claimed_at=now()
      WHERE id = (SELECT id FROM yt_feed_requests WHERE status='queued' ORDER BY id LIMIT 1) RETURNING *`);
  if (!r) return { request: null };
  const ws = await one(`SELECT id, name, niche FROM yt_workspaces WHERE id=$1`, [r.workspace_id]);
  const rows = await q(`SELECT i.id AS idea_id, v.id AS video_id, v.title, v.channel_id, v.published_at, v.duration, v.is_short, v.views,
        c.title AS channel, c.subs, t.text AS transcript
      FROM yt_ideas i JOIN yt_videos v ON v.id=i.video_id LEFT JOIN yt_channels c ON c.id=v.channel_id
      LEFT JOIN yt_transcripts t ON t.video_id=v.id
      WHERE i.workspace_id=$1 AND i.status='pending' ORDER BY i.day DESC, i.perf_score DESC`, [r.workspace_id]);
  const ideas = [];
  for (const x of rows) {
    const med = await one(`SELECT percentile_cont(0.5) WITHIN GROUP (ORDER BY views) AS m FROM yt_videos
        WHERE channel_id=$1 AND is_short=$2 AND id<>$3 AND published_at < now() - interval '7 days'`, [x.channel_id, x.is_short, x.video_id]);
    const median = med?.m != null ? Math.round(med.m) : null;
    ideas.push({ ...x, views: +x.views, subs: x.subs != null ? +x.subs : null, median_views: median,
      multiplier: median ? Math.round((+x.views / median) * 10) / 10 : null });
  }
  if (ideas.length) await q(`UPDATE yt_ideas SET status='working', updated_at=now() WHERE id = ANY($1::int[])`, [ideas.map(i => i.idea_id)]);
  return { request: { id: r.id, workspace: ws }, ideas };
}

const REQUIRED = ["hook", "structure", "why_it_worked", "packaging", "fit", "reframe", "claims_to_check"];

/** The PC posts one finished breakdown (or a failure). */
export async function saveBreakdown(ideaId, b) {
  const idea = await one(`SELECT id FROM yt_ideas WHERE id=$1`, [ideaId]);
  if (!idea) return { error: "Idea not found", status: 404 };
  if (b.error) {
    await q(`UPDATE yt_ideas SET status='failed', error=$1, attempts=attempts+1, updated_at=now() WHERE id=$2`, [String(b.error).slice(0, 500), ideaId]);
    return { ok: true };
  }
  const d = b.breakdown;
  const missing = REQUIRED.filter(k => !d || d[k] == null);
  if (missing.length) return { error: `Breakdown is missing: ${missing.join(", ")}`, status: 400 };
  d.fit.score = Math.max(1, Math.min(10, Math.round(+d.fit.score || 1)));
  d.reframe.titles = (d.reframe.titles || []).slice(0, 3);
  await q(`UPDATE yt_ideas SET status='ready', basis=$1, breakdown=$2::jsonb, fit=$3, error=NULL, attempts=attempts+1, updated_at=now() WHERE id=$4`,
    [b.basis === "title_and_stats" ? "title_and_stats" : "transcript", JSON.stringify(d), d.fit.score, ideaId]);
  return { ok: true };
}

export async function finishRequest(id, message) {
  await q(`UPDATE yt_feed_requests SET status='done', finished_at=now(), message=$1 WHERE id=$2`, [String(message || "").slice(0, 500), id]);
  return { ok: true };
}
