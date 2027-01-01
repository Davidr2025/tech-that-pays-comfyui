// Subscribr script runs (v1, 2027-01-01). Subscribr has no API on David's plan, so a browser does it:
// content-machine/subscribr_helper.py on David's PC drives a Chrome profile that David signed in to himself.
// No password is stored or typed by anything here.
//
// One job per run, in two paid-or-not steps, so no credits are spent without David's yes:
//   quote     queued by "Write with Subscribr"; the helper opens Subscribr, reads the balance and the cost, spends nothing
//   quoted    the page shows "This uses about N credits (you have M)" with Spend / Cancel
//   approved  David said yes; the helper writes the script in Subscribr, copies it back, and Claude Code fact-checks it
//   done      the script is a Subscribr draft on Compare scripts, with the fact-check notes. "Keep this one" stays David's.
//   signin    Subscribr showed its login page: David signs in once more in the helper's browser, then presses the button again
//   failed / cancelled
// quoting and writing are the claimed versions of quote and approved.
import { q, one } from "./db.js";
import { card, addDraft, brief } from "./scripts.js";
import { recordBalance } from "./balances.js";

const err = (status, message) => Object.assign(new Error(message), { status });
const ACTIVE = ["quote", "quoting", "quoted", "approved", "writing"];
const HELPER_ONLINE_S = 120;          // the helper asks for work every 30 s
const QUOTE_STALE_MIN = 15;           // a quote claimed this long ago with no answer is handed out again (quoting spends nothing)
const WRITE_STALE_MIN = 60;           // a write this old with no answer is marked failed, never retried (it may have spent credits)

export async function helperSeen() {
  const r = await one(`SELECT seen_at FROM yt_helper_seen WHERE name='subscribr'`);
  const seen = r?.seen_at ? new Date(r.seen_at) : null;
  return { seen_at: seen, online: !!seen && Date.now() - seen < HELPER_ONLINE_S * 1000 };
}

/** The latest run for this card, for the compare screen. */
export async function subscribrStatus(rec) {
  await q(`UPDATE yt_subscribr_jobs SET state='failed', error='The helper stopped answering while writing. Check Subscribr before running again: credits may have been used.', updated_at=now()
      WHERE record_id=$1 AND state='writing' AND claimed_at < now() - ($2 || ' minutes')::interval`, [rec, String(WRITE_STALE_MIN)]);
  const job = await one(`SELECT id, state, quote_credits, balance_credits, quote_note, project_url, credits_used, draft_id, error, created_at, updated_at
      FROM yt_subscribr_jobs WHERE record_id=$1 ORDER BY id DESC LIMIT 1`, [rec]);
  const num = v => (v === null || v === undefined ? null : +v);
  return {
    helper: await helperSeen(),
    job: job && { ...job, quote_credits: num(job.quote_credits), balance_credits: num(job.balance_credits), credits_used: num(job.credits_used) },
  };
}

/** "Write with Subscribr": ask the helper for a quote. Nothing is spent yet. */
export async function startSubscribr(ws, rec) {
  const { f } = await card(ws, rec);
  const busy = await one(`SELECT id FROM yt_subscribr_jobs WHERE record_id=$1 AND state = ANY($2)`, [rec, ACTIVE]);
  if (busy) throw err(409, "A Subscribr run for this card is already under way");
  const r = await one(`INSERT INTO yt_subscribr_jobs(workspace_id, record_id, state, title, brief) VALUES($1,$2,'quote',$3,$4) RETURNING id`,
    [ws.id, rec, f["Video Title"] || "(untitled)", brief(ws, f)]);
  return { ok: true, id: r.id, helper: await helperSeen() };
}

async function jobFor(wsId, id) {
  const j = await one(`SELECT * FROM yt_subscribr_jobs WHERE id=$1 AND workspace_id=$2`, [id, wsId]);
  if (!j) throw err(404, "Subscribr run not found");
  return j;
}

/** David's yes to the quote. Only a job that has a quote can be approved. */
export async function approveSubscribr(ws, id) {
  const j = await jobFor(ws.id, id);
  if (j.state !== "quoted") throw err(409, `This run can't be approved now (it is ${j.state})`);
  await q(`UPDATE yt_subscribr_jobs SET state='approved', claimed_at=NULL, updated_at=now() WHERE id=$1 AND state='quoted'`, [id]);
  return { ok: true };
}

export async function cancelSubscribr(ws, id) {
  const j = await jobFor(ws.id, id);
  if (j.state === "writing") throw err(409, "Subscribr is already writing this one; it can't be stopped from here");
  if (!ACTIVE.includes(j.state)) return { ok: true };
  await q(`UPDATE yt_subscribr_jobs SET state='cancelled', updated_at=now() WHERE id=$1`, [id]);
  return { ok: true };
}

