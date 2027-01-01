// Script compare (v1, 2026-12-31): every script written for one pipeline card, side by side, so David can keep one.
// Drafts live in Neon yt_script_drafts. Sources:
//   current          the card's Script JSON as it is now (YSM writes it; Get scripting runs YSM)
//   content_machine  the PC helper's rewrite ("Content Machine Script")
//   claude           Claude direct: one Claude API call from this dashboard (needs ANTHROPIC_API_KEY)
//   subscribr, vidiq, other  pasted in (Subscribr's web app, vidIQ, anything else)
// "Keep this one" writes the draft to the card's Script JSON, which the render reads. Nothing is deleted:
// the script it replaces is already a draft, so it can be kept again.
import { createHash } from "node:crypto";
import Anthropic from "@anthropic-ai/sdk";
import { q, one } from "./db.js";
import { channelFor } from "./pipeline.js";
import { storeFor } from "./store.js";
import { countClips } from "./render.js";

export const SOURCES = {
  current: "On the card now", ysm: "YSM", content_machine: "Content machine", claude: "Claude direct",
  subscribr: "Subscribr", vidiq: "vidIQ", other: "Other",
};
const PASTE = ["subscribr", "vidiq", "ysm", "other"];
const MODEL = "claude-opus-5-6", IN_PER_M = 4, OUT_PER_M = 20;   // $ per million tokens (Claude Opus 5.6)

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
  const dup = await one(`SELECT id FROM yt_script_drafts WHERE record_id=$1 AND text_hash=$2`, [rec, h]);
  if (dup) return dup.id;
  const r = await one(`INSERT INTO yt_script_drafts(workspace_id, record_id, source, status, script, script_json, text_hash, words, cost_usd, cost_note, model, fact_check)
      VALUES($1,$2,$3,'done',$4,$5,$6,$7,$8,$9,$10,$11) RETURNING id`,
    [wsId, rec, source, text.slice(0, 200000), extra.script_json || null, h, words(text), extra.cost_usd ?? null, extra.cost_note || null, extra.model || null,
     extra.fact_check ? JSON.stringify(extra.fact_check) : null]);
  return r.id;
}

function generators(f) {
  const claudeOn = !!process.env.ANTHROPIC_API_KEY;
  return [
    { id: "ysm", name: "YSM", how: "run", available: true,
      cost: "Runs on your PC helper on your Claude subscription, plus a few vidIQ credits for title scoring",
      note: "Same as Get scripting. When it finishes, its script shows here as \"On the card now\"." },
    { id: "claude", name: "Claude direct", how: "run", available: claudeOn,
      why: claudeOn ? null : "Needs ANTHROPIC_API_KEY in Vercel (a Claude Console API key, billed per use)",
      cost: `About $0.10 to $0.30 per script on ${MODEL} ($${IN_PER_M} in / $${OUT_PER_M} out per million tokens). The real cost is shown on the draft.` },
    { id: "subscribr", name: "Subscribr", how: "subscribr", available: true,
      cost: "Uses your Subscribr credits. You see the exact cost and say yes before any are spent.",
      note: "Runs in a browser on your PC (subscribr_helper.py), signed in to Subscribr by you. Then Claude fact-checks it. You can also paste one." },
    { id: "vidiq", name: "vidIQ", how: "paste", available: true, cost: "Uses vidIQ credits in its own app",
      note: "vidIQ has no script API the dashboard can call. Paste a script written in vidIQ." },
    { id: "other", name: "Other", how: "paste", available: true, cost: "", note: "Any other script: paste it in." },
  ];
}

