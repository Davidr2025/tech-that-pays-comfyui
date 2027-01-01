// Impressions and click-through rate for the My videos tab (v1, 2027-01-01).
// The YouTube Analytics API refuses these metrics ("The query is not supported"), so they come from the
// YouTube Reporting API's daily "Reach basic" report (channel_reach_basic_a1): one CSV per day with
// date, channel_id, video_id, video_thumbnail_impressions, video_thumbnail_impressions_ctr.
//   * The first time, this creates a reporting job for the channel. YouTube then makes one report a day.
//   * Each My videos refresh downloads the reports it hasn't seen yet into Neon yt_reach_days.
// Same Google sign-in as the Analytics numbers (yt-analytics.readonly). Needs the "YouTube Reporting API"
// switched on in the Google Cloud project that owns GOOGLE_CLIENT_ID. Numbers are YouTube's own, never estimated.
import { q, one } from "./db.js";

const API = "https://youtubereporting.googleapis.com/v1";
export const REACH_TYPE = "channel_reach_basic_a1";
const MAX_DOWNLOADS = 40;           // per refresh; the rest follow on the next one

export class ReachOff extends Error {}   // the Reporting API isn't switched on in Google Cloud

async function call(token, url, opts = {}) {
  const r = await (globalThis.__reachFetch || fetch)(url, { ...opts, headers: { authorization: `Bearer ${token}`, ...(opts.headers || {}) } });
  if (r.ok) return r;
  const j = await r.json().catch(() => ({}));
  const msg = j.error?.message || `YouTube Reporting error ${r.status}`;
  const reasons = JSON.stringify(j.error?.details || j.error?.errors || []);
  if (r.status === 403 && /SERVICE_DISABLED|accessNotConfigured|has not been used|is disabled/i.test(msg + reasons)) throw new ReachOff(msg);
  throw Object.assign(new Error(msg), { status: r.status });
}
const getJson = async (token, path) => (await call(token, `${API}${path}`)).json();

/** The channel's reach job: the one we stored, else one YouTube already has, else a new one. */
async function ensureJob(channelId, token) {
  const have = await one(`SELECT job_id, created_at FROM yt_reach_jobs WHERE channel_id=$1`, [channelId]);
  if (have) return { ...have, created: false };
  let job = null, page = "";
  do {
    const j = await getJson(token, `/jobs?pageSize=100${page ? `&pageToken=${encodeURIComponent(page)}` : ""}`);
    job = (j.jobs || []).find(x => x.reportTypeId === REACH_TYPE) || null;
    page = job ? "" : j.nextPageToken || "";
  } while (page);
  let created = false;
  if (!job) {
    job = await (await call(token, `${API}/jobs`, { method: "POST", headers: { "content-type": "application/json" },
      body: JSON.stringify({ reportTypeId: REACH_TYPE, name: "CEO dashboard: impressions and CTR" }) })).json();
    created = true;
  }
  const row = await one(`INSERT INTO yt_reach_jobs(channel_id, job_id, created_at) VALUES($1,$2,$3)
      ON CONFLICT (channel_id) DO UPDATE SET job_id=$2 RETURNING job_id, created_at`, [channelId, job.id, job.createTime || new Date().toISOString()]);
  return { ...row, created };
}

function parseCsv(text) {
  const lines = String(text || "").replace(/\r/g, "").split("\n").filter(Boolean);
  if (!lines.length) return [];
  const split = l => l.match(/("([^"]|"")*"|[^,]*)(,|$)/g).slice(0, -1).map(c => c.replace(/,$/, "").replace(/^"|"$/g, "").replace(/""/g, '"'));
  const head = split(lines[0]).map(h => h.trim());
  return lines.slice(1).map(l => { const c = split(l); return Object.fromEntries(head.map((h, i) => [h, c[i]])); });
}
const dayOf = s => { s = String(s || ""); return /^\d{8}$/.test(s) ? `${s.slice(0, 4)}-${s.slice(4, 6)}-${s.slice(6)}` : s.slice(0, 10); };

