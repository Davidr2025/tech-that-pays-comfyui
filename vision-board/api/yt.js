// YouTube Research API: one function, routed by ?r=/path (keeps vercel.json untouched).
// Signed-in browser sessions can use every route. The content machine on David's PC uses
// Authorization: Bearer <CONTENT_MACHINE_TOKEN>, which is limited to the routes in TOKEN_ROUTES.
import { requestIsAuthed } from "../lib/auth.js";
import { q, one, bulkInsert } from "../lib/yt/db.js";
import {
  QuotaError, quotaToday, resolveChannel, fetchChannels, refreshChannels, searchYouTube, ensureVideo, getTranscript, paragraphs,
} from "../lib/yt/youtube.js";
import { listBoard, createIdea, setStage, ideaForVideo, channelFor, saveMachineScript } from "../lib/yt/pipeline.js";
import { storeFor } from "../lib/yt/store.js";
import { queueYsm, listYsm, cancelYsm, nextYsm, ysmProgress, ysmDone } from "../lib/yt/ysm.js";
import * as rnd from "../lib/yt/render.js";
import * as thm from "../lib/yt/thumbs.js";
import * as vws from "../lib/yt/views.js";
import * as crd from "../lib/yt/card.js";
import * as cpt from "../lib/yt/concepts.js";
import { balances, recordBalance } from "../lib/yt/balances.js";
import { scriptsFor, pasteScript, queueClaude, nextClaude, claudeResult, discardDraft, keepScript, compareSummary } from "../lib/yt/scripts.js";
import { startSubscribr, approveSubscribr, cancelSubscribr, nextSubscribr, subscribrResult, markSeen } from "../lib/yt/subscribr.js";
import { channelAnalytics, disconnect as ytDisconnect } from "../lib/yt/analytics.js";
import { feedDay, feedStatus, requestBreakdowns, nextRequest, saveBreakdown, finishRequest } from "../lib/yt/feed.js";
import { compute, topicTable, videoStats, myVideos, titleDiff, scriptStats, shingleSimilarity, diagnose, growthFraction } from "../lib/yt/engine.js";

const COLORS = ["#e8590c", "#1971c2", "#2f9e44", "#9c36b5", "#c2255c", "#0c8599", "#f08c00", "#5f3dc4", "#364fc7", "#087f5b"];
const STATUSES = ["queued", "scripted", "in_production", "published"];
const TOKEN_ROUTES = [/^GET \/production(\/\d+)?$/, /^POST \/production\/\d+\/script$/, /^GET \/transcript-requests$/,
  /^POST \/transcripts$/, /^POST \/import$/, /^GET \/state$/,
  // idea feed: the PC helper claims breakdown requests and posts results
  /^GET \/feed\/next$/, /^POST \/ideas\/\d+\/breakdown$/, /^POST \/feed\/requests\/\d+\/done$/,
  // YSM runs queued from the Ideas board
  /^GET \/ysm\/next$/, /^POST \/ysm\/\d+\/progress$/, /^POST \/ysm\/\d+\/done$/,
  // Render tab: the VPS helper runs renders and makes AI outfit images
  /^GET \/render\/next$/, /^POST \/render\/\d+\/progress$/, /^POST \/render\/\d+\/done$/,
  /^GET \/outfits\/next$/, /^POST \/outfits\/jobs\/\d+\/done$/,
  // Multi-view angle pictures and new thumbnail concepts, also made by the VPS helper
  /^GET \/views\/next$/, /^POST \/views\/jobs\/\d+\/done$/,
  /^GET \/concepts\/next$/, /^POST \/concepts\/\d+\/(progress|done)$/,
  // Thumbnails tab: the VPS helper makes final thumbnails with kie.ai
  /^GET \/thumbs\/next$/, /^POST \/thumbs\/jobs\/\d+\/done$/,
  // Tool balances: an agent with the vidIQ or Subscribr connector can record what it sees
  // and the helper on David's PC sends RunPod and Fish Audio (their keys stay on that PC)
  /^POST \/balances\/(vidiq|subscribr|runpod|fish)$/,
  // Subscribr scripts: subscribr_helper.py on David's PC, in a browser he signed in to himself
  /^GET \/subscribr\/next$/, /^POST \/subscribr\/\d+\/result$/,
  // Claude direct: the same helper, on David's Claude subscription
  /^GET \/claude-scripts\/next$/, /^POST \/claude-scripts\/\d+\/result$/];

class HttpError extends Error { constructor(status, msg) { super(msg); this.status = status; } }
const json = (data, status = 200) => new Response(JSON.stringify(data), { status, headers: { "content-type": "application/json" } });

async function isTokenAuthed(request) {
  const want = process.env.CONTENT_MACHINE_TOKEN;
  const got = (request.headers.get("authorization") || "").replace(/^Bearer\s+/i, "");
  return !!want && got.length === want.length && got === want;
}

async function handle(request) {
  const url = new URL(request.url);
  const path = url.searchParams.get("r") || "/";
  const method = request.method;
  const sig = `${method} ${path}`;
  if (!(await requestIsAuthed(request, process.env.SESSION_SECRET))) {
    if (!(await isTokenAuthed(request)) || !TOKEN_ROUTES.some(re => re.test(sig))) return json({ error: "Not signed in" }, 401);
  }
  const body = ["POST", "PATCH"].includes(method) ? await request.json().catch(() => ({})) : {};
  const p = url.searchParams;
  for (const [m, re, fn] of ROUTES) {
    if (m !== method) continue;
    const match = re.exec(path);
    if (!match) continue;
    try { return json(await fn(match, p, body)); }
    catch (e) {
      if (e instanceof HttpError || e.expose) return json({ error: e.message, code: e.code }, e.status);
      if (e instanceof QuotaError) return json({ error: e.message }, 429);
      console.error(e);
      return json({ error: `${e.name}: ${e.message}` }, 500);
    }
  }
  return json({ error: "Not found" }, 404);
}

// ------------------------------------------------------------------ helpers
async function wsOr404(id) {
  const w = await one(`SELECT * FROM yt_workspaces WHERE id=$1`, [id]);
  if (!w) throw new HttpError(404, "Workspace not found");
  return w;
}
const wsChannelIds = async id => (await q(`SELECT channel_id FROM yt_workspace_channels WHERE workspace_id=$1`, [id])).map(r => r.channel_id);
async function linkChannels(wsId, ids) {
  if (ids.length) await bulkInsert("yt_workspace_channels", ids.map(c => ({ workspace_id: wsId, channel_id: c })));
}
async function resolveMine(ref) {
  if (!ref) return null;
  const id = await resolveChannel(ref);
  if (!id) throw new HttpError(400, `Couldn't find a YouTube channel for "${ref}"`);
  await fetchChannels([id], "mine");
  return id;
}
async function neverScanned(ids) {
  if (!ids.length) return [];
  return (await q(`SELECT id FROM yt_channels WHERE id = ANY($1) AND scanned_at IS NULL`, [ids])).map(r => r.id);
}

