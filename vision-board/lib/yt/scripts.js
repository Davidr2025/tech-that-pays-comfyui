// Script compare (v2, 2027-01-01): every script written for one pipeline card, side by side, so David can pick one.
// Drafts live in Neon yt_script_drafts and stay there however often the window is closed. Sources:
//   current          the card's Script JSON as it is now
//   ysm              a YSM run started from Compare (lib/yt/ysm.js); its titles, thumbnail etc. wait with it in ysm_fields
//   content_machine  the PC helper's rewrite ("Content Machine Script")
//   claude           Claude direct: pc-helper on David's PC runs Claude Code on his subscription (no API key)
//   subscribr        lib/yt/subscribr.js, or pasted; vidiq, other are pasted in
// Draft states: queued → running → done | failed, and discarded (text removed; the row stays so it isn't picked up again).
// Nothing reaches the card until "Use this script". The others are then kept 30 days (expires_at) or discarded at once.
import { createHash } from "node:crypto";
import { q, one } from "./db.js";
import { channelFor } from "./pipeline.js";
import { storeFor } from "./store.js";
import { countClips } from "./render.js";

export const SOURCES = {
  current: "On the card now", ysm: "YSM", content_machine: "Content machine", claude: "Claude direct",
  subscribr: "Subscribr", vidiq: "vidIQ", other: "Other",
};
const PASTE = ["subscribr", "vidiq", "ysm", "other"];
const KEEP_DAYS = 30;            // how long the scripts that weren't picked stay
const CLAUDE_STALE_MIN = 25;     // a Claude run claimed this long ago with no answer is marked failed

const err = (status, message) => Object.assign(new Error(message), { status });
const hash = t => createHash("sha256").update(String(t).replace(/\s+/g, " ").trim()).digest("hex").slice(0, 32);
const words = t => String(t || "").split(/\s+/).filter(Boolean).length;
const paras = t => String(t || "").replace(/\r/g, "").split(/\n\s*\n/).map(x => x.trim()).filter(Boolean);

/** Script JSON → plain text, paragraphs between segments. */
function jsonText(sj) {
  try { return (JSON.parse(sj || "{}").segments || []).map(s => String(s.script || "").trim()).filter(Boolean).join("\n\n"); }
  catch { return ""; }
}

export async function card(ws, rec) {
  const store = await storeFor(channelFor(ws).table);
  const r = await store.get(rec);
  return { store, r, f: r.fields || {} };
}

export async function addDraft(wsId, rec, source, text, extra = {}) {
  text = String(text || "").trim();
  if (!text) return null;
  const h = hash(text);
  const dup = await one(`SELECT id, status FROM yt_script_drafts WHERE record_id=$1 AND text_hash=$2 ORDER BY (status='done') DESC LIMIT 1`, [rec, h]);
  if (dup && dup.status === "done") return dup.id;
  if (dup && source === "content_machine") return null;   // discarded before: still on the card's record, but don't bring it back
  const r = await one(`INSERT INTO yt_script_drafts(workspace_id, record_id, source, status, script, script_json, text_hash, words, cost_usd, cost_note, model, fact_check, ysm_fields)
      VALUES($1,$2,$3,'done',$4,$5,$6,$7,$8,$9,$10,$11,$12) RETURNING id`,
    [wsId, rec, source, text.slice(0, 200000), extra.script_json || null, h, words(text), extra.cost_usd ?? null, extra.cost_note || null, extra.model || null,
     extra.fact_check ? JSON.stringify(extra.fact_check) : null, extra.ysm_fields ? JSON.stringify(extra.ysm_fields) : null]);
  return r.id;
}

/** A YSM run started from Compare: its script waits as a draft, with the other fields it made. */
export async function addYsmDraft(wsId, rec, fields) {
  const { "Script JSON": sj, ...others } = fields;
  return addDraft(wsId, rec, "ysm", jsonText(sj), { script_json: sj, ysm_fields: others, cost_note: "On your Claude subscription, plus vidIQ credits" });
}

const GENERATORS = [
  { id: "ysm", name: "YSM", how: "run", cost: "Your Claude subscription and a few vidIQ credits. About 10 minutes, on your server.",
    note: "Also makes titles and a thumbnail. They wait with the script." },
  { id: "claude", name: "Claude direct", how: "run", cost: "Your Claude subscription, no extra charge. 1 to 5 minutes, on your PC." },
  { id: "subscribr", name: "Subscribr", how: "run", cost: "Subscribr credits. You see the cost and say yes before any are spent. On your PC." },
  { id: "vidiq", name: "vidIQ", how: "paste", cost: "Write it in vidIQ, then paste it here." },
  { id: "other", name: "Other", how: "paste", cost: "Any other script: paste it in." },
];