// ------------------------------------------------------------------ the helper's side (Bearer CONTENT_MACHINE_TOKEN)
/** The helper says it is there. It asks for Subscribr and Claude work separately, so one long job doesn't hide it. */
export const markSeen = () => q(`INSERT INTO yt_helper_seen(name, seen_at) VALUES('subscribr', now()) ON CONFLICT(name) DO UPDATE SET seen_at=now()`);
/** Next thing to do: a quote (also one whose earlier claim went quiet) or an approved write. Also the helper's heartbeat. */
export async function nextSubscribr() {
  await markSeen();
  const j = await one(`UPDATE yt_subscribr_jobs SET state = CASE WHEN state IN ('quote','quoting') THEN 'quoting' ELSE 'writing' END,
        claimed_at=now(), updated_at=now()
      WHERE id = (SELECT id FROM yt_subscribr_jobs
        WHERE state IN ('quote','approved') OR (state='quoting' AND claimed_at < now() - ($1 || ' minutes')::interval)
        ORDER BY id LIMIT 1 FOR UPDATE SKIP LOCKED)
      RETURNING id, state, record_id, title, brief, quote_credits, balance_credits, project_url`, [String(QUOTE_STALE_MIN)]);
  if (!j) return { job: null };
  return { job: { id: j.id, step: j.state === "quoting" ? "quote" : "write", title: j.title, brief: j.brief,
    approved_credits: j.quote_credits === null ? null : +j.quote_credits, project_url: j.project_url } };
}

const numOrNull = v => (v === null || v === undefined || v === "" || !isFinite(+v) ? null : +v);

/** What the helper found. step=quote: {signed_in, balance, cost, note, project_url}; step=write: {signed_in, script, credits_used, balance, fact_check, project_url}. */
export async function subscribrResult(id, b) {
  const j = await one(`SELECT * FROM yt_subscribr_jobs WHERE id=$1`, [id]);
  if (!j) throw err(404, "Subscribr run not found");
  if (!["quoting", "writing"].includes(j.state)) return { ok: true, ignored: `run is ${j.state}` };
  const balance = numOrNull(b.balance);
  if (balance !== null) await recordBalance("subscribr", { amount: balance, note: "read by the Subscribr helper" }, "agent").catch(() => {});
  if (b.signed_in === false) {
    await q(`UPDATE yt_subscribr_jobs SET state='signin', error=$1, updated_at=now() WHERE id=$2`,
      [b.error ? String(b.error).slice(0, 500) : "Subscribr showed its login page", id]);
    return { ok: true };
  }
  if (b.error) {
    await q(`UPDATE yt_subscribr_jobs SET state='failed', error=$1, credits_used=$2, project_url=COALESCE($3, project_url), updated_at=now() WHERE id=$4`,
      [String(b.error).slice(0, 500), numOrNull(b.credits_used), b.project_url || null, id]);
    return { ok: true };
  }
  if (j.state === "quoting") {
    const cost = numOrNull(b.cost);
    if (cost === null) {
      await q(`UPDATE yt_subscribr_jobs SET state='failed', error='The helper could not read the cost from Subscribr', updated_at=now() WHERE id=$1`, [id]);
      return { ok: true };
    }
    await q(`UPDATE yt_subscribr_jobs SET state='quoted', quote_credits=$1, balance_credits=$2, quote_note=$3, project_url=COALESCE($4, project_url), updated_at=now() WHERE id=$5`,
      [cost, balance, b.note ? String(b.note).slice(0, 300) : null, b.project_url || null, id]);
    return { ok: true };
  }
  // writing → done
  const text = String(b.script || "").trim();
  if (text.split(/\s+/).filter(Boolean).length < 50) {
    await q(`UPDATE yt_subscribr_jobs SET state='failed', error='Subscribr returned no usable script (under 50 words)', credits_used=$1, updated_at=now() WHERE id=$2`,
      [numOrNull(b.credits_used), id]);
    return { ok: true };
  }
  const used = numOrNull(b.credits_used) ?? (j.quote_credits === null ? null : +j.quote_credits);
  const fc = b.fact_check && typeof b.fact_check === "object" ? b.fact_check : null;
  const draftId = await addDraft(j.workspace_id, j.record_id, "subscribr", text, {
    cost_note: [used !== null ? `${used} Subscribr credits` : null, fc ? "fact-checked by Claude" : "not fact-checked"].filter(Boolean).join(" · "),
    fact_check: fc,
  });
  await q(`UPDATE yt_subscribr_jobs SET state='done', draft_id=$1, credits_used=$2, project_url=COALESCE($3, project_url), error=NULL, updated_at=now() WHERE id=$4`,
    [draftId, used, b.project_url || null, id]);
  return { ok: true, draft_id: draftId };
}