// ------------------------------------------------------------------ workspaces + channels
async function state() {
  const ws = await q(`SELECT w.*, c.title AS mc_title, c.handle AS mc_handle, c.subs AS mc_subs, c.thumb AS mc_thumb,
      (SELECT COUNT(*) FROM yt_workspace_channels x WHERE x.workspace_id=w.id)::int AS channel_count,
      (SELECT COUNT(*) FROM yt_saved s WHERE s.workspace_id=w.id)::int AS saved_count,
      (SELECT MAX(ch.scanned_at) FROM yt_channels ch JOIN yt_workspace_channels x ON x.channel_id=ch.id WHERE x.workspace_id=w.id) AS last_scan
    FROM yt_workspaces w LEFT JOIN yt_channels c ON c.id=w.my_channel_id ORDER BY w.id`);
  const queued = await one(`SELECT COUNT(*)::int AS n FROM yt_productions WHERE status='queued'`);
  const pending = await one(`SELECT COUNT(*)::int AS n FROM yt_transcript_requests`);
  return {
    workspaces: ws.map(w => ({
      id: w.id, name: w.name, niche: w.niche, color: w.color, channel_count: w.channel_count, saved_count: w.saved_count, last_scan: w.last_scan,
      my_channel: w.my_channel_id ? { id: w.my_channel_id, title: w.mc_title, handle: w.mc_handle, subs: w.mc_subs != null ? +w.mc_subs : null, thumb: w.mc_thumb } : null,
    })),
    quota: { used: await quotaToday(), limit: 10000 }, queued_scripts: queued.n, pending_transcripts: pending.n,
  };
}

async function createWs(b) {
  const name = (b.name || "").trim();
  if (!name) throw new HttpError(400, "Give the workspace a name");
  const mine = await resolveMine((b.my_channel || "").trim());
  const n = (await one(`SELECT COUNT(*)::int AS n FROM yt_workspaces`)).n;
  const r = await one(`INSERT INTO yt_workspaces(name, my_channel_id, niche, color) VALUES($1,$2,$3,$4) RETURNING id`,
    [name, mine, (b.niche || "").trim(), COLORS[n % COLORS.length]]);
  return { id: r.id, refresh: await neverScanned(mine ? [mine] : []) };
}

async function updateWs(id, b) {
  const w = await wsOr404(id);
  let mine = w.my_channel_id;
  if ("my_channel" in b) { const ref = (b.my_channel || "").trim(); mine = ref ? await resolveMine(ref) : null; }
  await q(`UPDATE yt_workspaces SET name=$1, niche=$2, my_channel_id=$3 WHERE id=$4`,
    [(b.name || w.name).trim(), b.niche ?? w.niche, mine, id]);
  return { ok: true, refresh: await neverScanned(mine ? [mine] : []) };
}

async function deleteWs(id) {
  for (const t of ["yt_workspace_channels", "yt_saved", "yt_hidden", "yt_links", "yt_productions"]) await q(`DELETE FROM ${t} WHERE workspace_id=$1`, [id]);
  await q(`DELETE FROM yt_workspaces WHERE id=$1`, [id]);
  return { ok: true };
}

async function listChannels(id) {
  await wsOr404(id);
  const rows = await q(`SELECT c.*, wc.added_at AS linked_at FROM yt_channels c JOIN yt_workspace_channels wc ON wc.channel_id=c.id
                        WHERE wc.workspace_id=$1 ORDER BY c.subs DESC NULLS LAST`, [id]);
  const stats = await q(`SELECT channel_id, COUNT(*)::int AS n,
        percentile_cont(0.5) WITHIN GROUP (ORDER BY views) FILTER (WHERE NOT is_short AND published_at < now() - interval '7 days'
          AND NOT (views >= 10000 AND likes * 1000.0 / NULLIF(views,0) < 0.5)) AS med
      FROM yt_videos WHERE channel_id = ANY($1) AND NOT is_live GROUP BY channel_id`, [rows.map(r => r.id)]);
  const by = Object.fromEntries(stats.map(s => [s.channel_id, s]));
  return {
    channels: rows.map(c => ({
      id: c.id, title: c.title, handle: c.handle, thumb: c.thumb, subs: c.subs != null ? +c.subs : null, video_count: c.video_count,
      tracked_videos: by[c.id]?.n || 0, median_views: by[c.id]?.med != null ? Math.round(by[c.id].med) : null,
      scanned_at: c.scanned_at, linked_at: c.linked_at,
    })),
  };
}

async function addChannels(id, b) {
  await wsOr404(id);
  let refs = b.refs || [];
  if (typeof refs === "string") refs = refs.split(/\r?\n/);
  refs = refs.map(r => r.trim()).filter(Boolean);
  if (!refs.length) throw new HttpError(400, "Paste at least one channel link or @handle");
  const ids = [], failed = [];
  for (const r of refs) { const cid = await resolveChannel(r); cid ? ids.push(cid) : failed.push(r); }
  if (ids.length) { await fetchChannels(ids, "manual"); await linkChannels(id, ids); }
  return { added: ids.length, failed, refresh: await neverScanned(ids) };
}

async function discover(id, b) {
  await wsOr404(id);
  const query = (b.query || "").trim();
  if (!query) throw new HttpError(400, "Type a topic to search for");
  const before = new Set(await wsChannelIds(id));
  const { channelIds } = await searchYouTube(query, +b.days || 30, b.format || "both");
  await linkChannels(id, channelIds);
  const fresh = channelIds.filter(c => !before.has(c));
  return { found: channelIds.length, added: fresh.length, refresh: fresh };
}

async function refreshPlan(id) {
  const w = await wsOr404(id);
  const ids = await wsChannelIds(id);
  if (w.my_channel_id) ids.push(w.my_channel_id);
  return { channel_ids: [...new Set(ids)] };
}

// ------------------------------------------------------------------ videos, topics, flags
async function videos(id, p) {
  await wsOr404(id);
  const vids = await compute(await wsChannelIds(id), +(p.get("days") || 90));
  const saved = new Set((await q(`SELECT video_id FROM yt_saved WHERE workspace_id=$1`, [id])).map(r => r.video_id));
  const hidden = new Set((await q(`SELECT video_id FROM yt_hidden WHERE workspace_id=$1`, [id])).map(r => r.video_id));
  for (const v of vids) { v.saved = saved.has(v.id); v.hidden = hidden.has(v.id); }
  const ids = vids.map(v => v.id);
  const has = ids.length ? (await q(`SELECT video_id FROM yt_transcripts WHERE video_id = ANY($1)`, [ids])).map(r => r.video_id) : [];
  return { videos: vids, has_transcript: has };
}

async function topics(id, p) {
  const vids = (await compute(await wsChannelIds(id), +(p.get("days") || 30))).filter(v => !v.is_short && v.median_views >= 200);
  return { topics: topicTable(vids, 3, 40) };
}