/** One report file → rows in yt_reach_days. CTR is stored as a fraction (0.05 = 5%). */
async function loadReport(channelId, token, rep) {
  const rows = parseCsv(await (await call(token, rep.downloadUrl)).text());
  const ctrs = rows.map(r => Number(r.video_thumbnail_impressions_ctr)).filter(Number.isFinite);
  const asPercent = ctrs.some(v => v > 1);   // the docs give a ratio; a file with values above 1 must be percentages
  const keep = rows.filter(r => r.video_id && (!r.channel_id || r.channel_id === channelId));
  for (let i = 0; i < keep.length; i += 200) {
    const part = keep.slice(i, i + 200), args = [];
    const vals = part.map(r => {
      const imp = Number(r.video_thumbnail_impressions), ctr = Number(r.video_thumbnail_impressions_ctr);
      args.push(channelId, r.video_id, dayOf(r.date || rep.startTime), Number.isFinite(imp) ? imp : null,
        Number.isFinite(ctr) ? (asPercent ? ctr / 100 : ctr) : null, rep.createTime || null);
      const b = args.length - 6;
      return `($${b + 1},$${b + 2},$${b + 3}::date,$${b + 4},$${b + 5},$${b + 6}::timestamptz)`;
    });
    // a later report for the same day (YouTube re-issues corrected data) replaces the earlier one
    await q(`INSERT INTO yt_reach_days(channel_id, video_id, day, impressions, ctr, report_created) VALUES ${vals.join(",")}
        ON CONFLICT (channel_id, video_id, day) DO UPDATE SET impressions=EXCLUDED.impressions, ctr=EXCLUDED.ctr, report_created=EXCLUDED.report_created
        WHERE yt_reach_days.report_created IS NULL OR EXCLUDED.report_created >= yt_reach_days.report_created`, args);
  }
  await q(`INSERT INTO yt_reach_reports(job_id, report_id, day, created, rows) VALUES($1,$2,$3::date,$4,$5) ON CONFLICT DO NOTHING`,
    [rep.jobId, rep.id, dayOf(rep.startTime), rep.createTime || null, keep.length]);
  return keep.length;
}

/** Make sure the job exists and pull in report files not loaded yet (oldest first, up to MAX_DOWNLOADS). */
export async function syncReach(channelId, token) {
  const job = await ensureJob(channelId, token);
  const seen = new Set((await q(`SELECT report_id FROM yt_reach_reports WHERE job_id=$1`, [job.job_id])).map(r => r.report_id));
  const reports = []; let page = "";
  do {
    const j = await getJson(token, `/jobs/${encodeURIComponent(job.job_id)}/reports?pageSize=100${page ? `&pageToken=${encodeURIComponent(page)}` : ""}`);
    reports.push(...(j.reports || []));
    page = j.nextPageToken || "";
  } while (page && reports.length < 1000);
  const todo = reports.filter(r => !seen.has(r.id)).sort((a, b) => String(a.createTime).localeCompare(String(b.createTime)));
  let loaded = 0;
  for (const rep of todo.slice(0, MAX_DOWNLOADS)) { await loadReport(channelId, token, rep); loaded++; }
  return { job_id: job.job_id, job_created_at: job.created_at, job_new: job.created, reports: reports.length, loaded, waiting: todo.length - loaded };
}

/** Impressions and CTR (as %) per video and for the channel over start..end. CTR is weighted by impressions. */
export async function reachFor(channelId, start, end) {
  const rows = await q(`SELECT video_id, SUM(impressions)::float AS imp, SUM(impressions * ctr)::float AS clicks,
        SUM(impressions) FILTER (WHERE ctr IS NOT NULL)::float AS imp_c,
        COUNT(DISTINCT day)::int AS days FROM yt_reach_days
      WHERE channel_id=$1 AND day BETWEEN $2::date AND $3::date AND impressions IS NOT NULL GROUP BY video_id`, [channelId, start, end]);
  const span = await one(`SELECT COUNT(DISTINCT day)::int AS days, MAX(day)::text AS last FROM yt_reach_days
      WHERE channel_id=$1 AND day BETWEEN $2::date AND $3::date`, [channelId, start, end]);
  const pct = (clicks, imp) => (imp > 0 && clicks != null ? Math.round(clicks / imp * 10000) / 100 : null);
  const videos = Object.fromEntries(rows.map(r => [r.video_id, { impressions: r.imp, ctr_pct: pct(r.clicks, r.imp_c) }]));
  const sum = k => rows.reduce((s, r) => s + (r[k] || 0), 0), imp = sum("imp"), clicks = sum("clicks"), impC = sum("imp_c");
  return { videos, channel: rows.length ? { impressions: imp, ctr_pct: pct(clicks, impC) } : null, days: span?.days || 0, last_day: span?.last || null };
}