/** Everything the compare screen needs. Picks up the card's current script and the content machine rewrite first. */
export async function scriptsFor(ws, rec) {
  const { f } = await card(ws, rec);
  const cur = jsonText(f["Script JSON"]);
  if (cur) await addDraft(ws.id, rec, "current", cur, { script_json: f["Script JSON"] });
  if (f["Content Machine Script"]) await addDraft(ws.id, rec, "content_machine", f["Content Machine Script"]);
  const curHash = cur ? hash(cur) : null;
  const rows = await q(`SELECT id, source, status, script, words, cost_usd, cost_note, model, error, text_hash, kept_at, created_at, fact_check
    FROM yt_script_drafts WHERE record_id=$1 ORDER BY created_at`, [rec]);
  const { subscribrStatus } = await import("./subscribr.js");
  return {
    card: { id: rec, title: f["Video Title"] || "(untitled)", stage: f.Stage || "", notes: f["Topic Notes"] || "" },
    drafts: rows.map(d => {
      const est = countClips(JSON.stringify({ segments: paras(d.script).map(p => ({ script: p })) }));
      return { id: d.id, source: d.source, label: SOURCES[d.source] || d.source, status: d.status, script: d.script || "",
        words: d.words, minutes: est.minutes ?? null, render_cost: est.cost ?? null,
        cost_usd: d.cost_usd != null ? +d.cost_usd : null, cost_note: d.cost_note, model: d.model, error: d.error,
        on_card: !!curHash && d.text_hash === curHash, kept_at: d.kept_at, created_at: d.created_at,
        fact_check: d.fact_check ? JSON.parse(d.fact_check) : null };
    }),
    generators: generators(f),
    subscribr: await subscribrStatus(rec),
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

/** Claude direct: one streamed Messages call. The draft row exists from the start, so a failure is shown, not lost. */
export async function claudeScript(ws, rec) {
  if (!process.env.ANTHROPIC_API_KEY) throw err(400, "Claude direct needs ANTHROPIC_API_KEY in Vercel");
  const { f } = await card(ws, rec);
  const busy = await one(`SELECT id FROM yt_script_drafts WHERE record_id=$1 AND source='claude' AND status='running' AND created_at > now() - interval '6 minutes'`, [rec]);
  if (busy) throw err(409, "Claude is already writing a script for this card");
  const row = await one(`INSERT INTO yt_script_drafts(workspace_id, record_id, source, status, model) VALUES($1,$2,'claude','running',$3) RETURNING id`, [ws.id, rec, MODEL]);
  try {
    const client = new Anthropic();
    const stream = client.beta.messages.stream({
      model: MODEL, max_tokens: 16000,
      betas: ["server-side-fallback-2026-07-01"], fallbacks: "default",
      thinking: { type: "adaptive" }, output_config: { effort: "medium" },
      system: SYSTEM,
      messages: [{ role: "user", content: `Write the script for this video.\n\n${brief(ws, f)}` }],
    });
    const msg = await stream.finalMessage();
    if (msg.stop_reason === "refusal") throw new Error("Claude declined to write this one");
    const text = msg.content.filter(b => b.type === "text").map(b => b.text).join("\n").trim();
    if (!text) throw new Error(`Claude returned no script (stopped: ${msg.stop_reason})`);
    const u = msg.usage || {};
    const cost = ((u.input_tokens || 0) + (u.cache_creation_input_tokens || 0) * 1.25 + (u.cache_read_input_tokens || 0) * 0.1) * IN_PER_M / 1e6
      + (u.output_tokens || 0) * OUT_PER_M / 1e6;
    const h = hash(text);
    await q(`UPDATE yt_script_drafts SET status='done', script=$1, text_hash=$2, words=$3, cost_usd=$4, cost_note=$5, model=$6, updated_at=now() WHERE id=$7`,
      [text, h, words(text), Math.round(cost * 10000) / 10000, `${u.input_tokens || 0} in / ${u.output_tokens || 0} out tokens${msg.stop_reason === "max_tokens" ? " · hit the length limit" : ""}`, msg.model || MODEL, row.id]);
    return { ok: true, id: row.id };
  } catch (e) {
    await q(`UPDATE yt_script_drafts SET status='failed', error=$1, updated_at=now() WHERE id=$2`, [String(e.message || e).slice(0, 500), row.id]);
    throw err(502, `Claude direct failed: ${e.message || e}`);
  }
}

/** Keep one: it becomes the card's Script JSON. A draft that came from the card keeps its original JSON exactly. */
export async function keepScript(ws, rec, draftId) {
  const d = await one(`SELECT * FROM yt_script_drafts WHERE id=$1 AND record_id=$2`, [draftId, rec]);
  if (!d || d.status !== "done") throw err(404, "Draft not found");
  const { store, f } = await card(ws, rec);
  const cur = jsonText(f["Script JSON"]);
  if (cur) await addDraft(ws.id, rec, "current", cur, { script_json: f["Script JSON"] });   // never lose what's there
  const sj = d.script_json || JSON.stringify({ segments: paras(d.script).map(p => ({ script: p })) });
  const est = countClips(sj);
  if (est.error) throw err(400, `This script can't be rendered: ${est.error}`);
  const fields = { "Script JSON": sj };
  if (store.kind === "supabase") fields["Script Source"] = SOURCES[d.source] || d.source;   // research_extra; Airtable has no such field
  if (!["Scripting", "Start Production", "Production", "Creation In Progress", "Render Failed", "Editing", "Done", "Live", "Tracking"].includes(f.Stage)) fields.Stage = "Scripting";
  await store.patch(rec, fields);
  await q(`UPDATE yt_script_drafts SET kept_at=now() WHERE id=$1`, [draftId]);
  return { ok: true, clips: est.clips, minutes: est.minutes, render_cost: est.cost };
}