async function toggle(id, table, b, on) {
  if (!b.video_id) throw new HttpError(400, "video_id missing");
  if (on) await q(`INSERT INTO ${table}(workspace_id, video_id) VALUES($1,$2) ON CONFLICT DO NOTHING`, [id, b.video_id]);
  else await q(`DELETE FROM ${table} WHERE workspace_id=$1 AND video_id=$2`, [id, b.video_id]);
  // Saving (starring) puts the video in the content pipeline at Stage Ideas = Production > Waiting for script,
  // unless a record already references it. Unsaving leaves the record alone: the pipeline is the source of truth.
  if (table === "yt_saved" && on) {
    const r = await videoIdea(id, b.video_id);
    await q(`UPDATE yt_saved SET pipeline_id=$1 WHERE workspace_id=$2 AND video_id=$3`, [r.item.id, id, b.video_id]);
    await setMachine(id, r.item.id, true);
    return { ok: true, existing: !!r.existing, item: r.item };
  }
  return { ok: true };
}

async function transcript(vid) {
  try {
    const t = await getTranscript(vid);
    const v = await one(`SELECT v.title, c.title AS ch FROM yt_videos v LEFT JOIN yt_channels c ON c.id=v.channel_id WHERE v.id=$1`, [vid]);
    return { ...t, title: v?.title || vid, channel: v?.ch || "", url: `https://www.youtube.com/watch?v=${vid}` };
  } catch (e) {
    const err = new HttpError(e.code === "blocked" ? 202 : 404, e.message); err.code = e.code; throw err;
  }
}

// ------------------------------------------------------------------ my videos + compare
async function myVideosRoute(id) {
  const w = await wsOr404(id);
  if (!w.my_channel_id) return { linked: false };
  const ch = await one(`SELECT scanned_at FROM yt_channels WHERE id=$1`, [w.my_channel_id]);
  if (!ch?.scanned_at) return { linked: true, refresh: [w.my_channel_id], videos: [], summary: null };
  const [mv, analytics] = await Promise.all([myVideos(id, w.my_channel_id), channelAnalytics(w.my_channel_id)]);
  return { linked: true, ...mv, analytics };
}

async function compare(p) {
  const m = await videoStats(p.get("mine")), o = await videoStats(p.get("orig"));
  if (!m || !o) throw new HttpError(404, "One of the videos isn't in the database yet");
  const oAtMyAge = m.age_days < o.age_days ? Math.round(o.views * growthFraction(m.age_days) / growthFraction(o.age_days)) : o.views;
  const title = titleDiff(m.title, o.title);
  let script = null;
  if (p.get("scripts") === "1") {
    script = {};
    const texts = {};
    for (const [k, v] of [["mine", m], ["original", o]]) {
      try { texts[k] = (await getTranscript(v.id)).text; script[k] = scriptStats(texts[k], v.duration); }
      catch (e) { script[k] = { error: e.message }; }
    }
    if (texts.mine && texts.original) script.similarity = Math.round(shingleSimilarity(texts.mine, texts.original) * 100) / 100;
  }
  return { mine: m, original: o, original_views_at_my_age: oAtMyAge, title, script, ...diagnose(m, o, title, script) };
}

async function link(id, b, on) {
  const w = await wsOr404(id);
  const mine = await ensureVideo(b.mine), orig = await ensureVideo(b.original);
  if (!mine || !orig) throw new HttpError(400, "Couldn't find one of those videos. Paste a full YouTube link.");
  if (on) {
    const v = await one(`SELECT channel_id FROM yt_videos WHERE id=$1`, [mine]);
    if (w.my_channel_id && v.channel_id !== w.my_channel_id) throw new HttpError(400, "That first video isn't from your channel");
    await q(`INSERT INTO yt_links(workspace_id, my_video_id, original_video_id, source) VALUES($1,$2,$3,$4) ON CONFLICT DO NOTHING`,
      [id, mine, orig, b.source || "manual"]);
  } else await q(`DELETE FROM yt_links WHERE my_video_id=$1 AND original_video_id=$2`, [mine, orig]);
  return { ok: true, mine, original: orig };
}

// ------------------------------------------------------------------ production queue
async function productionRow(pr, full = false) {
  const s = pr.source_video_id ? await videoStats(pr.source_video_id) : null;
  const w = await one(`SELECT name, niche, my_channel_id FROM yt_workspaces WHERE id=$1`, [pr.workspace_id]);
  const d = { ...pr, workspace: w };
  d.source = s ? { id: s.id, title: s.title, thumb: s.thumb, channel: s.channel, views: s.views, multiplier: s.multiplier, duration: s.duration, url: s.url } : null;
  if (!full) { d.script_preview = (pr.script || "").slice(0, 240); delete d.script; }
  if (pr.my_video_id) {
    const mv = await videoStats(pr.my_video_id);
    d.my_video = mv ? { id: mv.id, title: mv.title, thumb: mv.thumb, views: mv.views, age_days: mv.age_days, url: mv.url } : null;
  }
  return d;
}

/** The content machine switch on a pipeline card (yt_machine). */
async function setMachine(wsId, rec, on) {
  await q(`INSERT INTO yt_machine(pipeline_id, workspace_id, "on") VALUES($1,$2,$3)
      ON CONFLICT (pipeline_id) DO UPDATE SET "on"=EXCLUDED."on", changed_at=now()`, [rec, wsId, !!on]);
  return { ok: true, on: !!on };
}
async function produceVideo(wsId, b) {
  const r = await videoIdea(wsId, b.video_id, { format: { long: "Long", short: "Short" }[b.format] || "Long", notes: b.notes });
  await setMachine(wsId, r.item.id, true);
  return r;
}

/** A YouTube video's pipeline record (existing or new). Used by starring and Produce. */
async function videoIdea(wsId, videoId, opts = {}) {
  const ws = await wsOr404(wsId);
  const vid = await ensureVideo(videoId || "");
  const s = vid ? await videoStats(vid) : null;
  if (!s) throw new HttpError(400, "Video not found");
  return ok(await ideaForVideo(ws, { id: s.id, title: s.title }, opts));
}

// Old Production cards (Neon yt_productions, before 2026-12-31) are copied once into the pipeline and then left
// read-only: a copied card (pipeline_id set) is no longer listed here, so the content machine skips it too.
// The content machine reads this same list, so it works on the pipeline through job tickets: every Waiting for script
// card that has a source video, its content machine switch on (yt_machine) and no YSM run on it gets a ticket row (ticket=true, pipeline_id = the card). Its
// script goes back onto the card (productionScript). The helper itself needs no change.
async function syncTickets() {
  for (const ws of await q(`SELECT * FROM yt_workspaces`)) {
    let board;
    try { board = await listBoard(ws); } catch (e) { console.error("tickets", ws.id, e.message); continue; }
    const on = new Set((await q(`SELECT pipeline_id FROM yt_machine WHERE workspace_id=$1 AND "on"`, [ws.id])).map(r => r.pipeline_id));
    const waiting = board.items.filter(i => i.column === "waiting" && i.video_id && !i.cm_script && on.has(i.id));
    const busy = new Set((await q(`SELECT source_rec FROM yt_ysm_runs WHERE workspace_id=$1 AND status IN ('queued','working') AND source_rec IS NOT NULL`, [ws.id])).map(r => r.source_rec));
    const have = new Map((await q(`SELECT id, pipeline_id, status FROM yt_productions WHERE workspace_id=$1 AND ticket`, [ws.id])).map(r => [r.pipeline_id, r]));
    const want = new Set();
    for (const i of waiting) {
      if (busy.has(i.id)) continue;
      want.add(i.id);
      const t = have.get(i.id);
      if (!t) await q(`INSERT INTO yt_productions(workspace_id, source_video_id, format, status, notes, pipeline_id, ticket)
          VALUES($1,$2,$3,'queued',$4,$5,true)`, [ws.id, i.video_id, i.format === "Short" ? "short" : "long", [i.angle, i.notes].filter(Boolean).join("\n\n"), i.id]);
      else if (t.status === "withdrawn") await q(`UPDATE yt_productions SET status='queued', updated_at=now() WHERE id=$1`, [t.id]);
    }
    // A card that moved on, got a YSM run, or was deleted is taken off the content machine's list.
    for (const [rec, t] of have) if (t.status === "queued" && !want.has(rec))
      await q(`UPDATE yt_productions SET status='withdrawn', updated_at=now() WHERE id=$1`, [t.id]);
  }
}