/** Drafts past their 30 days lose their text. The row stays, marked discarded. */
const clearOld = () => q(`UPDATE yt_script_drafts SET status='discarded', script=NULL, script_json=NULL, ysm_fields=NULL, fact_check=NULL, expires_at=NULL, updated_at=now()
  WHERE expires_at < now()`);

/** Everything the compare screen needs. Picks up the card's current script and the content machine rewrite first. */
export async function scriptsFor(ws, rec) {
  await clearOld();
  await failStaleClaude();
  const { f } = await card(ws, rec);
  const cur = jsonText(f["Script JSON"]);
  if (cur) await addDraft(ws.id, rec, "current", cur, { script_json: f["Script JSON"] });
  if (f["Content Machine Script"]) await addDraft(ws.id, rec, "content_machine", f["Content Machine Script"]);
  const curHash = cur ? hash(cur) : null;
  const rows = await q(`SELECT id, source, status, script, words, cost_usd, cost_note, model, error, text_hash, kept_at, created_at, expires_at, fact_check, ysm_fields
    FROM yt_script_drafts WHERE record_id=$1 AND status<>'discarded' ORDER BY created_at, id`, [rec]);
  const { subscribrStatus } = await import("./subscribr.js");
  const { ysmFor } = await import("./ysm.js");
  return {
    card: { id: rec, title: f["Video Title"] || "(untitled)", stage: f.Stage || "", notes: f["Topic Notes"] || "" },
    drafts: rows.map(d => {
      const est = countClips(JSON.stringify({ segments: paras(d.script).map(p => ({ script: p })) }));
      return { id: d.id, source: d.source, label: SOURCES[d.source] || d.source, status: d.status, script: d.script || "",
        words: d.words, minutes: est.minutes ?? null, render_cost: est.cost ?? null,
        cost_usd: d.cost_usd != null ? +d.cost_usd : null, cost_note: d.cost_note, model: d.model, error: d.error,
        on_card: !!curHash && d.text_hash === curHash, kept_at: d.kept_at, created_at: d.created_at, expires_at: d.expires_at,
        ysm_title: d.ysm_fields ? JSON.parse(d.ysm_fields)["Video Title"] || null : null,
        fact_check: d.fact_check ? JSON.parse(d.fact_check) : null };
    }),
    generators: GENERATORS,
    subscribr: await subscribrStatus(rec),
    ysm: await ysmFor(rec),
  };
}

export async function pasteScript(ws, rec, b) {
  const source = PASTE.includes(b.source) ? b.source : "other";
  const text = String(b.script || "").trim();
  if (words(text) < 50) throw err(400, "That's under 50 words. Paste the whole script.");
  await card(ws, rec);   // the card must exist
  const id = await addDraft(ws.id, rec, source, text, { cost_note: b.note ? String(b.note).slice(0, 200) : null });
  return { ok: true, id };
}

const SYSTEM = `You write long-form YouTube scripts for a solo creator who talks straight to camera.
Write only the words he says out loud: no headings, no stage directions, no [B-roll] notes, no timestamps, no markdown.
Separate beats with a blank line. Aim for about 1,500 words (about 10 minutes).

Structure, in this order:
1. Hook (first 30-50 seconds): describe the viewer's current frustration in specific detail, then the life on the other side, then what it costs to do nothing, then why now, then what the video will show.
2. Paint the desired outcome in concrete, sensory detail, and return to it once mid-video.
3. Cost of inaction: honest, not preachy.
4. Proof: use only facts given in the brief. If the brief has none, write a short line the creator can fill in, marked [ADD YOUR OWN RESULT].
5. The how: the steps or examples the title promises, each with a clear, practical takeaway.
6. A short, natural call to action at the end.

Facts rule, no exceptions: never invent statistics, percentages, dollar figures, study results, dates, quotes or client results.
If a number would help, write [ADD REAL STAT: what to look up] instead. Plain claims that need no number are fine.
Voice: conversational, direct, short sentences mixed with the odd longer one. No "hey guys", no "welcome back".`;