async function productions(p) {
  if (!p.get("workspace")) await syncTickets();
  // A card whose Get scripting run has finished moves from Waiting for script to Script ready
  // (before any listing, so the content machine never picks it up as still waiting).
  await q(`UPDATE yt_productions p SET status='scripted', scripted_at=COALESCE(p.scripted_at, r.finished_at, now()), updated_at=now()
      FROM yt_ysm_runs r WHERE p.ysm_run_id=r.id AND r.status='done' AND p.status='queued'`);
  const conds = ["(pipeline_id IS NULL OR ticket)"], args = [];
  if (p.get("status")) { args.push(p.get("status")); conds.push(`status=$${args.length}`); }
  if (p.get("workspace")) { args.push(+p.get("workspace")); conds.push(`workspace_id=$${args.length}`); }
  const rows = await q(`SELECT * FROM yt_productions WHERE ${conds.join(" AND ")} ORDER BY created_at DESC`, args);
  const items = await Promise.all(rows.map(r => productionRow(r)));
  const runIds = rows.map(r => r.ysm_run_id).filter(Boolean);
  if (runIds.length) {
    const runs = new Map((await q(`SELECT id, status, error FROM yt_ysm_runs WHERE id = ANY($1::int[])`, [runIds])).map(r => [r.id, r]));
    for (const it of items) if (it.ysm_run_id) it.ysm = runs.get(it.ysm_run_id) || null;
  }
  const out = { items };
  if (p.get("workspace")) out.pc_online = (await feedStatus(+p.get("workspace"))).pc_online;
  return out;
}

/** "Get scripting" on a Waiting for script card: queue a YSM run for that video and remember it on the card. */
async function productionYsm(pid) {
  const pr = await one(`SELECT * FROM yt_productions WHERE id=$1`, [pid]);
  if (!pr) throw new HttpError(404, "Production item not found");
  if (pr.ysm_run_id) {
    const open = await one(`SELECT * FROM yt_ysm_runs WHERE id=$1 AND status IN ('queued','working')`, [pr.ysm_run_id]);
    if (open) return { existing: true, run_id: open.id };
  }
  const s = pr.source_video_id ? await videoStats(pr.source_video_id) : null;
  if (!s) throw new HttpError(400, "This card's video is not in the database any more");
  const topic = [`${s.title}${pr.format === "short" ? " (as a Short)" : ""}`,
    `Remix of ${s.channel}'s video https://www.youtube.com/watch?v=${s.id}`, pr.notes ? `Notes: ${pr.notes}` : ""].filter(Boolean).join(". ");
  const r = ok(await queueYsm(await wsOr404(pr.workspace_id), { topic }));
  await q(`UPDATE yt_productions SET ysm_run_id=$1, updated_at=now() WHERE id=$2`, [r.run.id, pid]);
  return { ok: true, run_id: r.run.id };
}

async function productionGet(pid, p) {
  const pr = await one(`SELECT * FROM yt_productions WHERE id=$1`, [pid]);
  if (!pr) throw new HttpError(404, "Production item not found");
  const d = await productionRow(pr, true);
  if (p.get("transcript") !== "0" && pr.source_video_id) {
    try { d.source_transcript = (await getTranscript(pr.source_video_id)).text; }
    catch (e) { d.source_transcript = null; d.transcript_error = e.message; d.transcript_code = e.code; }
  }
  return d;
}

async function productionCreate(id, b) {
  await wsOr404(id);
  const vid = await ensureVideo(b.video_id || "");
  if (!vid) throw new HttpError(400, "Video not found");
  const fmt = b.format === "short" ? "short" : "long";
  const dup = await one(`SELECT id FROM yt_productions WHERE workspace_id=$1 AND source_video_id=$2 AND format=$3 AND status<>'published'`, [id, vid, fmt]);
  if (dup) return { id: dup.id, existing: true };
  const r = await one(`INSERT INTO yt_productions(workspace_id, source_video_id, format, status, notes) VALUES($1,$2,$3,'queued',$4) RETURNING id`,
    [id, vid, fmt, b.notes || ""]);
  return { id: r.id };
}

async function productionUpdate(pid, b) {
  const pr = await one(`SELECT * FROM yt_productions WHERE id=$1`, [pid]);
  if (!pr) throw new HttpError(404, "Production item not found");
  let status = b.status || pr.status, myVid = pr.my_video_id;
  if (!STATUSES.includes(status)) throw new HttpError(400, `Status must be one of ${STATUSES.join(", ")}`);
  if (b.my_video) {
    myVid = await ensureVideo(b.my_video);
    if (!myVid) throw new HttpError(400, "Couldn't find that video. Paste the full YouTube link of your published video.");
    status = "published";
    if (pr.source_video_id) await q(`INSERT INTO yt_links(workspace_id, my_video_id, original_video_id, source) VALUES($1,$2,$3,'production') ON CONFLICT DO NOTHING`,
      [pr.workspace_id, myVid, pr.source_video_id]);
  }
  await q(`UPDATE yt_productions SET status=$1, notes=$2, format=$3, my_video_id=$4, updated_at=now() WHERE id=$5`,
    [status, b.notes ?? pr.notes, b.format || pr.format, myVid, pid]);
  return { ok: true };
}

async function productionScript(pid, b) {
  const script = (b.script || "").trim();
  if (!script) throw new HttpError(400, "script is empty");
  const r = await q(`UPDATE yt_productions SET script=$1, scripted_at=now(), updated_at=now(),
                     status = CASE WHEN status IN ('queued','withdrawn') THEN 'scripted' ELSE status END WHERE id=$2 RETURNING *`, [script, pid]);
  if (!r.length) throw new HttpError(404, "Production item not found");
  // A ticket's script belongs on its pipeline card, which then moves to Script ready.
  if (r[0].ticket && r[0].pipeline_id) return { ok: true, pipeline: ok(await saveMachineScript(await wsOr404(r[0].workspace_id), r[0].pipeline_id, script)) };
  return { ok: true };
}