export function brief(ws, f) {
  const parts = [["Channel", `${ws.name}${ws.niche ? `: ${ws.niche}` : ""}`], ["Title", f["Video Title"]], ["Topic notes", f["Topic Notes"]],
    ["Angle", f["Differentiation Angle"]], ["Keywords", f.Keywords], ["Inspired by", f["Outlier Reference"]]];
  return parts.filter(([, v]) => v && String(v).trim()).map(([k, v]) => `${k}: ${String(v).trim().slice(0, 6000)}`).join("\n\n");
}

const failStaleClaude = () => q(`UPDATE yt_script_drafts SET status='failed', error='The helper on your PC stopped answering. Run it again.', updated_at=now()
  WHERE source='claude' AND status='running' AND updated_at < now() - ($1 || ' minutes')::interval`, [String(CLAUDE_STALE_MIN)]);

/** Claude direct: queue it for the helper on David's PC, which runs Claude Code on his subscription. */
export async function queueClaude(ws, rec) {
  await card(ws, rec);
  await failStaleClaude();
  const busy = await one(`SELECT id FROM yt_script_drafts WHERE record_id=$1 AND source='claude' AND status IN ('queued','running')`, [rec]);
  if (busy) return { ok: true, existing: true, id: busy.id };
  const r = await one(`INSERT INTO yt_script_drafts(workspace_id, record_id, source, status) VALUES($1,$2,'claude','queued') RETURNING id`, [ws.id, rec]);
  return { ok: true, id: r.id };
}

/** The helper's side: claim the oldest queued Claude script, with everything needed to write it. */
export async function nextClaude() {
  await failStaleClaude();
  const d = await one(`UPDATE yt_script_drafts SET status='running', updated_at=now()
      WHERE id = (SELECT id FROM yt_script_drafts WHERE source='claude' AND status='queued' ORDER BY id LIMIT 1 FOR UPDATE SKIP LOCKED) RETURNING id, workspace_id, record_id`);
  if (!d) return { job: null };
  try {
    const ws = await one(`SELECT * FROM yt_workspaces WHERE id=$1`, [d.workspace_id]);
    const { f } = await card(ws, d.record_id);
    return { job: { id: d.id, title: f["Video Title"] || "(untitled)", system: SYSTEM, prompt: `Write the script for this video.\n\n${brief(ws, f)}` } };
  } catch (e) {
    await q(`UPDATE yt_script_drafts SET status='failed', error=$1, updated_at=now() WHERE id=$2`, [String(e.message || e).slice(0, 500), d.id]);
    return { job: null };
  }
}

/** {script, model} or {error} from the helper. A repeat, or a run already cancelled, is ignored. */
export async function claudeResult(id, b) {
  const d = await one(`SELECT * FROM yt_script_drafts WHERE id=$1 AND source='claude'`, [id]);
  if (!d) throw err(404, "Claude run not found");
  const late = d.status === "failed" && /stopped answering/.test(d.error || "") && b.script;   // finished after all: keep the work
  if (d.status !== "running" && !late) return { ok: true, ignored: `run is ${d.status}` };
  const text = String(b.script || "").trim();
  const problem = b.error ? String(b.error) : words(text) < 200 ? `Claude returned only ${words(text)} words, not a whole script` : null;
  if (problem) await q(`UPDATE yt_script_drafts SET status='failed', error=$1, updated_at=now() WHERE id=$2`, [problem.slice(0, 500), id]);
  else await q(`UPDATE yt_script_drafts SET status='done', script=$1, text_hash=$2, words=$3, cost_usd=NULL, cost_note='On your Claude subscription', model=$4, error=NULL, updated_at=now() WHERE id=$5`,
    [text.slice(0, 200000), hash(text), words(text), b.model ? String(b.model).slice(0, 80) : null, id]);
  return { ok: true };
}

/** Remove one draft from Compare: a finished, failed or still waiting one. Never the script on the card. */
export async function discardDraft(ws, rec, id) {
  const d = await one(`SELECT * FROM yt_script_drafts WHERE id=$1 AND record_id=$2 AND workspace_id=$3`, [id, rec, ws.id]);
  if (!d) throw err(404, "Draft not found");
  if (d.status === "running") throw err(409, "Claude is writing this one. Discard it when it's finished.");
  const cur = jsonText((await card(ws, rec)).f["Script JSON"]);
  if (d.status === "done" && cur && d.text_hash === hash(cur)) throw err(409, "This script is on the card. Use another one first.");
  await q(`UPDATE yt_script_drafts SET status='discarded', script=NULL, script_json=NULL, ysm_fields=NULL, fact_check=NULL, expires_at=NULL, updated_at=now() WHERE id=$1`, [id]);
  return { ok: true };
}