// ------------------------------------------------------------------ PC bridge: transcripts + one-time import
async function uploadTranscript(b) {
  if (!/^[\w-]{11}$/.test(b.video_id || "")) throw new HttpError(400, "Bad video id");
  let text = b.text;
  if (!text && Array.isArray(b.snippets)) text = paragraphs(b.snippets);
  if (!text) throw new HttpError(400, "text missing");
  await q(`INSERT INTO yt_transcripts(video_id, lang, text, source) VALUES($1,$2,$3,'pc')
           ON CONFLICT(video_id) DO UPDATE SET text=EXCLUDED.text, lang=EXCLUDED.lang, source='pc', fetched_at=now()`, [b.video_id, b.lang || "en", text]);
  await q(`DELETE FROM yt_transcript_requests WHERE video_id=$1`, [b.video_id]);
  return { ok: true };
}

const IMPORT_TABLES = {
  yt_channels: "(id) DO NOTHING", yt_videos: "(id) DO NOTHING", yt_video_snaps: "DO NOTHING", yt_workspaces: "(id) DO NOTHING",
  yt_workspace_channels: "DO NOTHING", yt_saved: "DO NOTHING", yt_hidden: "DO NOTHING", yt_transcripts: "(video_id) DO NOTHING",
  yt_productions: "(id) DO NOTHING", yt_links: "DO NOTHING", yt_quota: "DO NOTHING",
};
async function importRows(b) {
  const conflict = IMPORT_TABLES[b.table];
  if (!conflict) throw new HttpError(400, "Unknown table");
  await bulkInsert(b.table, b.rows || [], { conflict });
  if (b.table === "yt_workspaces" || b.table === "yt_productions")
    await q(`SELECT setval(pg_get_serial_sequence('${b.table}','id'), GREATEST((SELECT COALESCE(MAX(id),1) FROM ${b.table}), 1))`);
  return { ok: true, n: (b.rows || []).length };
}


// ------------------------------------------------------------------ daily idea feed (lib/yt/feed.js)
async function ideas(id, p) {
  await wsOr404(id);
  const days = (await q(`SELECT day::text AS day, COUNT(*)::int AS n FROM yt_ideas WHERE workspace_id=$1 GROUP BY day ORDER BY day DESC LIMIT 14`, [id]));
  const day = p.get("day") || days[0]?.day || feedDay();
  const rows = await q(`SELECT * FROM yt_ideas WHERE workspace_id=$1 AND day=$2 ORDER BY (status='skipped'), fit DESC NULLS LAST, perf_score DESC`, [id, day]);
  const items = [];
  for (const r of rows) {
    const s = await videoStats(r.video_id);
    items.push({ id: r.id, day, status: r.status, basis: r.basis, fit: r.fit, perf_score: r.perf_score, error: r.error,
      production_id: r.production_id, airtable_id: r.airtable_id, breakdown: r.breakdown, video: s });
  }
  return { day, today: feedDay(), days, items, status: await feedStatus(id) };
}

async function ideaOr404(iid) {
  const r = await one(`SELECT * FROM yt_ideas WHERE id=$1`, [iid]);
  if (!r) throw new HttpError(404, "Idea not found");
  return r;
}

/** Send an idea to the production queue; the reframe goes into the notes for the content-machine script skill. */
/** "Add to ideas" on an outlier card: create its record on the Ideas board (or straight in Scripting). */
async function ideaProduce(iid, b) {
  const idea = await ideaOr404(iid);
  if (idea.airtable_id) return { existing: true, airtable_id: idea.airtable_id };
  const ws = await wsOr404(idea.workspace_id);
  const rf = idea.breakdown?.reframe || {};
  const titles = (rf.titles || []).filter(t => t !== b.title);
  const r = await createIdea(ws, {
    title: b.title || titles[0], source: "Outlier feed", stage: b.stage, notes: b.notes,
    format: { long: "Long", short: "Short", both: "Both" }[b.format] || "Long",
    angle: rf.angle, titles, reference: `https://www.youtube.com/watch?v=${idea.video_id}`,
  });
  if (r.error) throw new HttpError(r.status || 400, r.error);
  await q(`UPDATE yt_ideas SET status='picked', airtable_id=$1, updated_at=now() WHERE id=$2`, [r.item.id, iid]);
  return r;
}

// Production board: the content pipeline's stages for this workspace's channel (lib/yt/pipeline.js listBoard),
// with the source video's stats for a record that references a YouTube video.
async function boardList(id) {
  const [board, runs, st, legacy] = await Promise.all([listBoard(await wsOr404(id)), listYsm(id), feedStatus(id),
    one(`SELECT COUNT(*)::int AS n FROM yt_productions WHERE workspace_id=$1 AND pipeline_id IS NULL`, [id])]);
  const vids = [...new Set(board.items.map(i => i.video_id).filter(Boolean))];
  const stats = new Map(await Promise.all(vids.map(async v => [v, await videoStats(v).catch(() => null)])));
  for (const it of board.items) {
    const s = it.video_id && stats.get(it.video_id);
    it.video = s ? { id: s.id, title: s.title, thumb: s.thumb, channel: s.channel, views: s.views, multiplier: s.multiplier, url: s.url } : null;
  }
  const on = new Set((await q(`SELECT pipeline_id FROM yt_machine WHERE workspace_id=$1 AND "on"`, [id])).map(r => r.pipeline_id));
  const cmp = await compareSummary(id);
  for (const it of board.items) { it.machine = on.has(it.id); it.compare = cmp.get(it.id) || null; }
  return { ...board, ysm: runs, pc_online: st.pc_online, legacy: legacy.n };
}

// One-time copy of the old Production cards into the pipeline. Neon status → stage. Nothing is deleted.
const LEGACY_STAGE = { queued: "Ideas", scripted: "Scripting", in_production: "Production", published: "Live" };
async function legacyCopy(id, b) {
  const ws = await wsOr404(id);
  const rows = await q(`SELECT * FROM yt_productions WHERE workspace_id=$1 AND pipeline_id IS NULL ORDER BY created_at`, [id]);
  const out = { total: rows.length, copied: 0, already: 0, no_video: 0, done: 0 };
  const look = async pr => {
    // A card that Get scripting already scripted has its record: the one YSM saved.
    const run = pr.ysm_run_id ? await one(`SELECT record_id FROM yt_ysm_runs WHERE id=$1 AND status='done' AND record_id IS NOT NULL`, [pr.ysm_run_id]) : null;
    const s = pr.source_video_id ? await videoStats(pr.source_video_id).catch(() => null) : null;
    return { pr, rec: run?.record_id || null, s };
  };
  if (b.dry) {
    const store = await storeFor(channelFor(ws).table);
    for (const x of await Promise.all(rows.map(look))) {
      if (x.rec || (x.s && await store.findRef(x.s.id))) out.already++;
      else if (x.s) out.copied++; else out.no_video++;
    }
    return { ...out, dry: true, by_status: rows.reduce((a, r) => (a[r.status] = (a[r.status] || 0) + 1, a), {}) };
  }
  // A batch at a time, so one call stays well inside the function time limit; the page calls again until a batch
  // copies nothing. A card whose video is no longer in the database is left as it is (and counted).
  const lim = Math.min(+b.limit || 15, 25);
  for (const pr of rows) {
    if (out.done >= lim) break;
    const { rec, s } = await look(pr);
    let pid = rec;
    if (!pid && s) {
      const mine = pr.my_video_id ? await videoStats(pr.my_video_id).catch(() => null) : null;
      const r = await ideaForVideo(ws, { id: s.id, title: s.title }, {
        stage: LEGACY_STAGE[pr.status] || "Ideas", format: pr.format === "short" ? "Short" : "Long", notes: pr.notes,
        extra: { "Content Machine Script": pr.script, "Published Video URL": mine?.url } });
      pid = r.item.id; r.existing ? out.already++ : out.copied++;
    } else if (pid) out.already++;
    else { out.no_video++; continue; }
    await q(`UPDATE yt_productions SET pipeline_id=$1, updated_at=now() WHERE id=$2`, [pid, pr.id]);
    if (pr.status === "queued") await setMachine(id, pid, true);   // it was in the content machine's queue
    out.done++;
  }
  out.left = (await one(`SELECT COUNT(*)::int AS n FROM yt_productions WHERE workspace_id=$1 AND pipeline_id IS NULL`, [id])).n;
  return out;
}
const ok = r => { if (r.error) throw Object.assign(new HttpError(r.status || 400, r.error), { code: r.code }); return r; };
async function ysmQueue(id, b) { return ok(await queueYsm(await wsOr404(id), b)); }
async function boardCreate(id, b) {
  const r = await createIdea(await wsOr404(id), { ...b, source: "My idea" });
  if (r.error) throw new HttpError(r.status || 400, r.error);
  return r;
}
async function boardStage(id, rec, b) {
  const r = await setStage(await wsOr404(id), rec, b.stage);
  if (r.error) throw new HttpError(r.status || 400, r.error);
  return r;
}

async function ideaStatus(iid, status) {
  await ideaOr404(iid);
  // Un-skipping returns an idea to "ready", or to "pending" if it was never broken down.
  await q(`UPDATE yt_ideas SET status = CASE WHEN $1='ready' AND breakdown IS NULL THEN 'pending' ELSE $1 END, updated_at=now() WHERE id=$2`, [status, iid]);
  return { ok: true };
}

/** Send one idea back to the PC for another breakdown. */
async function ideaRetry(iid) {
  const idea = await ideaOr404(iid);
  await q(`UPDATE yt_ideas SET status='pending', attempts=0, error=NULL, updated_at=now() WHERE id=$1`, [iid]);
  return { ok: true, request_id: await requestBreakdowns(idea.workspace_id) };
}

async function ideaBreakdown(iid, b) {
  const r = await saveBreakdown(iid, b);
  if (r.error) throw new HttpError(r.status || 400, r.error);
  return r;
}

// ------------------------------------------------------------------ routes
const N = x => +x;
const stErr = async fn => { try { return await fn(); } catch (e) { if (e.status) throw new HttpError(e.status, e.message); throw e; } };
// v1 (2026-12-22): the VPS helper sleeps (one check a day) until this page wakes it. machine.lsfg.ca is its own
// address; hub.lsfg.ca/cm-wake keeps working while the hub exists. Either reaches the helper's listener via Caddy.
const WAKE_URLS = ["https://machine.lsfg.ca/wake", "https://hub.lsfg.ca/cm-wake"];
async function wakeHelper() {
  const tok = process.env.CONTENT_MACHINE_TOKEN;
  if (!tok) return { awake: false, error: "CONTENT_MACHINE_TOKEN isn't set" };
  for (const u of WAKE_URLS) {
    try {
      const r = await (globalThis.__wakeFetch || fetch)(u, { method: "POST", headers: { Authorization: `Bearer ${tok}` }, signal: AbortSignal.timeout(5000) });
      if (r.ok) return { awake: true, via: new URL(u).host };
    } catch { /* address missing or helper down: try the next one */ }
  }
  return { awake: false };
}