/** Use this script: it becomes the card's Script JSON. A draft that came from the card or YSM keeps its JSON exactly.
 *  others: "keep" (30 days, the default) or "discard" (now). ysm_extras: also use the titles and thumbnail a YSM draft made;
 *  always so when the YSM script itself is picked. */
export async function keepScript(ws, rec, draftId, { others = "keep", ysm_extras = false } = {}) {
  const d = await one(`SELECT * FROM yt_script_drafts WHERE id=$1 AND record_id=$2`, [draftId, rec]);
  if (!d || d.status !== "done") throw err(404, "Draft not found");
  const { store, f } = await card(ws, rec);
  const cur = jsonText(f["Script JSON"]);
  if (cur) await addDraft(ws.id, rec, "current", cur, { script_json: f["Script JSON"] });   // never lose what's there
  const sj = d.script_json || JSON.stringify({ segments: paras(d.script).map(p => ({ script: p })) });
  const est = countClips(sj);
  if (est.error) throw err(400, `This script can't be rendered: ${est.error}`);
  const ysm = d.ysm_fields ? d : ysm_extras ? await one(`SELECT ysm_fields FROM yt_script_drafts WHERE record_id=$1 AND status='done' AND ysm_fields IS NOT NULL ORDER BY id DESC LIMIT 1`, [rec]) : null;
  const fields = { ...(ysm ? JSON.parse(ysm.ysm_fields) : {}), "Script JSON": sj };
  if (store.kind === "supabase") fields["Script Source"] = SOURCES[d.source] || d.source;   // research_extra; Airtable has no such field
  if (!["Scripting", "Start Production", "Production", "Creation In Progress", "Render Failed", "Editing", "Done", "Live", "Tracking"].includes(f.Stage)) fields.Stage = "Scripting";
  await store.patch(rec, fields);
  await q(`UPDATE yt_script_drafts SET kept_at=now(), expires_at=NULL WHERE id=$1`, [draftId]);
  if (others === "discard") await q(`UPDATE yt_script_drafts SET status='discarded', script=NULL, script_json=NULL, ysm_fields=NULL, fact_check=NULL, expires_at=NULL, updated_at=now()
      WHERE record_id=$1 AND id<>$2 AND status IN ('done','failed')`, [rec, draftId]);
  else await q(`UPDATE yt_script_drafts SET expires_at=COALESCE(expires_at, now() + interval '${KEEP_DAYS} days') WHERE record_id=$1 AND id<>$2 AND status IN ('done','failed')`, [rec, draftId]);
  return { ok: true, clips: est.clips, minutes: est.minutes, render_cost: est.cost };
}

/** For the board: per card, how many scripts wait for a choice and how many are being written. */
export async function compareSummary(wsId) {
  const rows = await q(`WITH picked AS (SELECT record_id, MAX(kept_at) AS at FROM yt_script_drafts WHERE workspace_id=$1 GROUP BY record_id)
    SELECT d.record_id, COUNT(*) FILTER (WHERE d.status='done' AND d.expires_at IS NULL)::int AS ready,
      COUNT(*) FILTER (WHERE d.status='done' AND d.expires_at IS NULL AND d.source NOT IN ('current','content_machine') AND (p.at IS NULL OR d.updated_at > p.at))::int AS fresh,
      COUNT(*) FILTER (WHERE d.status IN ('queued','running'))::int AS writing
    FROM yt_script_drafts d JOIN picked p ON p.record_id=d.record_id WHERE d.workspace_id=$1 GROUP BY d.record_id`, [wsId]);
  const jobs = await q(`SELECT record_id, state FROM yt_subscribr_jobs WHERE workspace_id=$1 AND state IN ('quote','quoting','quoted','approved','writing')`, [wsId]);
  const out = new Map(rows.map(x => [x.record_id, { ready: x.fresh ? x.ready : 0, writing: x.writing, ask: false }]));
  for (const j of jobs) {
    const c = out.get(j.record_id) || { ready: 0, writing: 0, ask: false };
    if (j.state === "quoted") c.ask = true; else c.writing++;
    out.set(j.record_id, c);
  }
  return out;
}