const ROUTES = [
  ["GET", /^\/state$/, () => state()],
  ["POST", /^\/helper\/wake$/, () => wakeHelper()],
  ["GET", /^\/balances$/, () => balances()],
  // Script compare (lib/yt/scripts.js)
  ["GET", /^\/workspaces\/(\d+)\/scripts\/(rec[A-Za-z0-9]{14}|[0-9a-f-]{36})$/, async m => scriptsFor(await wsOr404(N(m[1])), m[2])],
  ["POST", /^\/workspaces\/(\d+)\/scripts\/(rec[A-Za-z0-9]{14}|[0-9a-f-]{36})\/paste$/, async (m, p, b) => stErr(() => wsOr404(N(m[1])).then(w => pasteScript(w, m[2], b)))],
  ["POST", /^\/workspaces\/(\d+)\/scripts\/(rec[A-Za-z0-9]{14}|[0-9a-f-]{36})\/claude$/, async m => stErr(() => wsOr404(N(m[1])).then(w => queueClaude(w, m[2])))],
  ["POST", /^\/workspaces\/(\d+)\/scripts\/(rec[A-Za-z0-9]{14}|[0-9a-f-]{36})\/discard\/(\d+)$/, async m => stErr(() => wsOr404(N(m[1])).then(w => discardDraft(w, m[2], N(m[3]))))],
  ["GET", /^\/claude-scripts\/next$/, async () => { await markSeen(); return nextClaude(); }],
  ["POST", /^\/claude-scripts\/(\d+)\/result$/, async (m, p, b) => stErr(() => claudeResult(N(m[1]), b))],
  ["POST", /^\/workspaces\/(\d+)\/scripts\/(rec[A-Za-z0-9]{14}|[0-9a-f-]{36})\/keep\/(\d+)$/, async (m, p, b) => stErr(() => wsOr404(N(m[1])).then(w => keepScript(w, m[2], N(m[3]), b)))],
  ["POST", /^\/workspaces\/(\d+)\/scripts\/(rec[A-Za-z0-9]{14}|[0-9a-f-]{36})\/subscribr$/, async m => stErr(() => wsOr404(N(m[1])).then(w => startSubscribr(w, m[2])))],
  ["POST", /^\/workspaces\/(\d+)\/subscribr\/(\d+)\/approve$/, async m => stErr(() => wsOr404(N(m[1])).then(w => approveSubscribr(w, N(m[2]))))],
  ["POST", /^\/workspaces\/(\d+)\/subscribr\/(\d+)\/cancel$/, async m => stErr(() => wsOr404(N(m[1])).then(w => cancelSubscribr(w, N(m[2]))))],
  ["GET", /^\/subscribr\/next$/, () => nextSubscribr()],
  ["POST", /^\/subscribr\/(\d+)\/result$/, async (m, p, b) => stErr(() => subscribrResult(N(m[1]), b))],
  ["POST", /^\/balances\/(\w+)$/, async (m, p, b) => {
    try { return await recordBalance(m[1], b, ["agent", "pc"].includes(b.source) ? b.source : "manual"); }
    catch (e) { if (e.status) throw new HttpError(e.status, e.message); throw e; }
  }],
  ["POST", /^\/workspaces$/, (m, p, b) => createWs(b)],
  ["PATCH", /^\/workspaces\/(\d+)$/, (m, p, b) => updateWs(N(m[1]), b)],
  ["DELETE", /^\/workspaces\/(\d+)$/, m => deleteWs(N(m[1]))],
  ["GET", /^\/workspaces\/(\d+)\/channels$/, m => listChannels(N(m[1]))],
  ["POST", /^\/workspaces\/(\d+)\/channels$/, (m, p, b) => addChannels(N(m[1]), b)],
  ["DELETE", /^\/workspaces\/(\d+)\/channels\/([\w-]+)$/, async m => { await q(`DELETE FROM yt_workspace_channels WHERE workspace_id=$1 AND channel_id=$2`, [N(m[1]), m[2]]); return { ok: true }; }],
  ["POST", /^\/workspaces\/(\d+)\/discover$/, (m, p, b) => discover(N(m[1]), b)],
  ["GET", /^\/workspaces\/(\d+)\/refresh-plan$/, m => refreshPlan(N(m[1]))],
  ["POST", /^\/refresh$/, (m, p, b) => refreshChannels((b.channel_ids || []).slice(0, 12))],
  ["GET", /^\/workspaces\/(\d+)\/videos$/, (m, p) => videos(N(m[1]), p)],
  ["GET", /^\/workspaces\/(\d+)\/topics$/, (m, p) => topics(N(m[1]), p)],
  ["POST", /^\/workspaces\/(\d+)\/saved$/, (m, p, b) => toggle(N(m[1]), "yt_saved", b, true)],
  ["POST", /^\/workspaces\/(\d+)\/unsave$/, (m, p, b) => toggle(N(m[1]), "yt_saved", b, false)],
  ["POST", /^\/workspaces\/(\d+)\/hide$/, (m, p, b) => toggle(N(m[1]), "yt_hidden", b, true)],
  ["POST", /^\/workspaces\/(\d+)\/unhide$/, (m, p, b) => toggle(N(m[1]), "yt_hidden", b, false)],
  ["GET", /^\/transcript\/([\w-]{11})$/, m => transcript(m[1])],
  ["GET", /^\/workspaces\/(\d+)\/myvideos$/, m => myVideosRoute(N(m[1]))],
  ["GET", /^\/compare$/, (m, p) => compare(p)],
  ["POST", /^\/workspaces\/(\d+)\/links$/, (m, p, b) => link(N(m[1]), b, true)],
  ["POST", /^\/workspaces\/(\d+)\/unlink$/, (m, p, b) => link(N(m[1]), b, false)],
  ["GET", /^\/workspaces\/(\d+)\/ideas$/, (m, p) => ideas(N(m[1]), p)],
  ["POST", /^\/ideas\/(\d+)\/produce$/, (m, p, b) => ideaProduce(N(m[1]), b)],
  ["POST", /^\/workspaces\/(\d+)\/pipeline$/, (m, p, b) => produceVideo(N(m[1]), b)],
  ["POST", /^\/workspaces\/(\d+)\/board\/(rec[A-Za-z0-9]{14}|[0-9a-f-]{36})\/machine$/, (m, p, b) => setMachine(N(m[1]), m[2], b.on)],
  ["POST", /^\/workspaces\/(\d+)\/legacy$/, (m, p, b) => legacyCopy(N(m[1]), b || {})],
  ["GET", /^\/workspaces\/(\d+)\/board$/, m => boardList(N(m[1]))],
  ["POST", /^\/workspaces\/(\d+)\/board$/, (m, p, b) => boardCreate(N(m[1]), b)],
  ["POST", /^\/workspaces\/(\d+)\/board\/(rec[A-Za-z0-9]{14}|[0-9a-f-]{36})\/stage$/, (m, p, b) => boardStage(N(m[1]), m[2], b)],
  ["POST", /^\/workspaces\/(\d+)\/ysm$/, (m, p, b) => ysmQueue(N(m[1]), b)],
  ["POST", /^\/ysm\/(\d+)\/cancel$/, async m => ok(await cancelYsm(N(m[1])))],
  ["GET", /^\/ysm\/next$/, () => nextYsm()],
  ["POST", /^\/ysm\/(\d+)\/progress$/, async (m, p, b) => ok(await ysmProgress(N(m[1]), b.text))],
  ["POST", /^\/ysm\/(\d+)\/done$/, async (m, p, b) => ok(await ysmDone(N(m[1]), b))],
  // Render tab (lib/yt/render.js)
  ["GET", /^\/workspaces\/(\d+)\/render$/, async m => {
    const [board, st] = await Promise.all([rnd.renderBoard(await wsOr404(N(m[1]))), feedStatus(N(m[1]))]);
    return { ...board, pc_online: st.pc_online };
  }],
  ["POST", /^\/workspaces\/(\d+)\/render\/(rec[A-Za-z0-9]{14}|[0-9a-f-]{36})$/, async (m, p, b) => ok(await rnd.queueRender(await wsOr404(N(m[1])), m[2], b))],
  ["POST", /^\/workspaces\/(\d+)\/render-jobs\/(\d+)\/cancel$/, async m => ok(await rnd.cancelRender(await wsOr404(N(m[1])), N(m[2])))],
  ["POST", /^\/workspaces\/(\d+)\/outfits\/make$/, async (m, p, b) => ok(await rnd.makeOutfit(await wsOr404(N(m[1])), b))],
  ["POST", /^\/workspaces\/(\d+)\/outfits\/upload$/, async (m, p, b) => ok(await rnd.uploadOutfit(await wsOr404(N(m[1])), b))],
  ["POST", /^\/workspaces\/(\d+)\/outfits\/jobs\/(\d+)\/keep$/, async (m, p, b) => ok(await rnd.keepOutfit(await wsOr404(N(m[1])), N(m[2]), b))],
  ["POST", /^\/workspaces\/(\d+)\/outfits\/jobs\/(\d+)\/discard$/, async m => ok(await rnd.discardOutfit(await wsOr404(N(m[1])), N(m[2])))],
  ["POST", /^\/workspaces\/(\d+)\/outfits\/(rec[A-Za-z0-9]{14}|[0-9a-f-]{36})\/default$/, async m => ok(await rnd.setDefaultOutfit(await wsOr404(N(m[1])), m[2]))],
  ["PATCH", /^\/workspaces\/(\d+)\/outfits\/(rec[A-Za-z0-9]{14}|[0-9a-f-]{36})$/, async (m, p, b) => ok(await rnd.updateOutfit(await wsOr404(N(m[1])), m[2], b))],
  ["GET", /^\/render\/next$/, (m, p) => rnd.nextRender(p.get("resume_only") === "1")],
  ["POST", /^\/render\/(\d+)\/progress$/, async (m, p, b) => ok(await rnd.renderProgress(N(m[1]), b))],
  ["POST", /^\/render\/(\d+)\/done$/, async (m, p, b) => ok(await rnd.renderDone(N(m[1]), b))],
  ["GET", /^\/outfits\/next$/, () => rnd.nextOutfit()],
  ["POST", /^\/outfits\/jobs\/(\d+)\/done$/, async (m, p, b) => ok(await rnd.outfitDone(N(m[1]), b))],
  // My videos: YouTube Analytics after the Google sign-in (lib/yt/analytics.js)
  ["POST", /^\/workspaces\/(\d+)\/analytics\/refresh$/, async m => {
    const w = await wsOr404(N(m[1])); if (!w.my_channel_id) throw new HttpError(400, "Link your channel first");
    return channelAnalytics(w.my_channel_id, { fresh: true });
  }],
  ["POST", /^\/workspaces\/(\d+)\/analytics\/disconnect$/, async m => {
    const w = await wsOr404(N(m[1])); if (!w.my_channel_id) throw new HttpError(400, "No channel linked");
    return ytDisconnect(w.my_channel_id);
  }],
  // Multi-view: versions and angle pictures per outfit (lib/yt/views.js)
  ["GET", /^\/workspaces\/(\d+)\/views$/, async (m, p) => {
    const [board, st] = await Promise.all([vws.viewsBoard(await wsOr404(N(m[1])), p.get("outfit_id")), feedStatus(N(m[1]))]);
    return { ...board, pc_online: st.pc_online };
  }],
  ["POST", /^\/workspaces\/(\d+)\/views\/make$/, async (m, p, b) => ok(await vws.makeViews(await wsOr404(N(m[1])), b))],
  ["POST", /^\/workspaces\/(\d+)\/views\/accept$/, async (m, p, b) => ok(await vws.acceptViews(await wsOr404(N(m[1])), b))],
  ["POST", /^\/workspaces\/(\d+)\/views\/(\d+)\/discard$/, async m => ok(await vws.discardView(await wsOr404(N(m[1])), N(m[2])))],
  ["GET", /^\/views\/next$/, () => vws.nextView()],
  ["POST", /^\/views\/jobs\/(\d+)\/done$/, async (m, p, b) => ok(await vws.viewDone(N(m[1]), b))],
  // Create thumbnail: new concepts for a video (lib/yt/concepts.js)
  ["GET", /^\/workspaces\/(\d+)\/concepts$/, async (m, p) => {
    const ws = await wsOr404(N(m[1])), rec = p.get("record_id"), list = ok(await cpt.conceptList(ws, rec));
    const [finals, st] = await Promise.all([rec ? thm.finalsFor(ws, rec) : [], feedStatus(ws.id)]);
    return { ...list, finals, pc_online: st.pc_online };
  }],
  ["GET", /^\/workspaces\/(\d+)\/concepts\/videos$/, async m => cpt.conceptVideos(await wsOr404(N(m[1])))],
  ["POST", /^\/workspaces\/(\d+)\/concepts$/, async (m, p, b) => ok(await cpt.queueConcepts(await wsOr404(N(m[1])), b))],
  ["POST", /^\/workspaces\/(\d+)\/concepts\/(\d+)\/discard$/, async (m, p, b) => ok(await cpt.discardConcept(await wsOr404(N(m[1])), N(m[2]), Number.isInteger(b.i) ? b.i : null))],
  ["GET", /^\/concepts\/next$/, () => cpt.nextConcepts()],
  ["POST", /^\/concepts\/(\d+)\/progress$/, async (m, p, b) => ok(await cpt.conceptProgress(N(m[1]), b))],
  ["POST", /^\/concepts\/(\d+)\/done$/, async (m, p, b) => ok(await cpt.conceptsDone(N(m[1]), b))],
  // The thumbnails on a video's card (lib/yt/card.js): pick the YouTube one; copy outside pictures to our storage
  ["POST", /^\/workspaces\/(\d+)\/card-thumbs$/, async (m, p, b) => ok(await crd.pickForCard(await wsOr404(N(m[1])), b))],
  ["POST", /^\/card-thumbs\/keep$/, (m, p, b) => crd.keepAll({ mode: ["hold", "release"].includes(b.mode) ? b.mode : null })],
  // Thumbnails tab (lib/yt/thumbs.js)
  ["GET", /^\/workspaces\/(\d+)\/thumbs$/, async m => {
    const [board, st] = await Promise.all([thm.thumbsBoard(await wsOr404(N(m[1]))), feedStatus(N(m[1]))]);
    return { ...board, pc_online: st.pc_online };
  }],
  ["POST", /^\/workspaces\/(\d+)\/thumbs$/, async (m, p, b) => ok(await thm.queueFinal(await wsOr404(N(m[1])), b))],
  ["POST", /^\/workspaces\/(\d+)\/thumbs\/(\d+)\/discard$/, async m => ok(await thm.discardFinal(await wsOr404(N(m[1])), N(m[2])))],
  ["GET", /^\/thumbs\/next$/, () => thm.nextFinal()],
  ["POST", /^\/thumbs\/jobs\/(\d+)\/done$/, async (m, p, b) => ok(await thm.finalDone(N(m[1]), b))],
  ["POST", /^\/ideas\/(\d+)\/skip$/, m => ideaStatus(N(m[1]), "skipped")],
  ["POST", /^\/ideas\/(\d+)\/unskip$/, m => ideaStatus(N(m[1]), "ready")],
  ["POST", /^\/ideas\/(\d+)\/retry$/, m => ideaRetry(N(m[1]))],
  ["GET", /^\/feed\/next$/, () => nextRequest()],
  ["POST", /^\/ideas\/(\d+)\/breakdown$/, (m, p, b) => ideaBreakdown(N(m[1]), b)],
  ["POST", /^\/feed\/requests\/(\d+)\/done$/, (m, p, b) => finishRequest(N(m[1]), b.message)],
  ["GET", /^\/production$/, (m, p) => productions(p)],
  ["GET", /^\/production\/(\d+)$/, (m, p) => productionGet(N(m[1]), p)],
  ["POST", /^\/workspaces\/(\d+)\/production$/, (m, p, b) => productionCreate(N(m[1]), b)],
  ["PATCH", /^\/production\/(\d+)$/, (m, p, b) => productionUpdate(N(m[1]), b)],
  ["POST", /^\/production\/(\d+)\/script$/, (m, p, b) => productionScript(N(m[1]), b)],
  ["POST", /^\/production\/(\d+)\/ysm$/, m => productionYsm(N(m[1]))],
  // Removing a card also unstars its video, so it isn't queued again as a saved idea.
  ["DELETE", /^\/production\/(\d+)$/, async m => {
    const pr = await one(`DELETE FROM yt_productions WHERE id=$1 RETURNING workspace_id, source_video_id`, [N(m[1])]);
    if (pr) await q(`DELETE FROM yt_saved WHERE workspace_id=$1 AND video_id=$2`, [pr.workspace_id, pr.source_video_id]);
    return { ok: true };
  }],
  ["GET", /^\/transcript-requests$/, async () => ({ items: await q(`SELECT video_id, requested_at FROM yt_transcript_requests ORDER BY requested_at`) })],
  ["POST", /^\/transcripts$/, (m, p, b) => uploadTranscript(b)],
  ["POST", /^\/import$/, (m, p, b) => importRows(b)],
];

export function GET(request) { return handle(request); }
export function POST(request) { return handle(request); }
export function PATCH(request) { return handle(request); }
export function DELETE(request) { return handle(request); }
