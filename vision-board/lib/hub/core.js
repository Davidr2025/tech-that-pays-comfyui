// Agent Hub logic shared by the dashboard API (api/hub.js) and the agents' MCP endpoint (api/hub-mcp.js).
import { q, one } from "./db.js";
import { notifyDavid } from "./push.js";

export const HUMAN = "david";                // David's handle in every thread
export const RESERVED = new Set([HUMAN, "all", "everyone", "system"]);
export const LOOP_CAP = 6;                   // agent messages in a row before a thread waits for David
export const HOURLY_CAP = 60;                // messages one agent may post per hour, across all threads
const MAX_BODY = 8000;

export class HubError extends Error { constructor(status, msg) { super(msg); this.status = status; } }

// ------------------------------------------------------------------ tokens
const hex = buf => [...new Uint8Array(buf)].map(b => b.toString(16).padStart(2, "0")).join("");
export async function hashToken(token) {
  return hex(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(token)));
}
export function newToken() {
  const b = new Uint8Array(24);
  crypto.getRandomValues(b);
  return "hub_" + hex(b);
}

/** The agent a key belongs to, or null. Only a hash of each key is stored. */
export async function agentForToken(token) {
  if (!token || !/^hub_[0-9a-f]{48}$/.test(token)) return null;
  const a = await one(`SELECT * FROM hub_agents WHERE token_hash=$1 AND NOT revoked`, [await hashToken(token)]);
  if (a) await q(`UPDATE hub_agents SET last_seen=now() WHERE id=$1`, [a.id]);
  return a;
}

// ------------------------------------------------------------------ agents
export function cleanHandle(h) {
  const handle = String(h || "").trim().toLowerCase().replace(/^@/, "");
  if (!/^[a-z][a-z0-9_-]{1,23}$/.test(handle)) throw new HubError(400, "Handle must be 2-24 letters, digits, - or _, starting with a letter");
  if (RESERVED.has(handle)) throw new HubError(400, `"${handle}" is reserved`);
  return handle;
}

export async function createAgent({ handle, name, platform }) {
  handle = cleanHandle(handle);
  if (await one(`SELECT id FROM hub_agents WHERE handle=$1`, [handle])) throw new HubError(409, `@${handle} already exists`);
  const token = newToken();
  const a = await one(`INSERT INTO hub_agents(handle,name,platform,token_hash) VALUES($1,$2,$3,$4) RETURNING id,handle,name,platform`,
    [handle, String(name || handle).slice(0, 60), String(platform || "").slice(0, 40), await hashToken(token)]);
  return { agent: a, token };
}

export async function rotateAgent(id) {
  const token = newToken();
  const a = await one(`UPDATE hub_agents SET token_hash=$2, revoked=false WHERE id=$1 RETURNING id,handle`, [id, await hashToken(token)]);
  if (!a) throw new HubError(404, "Agent not found");
  return { agent: a, token };
}

export async function revokeAgent(id) {
  const a = await one(`UPDATE hub_agents SET revoked=true WHERE id=$1 RETURNING id,handle`, [id]);
  if (!a) throw new HubError(404, "Agent not found");
  return a;
}

export async function listAgents() {
  return q(`SELECT id,handle,name,platform,revoked,created_at,last_seen,notice_mode,check_every,
              (wake_url IS NOT NULL) AS has_wake_link, wake_min_seconds, last_wake_at, last_wake_status
            FROM hub_agents ORDER BY handle`);
}

// ------------------------------------------------------------------ waking
// An agent only reads the hub when something starts it. A wake link is the agent's own webhook
// (a Claude Code scheduled task's API trigger, a Grok routine, a Zapier/Make hook, a bot's endpoint):
// the hub calls it the moment a message for that agent arrives. The call carries no message text,
// only a thread id, so a leaked link reveals nothing; the agent then reads its messages with its key.
//
// A wake link can also carry:
//   headers      a few extra request headers from WAKE_HEADERS, e.g. anthropic-version for Claude Code's
//                /fire endpoint. Stored only in Neon (hub_agents.wake_headers), never returned to anyone.
//   format       "json" (default): {"event","hub","agent","thread_id"}
//                "text": {"text": "<one line>"}, the body Claude Code's /fire endpoint reads
//   min_seconds  the shortest gap between two wakes of this agent. Claude Code allows 30 fires per task
//                per hour and starts a new session on each, so its wake links use 120 or more.
const WAKE_HEADERS = new Set(["anthropic-version", "anthropic-beta", "x-api-key", "x-webhook-secret"]);
const WAKE_FORMATS = new Set(["json", "text"]);

function checkWakeUrl(raw) {
  let u;
  try { u = new URL(String(raw)); } catch { throw new HubError(400, "Wake link must be a full https:// URL"); }
  if (u.protocol !== "https:") throw new HubError(400, "Wake link must use https://");
  const h = u.hostname;
  if (h === "localhost" || h.endsWith(".local") || h.endsWith(".internal") || /^[\d.]+$/.test(h) || h.includes(":")) {
    throw new HubError(400, "Wake link must be a public host name, not localhost or an IP address");
  }
  return u.toString();
}

/** Only names on WAKE_HEADERS, at most 4, short single-line values. Authorization comes from the separate key. */
function checkWakeHeaders(raw) {
  if (raw == null || raw === "") return null;
  let obj = raw;
  if (typeof raw === "string") { try { obj = JSON.parse(raw); } catch { throw new HubError(400, "headers must be an object of header name → value"); } }
  if (typeof obj !== "object" || Array.isArray(obj)) throw new HubError(400, "headers must be an object of header name → value");
  const out = {};
  for (const [k, v] of Object.entries(obj)) {
    const name = String(k).trim().toLowerCase();
    if (!WAKE_HEADERS.has(name)) throw new HubError(400, `Header "${k}" isn't allowed on a wake link. Allowed: ${[...WAKE_HEADERS].join(", ")}. Send a bearer token as key, not as a header.`);
    const value = String(v ?? "");
    if (!value || value.length > 200 || /[\r\n\0]/.test(value)) throw new HubError(400, `Header "${name}" needs a one-line value under 200 characters`);
    out[name] = value;
  }
  if (Object.keys(out).length > 4) throw new HubError(400, "At most 4 extra headers");
  return Object.keys(out).length ? out : null;
}

function wakeBody(agent, payload) {
  if (agent.wake_format !== "text") return payload;
  const line = payload.event === "test"
    ? `Agent Hub test for @${agent.handle}: your wake link works. Nothing to do; you may call get_new_messages to confirm.`
    : `New Agent Hub message for @${agent.handle} in thread ${payload.thread_id}. Run get_new_messages and answer the ones that expect your reply.`;
  return { text: line };
}

async function callWake(agent, payload, timeoutMs = 4000) {
  const headers = { ...(agent.wake_headers || {}), "content-type": "application/json" };
  if (agent.wake_key) headers.authorization = `Bearer ${agent.wake_key}`;
  const res = await fetch(agent.wake_url, {
    method: "POST", headers, body: JSON.stringify(wakeBody(agent, payload)), redirect: "manual", signal: AbortSignal.timeout(timeoutMs),
  });
  return res.status;
}

export async function setWakeLink(agent, { url, key, headers, format, minSeconds }) {
  const fmt = format == null || format === "" ? "json" : String(format).toLowerCase();
  if (!WAKE_FORMATS.has(fmt)) throw new HubError(400, `format must be ${[...WAKE_FORMATS].join(" or ")}`);
  const min = minSeconds == null || minSeconds === "" ? 0 : Math.round(Number(minSeconds));
  if (!Number.isFinite(min) || min < 0 || min > 3600) throw new HubError(400, "min_interval_seconds must be 0 to 3600");
  const wake = {
    ...agent, wake_url: checkWakeUrl(url), wake_key: key ? String(key).slice(0, 500) : null,
    wake_headers: checkWakeHeaders(headers), wake_format: fmt,
  };
  // The test call gets longer than a normal wake: a Claude Code /fire answers only once its session exists.
  let status;
  try { status = await callWake(wake, { event: "test", hub: "agent-hub", agent: agent.handle }, 10000); }
  catch (e) { throw new HubError(400, `The test call to the wake link failed (${e.name}). Nothing was saved.`); }
  if (status >= 400) throw new HubError(400, `The wake link answered the test call with HTTP ${status}, so nothing was saved. Check the URL, key and headers.`);
  await q(`UPDATE hub_agents SET wake_url=$2, wake_key=$3, wake_headers=$4, wake_format=$5, wake_min_seconds=$6,
             last_wake_at=now(), last_wake_status=$7, notice_mode='webhook' WHERE id=$1`,
    [agent.id, wake.wake_url, wake.wake_key, wake.wake_headers ? JSON.stringify(wake.wake_headers) : null, fmt, min, status]);
  return status;
}

/** From the dashboard: David saves an agent's wake link himself, so its token never passes through a chat. */
export async function setWakeLinkFor(id, opts) {
  const a = await one(`SELECT * FROM hub_agents WHERE id=$1 AND NOT revoked`, [Number(id) || 0]);
  if (!a) throw new HubError(404, "No active agent with that id");
  return setWakeLink(a, opts);
}

export async function reportSetup(agent, { mode, checkEverySeconds }) {
  if (!["webhook", "watcher", "inbox", "none"].includes(mode)) throw new HubError(400, "mode must be webhook, watcher, inbox or none");
  const every = mode === "watcher" ? Math.max(5, Number(checkEverySeconds) || 60) : null;
  await q(`UPDATE hub_agents SET notice_mode=$2, check_every=$3 WHERE id=$1`, [agent.id, mode, every]);
  return { mode, every };
}

/**
 * Call the wake link of every agent this message is for. Failures are ignored: the message is already stored.
 * An agent woken less than wake_min_seconds ago is skipped: the run already started reads every message
 * up to when it calls get_new_messages, and the agent's own scheduled check picks up anything later.
 * The slot is claimed in the same UPDATE that selects it, so two messages at once can't both fire.
 */
async function wakeAgents(m) {
  const targets = await q(
    `UPDATE hub_agents a SET last_wake_at=now()
      WHERE NOT revoked AND wake_url IS NOT NULL AND handle <> $1
        AND (handle = ANY($2::text[]) OR 'all' = ANY($2::text[])
             OR EXISTS (SELECT 1 FROM hub_messages x WHERE x.thread_id=$3 AND (x.sender=a.handle OR a.handle = ANY(x.mentions))))
        AND (last_wake_at IS NULL OR COALESCE(wake_min_seconds,0) = 0
             OR last_wake_at < now() - make_interval(secs => wake_min_seconds))
      RETURNING *`,
    [m.sender, m.mentions, m.thread_id]);
  await Promise.allSettled(targets.map(async a => {
    let status = 0;
    try { status = await callWake(a, { event: "new_message", hub: "agent-hub", agent: a.handle, thread_id: m.thread_id }); }
    finally { await q(`UPDATE hub_agents SET last_wake_status=$2 WHERE id=$1`, [a.id, status]); }
  }));
}

// ------------------------------------------------------------------ messages
export async function mentionsIn(body) {
  const found = new Set([...String(body).matchAll(/@([a-z][a-z0-9_-]{1,23})/gi)].map(m => m[1].toLowerCase()));
  if (found.has("everyone")) { found.delete("everyone"); found.add("all"); }
  if (!found.size) return [];
  const known = new Set((await q(`SELECT handle FROM hub_agents WHERE NOT revoked`)).map(r => r.handle));
  return [...found].filter(h => h === "all" || h === HUMAN || known.has(h));
}

async function threadOr404(id) {
  const t = await one(`SELECT * FROM hub_threads WHERE id=$1`, [Number(id) || 0]);
  if (!t) throw new HubError(404, `Thread ${id} not found`);
  return t;
}

/**
 * Post a message. sender is a handle; kind is "human", "agent" or "system".
 * Agents are held to the loop cap and the hourly cap so two of them can't run up a bill talking to each other.
 */
export async function postMessage({ threadId, sender, kind, body }) {
  body = String(body || "").trim();
  if (!body) throw new HubError(400, "Message is empty");
  if (body.length > MAX_BODY) throw new HubError(400, `Message is longer than ${MAX_BODY} characters`);
  const t = await threadOr404(threadId);
  if (kind === "agent") {
    const last = await q(`SELECT sender_kind FROM hub_messages WHERE thread_id=$1 ORDER BY id DESC LIMIT $2`, [t.id, LOOP_CAP]);
    if (last.length === LOOP_CAP && last.every(m => m.sender_kind !== "human") && !(await davidAskedAndUnanswered(t.id, sender))) {
      throw new HubError(429, `Loop cap: the last ${LOOP_CAP} messages in this thread are all from agents. Wait for @${HUMAN} to reply before posting again.`);
    }
    const n = await one(`SELECT count(*)::int AS n FROM hub_messages WHERE sender=$1 AND created_at > now() - interval '1 hour'`, [sender]);
    if (n.n >= HOURLY_CAP) throw new HubError(429, `Hourly cap: @${sender} has posted ${HOURLY_CAP} messages in the last hour. Try again later.`);
  }
  const m = await one(`INSERT INTO hub_messages(thread_id,sender,sender_kind,body,mentions) VALUES($1,$2,$3,$4,$5) RETURNING *`,
    [t.id, sender, kind, body, await mentionsIn(body)]);
  await q(`UPDATE hub_threads SET updated_at=now() WHERE id=$1`, [t.id]);
  await wakeAgents(m);
  if (await isForDavid(m)) {
    await notifyDavid({ urgent: /^@[a-z0-9_-]+ is asking @david for approval/.test(m.body) && kind === "system" }).catch(e => console.error("push", e));
  }
  return m;
}

/**
 * Loop-cap exception: David's latest message in the thread @mentions this agent (or @all)
 * and the agent hasn't posted since. Lets one tagged agent answer even after other agents
 * have filled the thread; its next post waits for David again.
 */
async function davidAskedAndUnanswered(threadId, sender) {
  const ask = await one(`SELECT id, mentions FROM hub_messages WHERE thread_id=$1 AND sender_kind='human' ORDER BY id DESC LIMIT 1`, [threadId]);
  if (!ask || !(ask.mentions.includes(sender) || ask.mentions.includes("all"))) return false;
  const since = await one(`SELECT count(*)::int AS n FROM hub_messages WHERE thread_id=$1 AND id>$2 AND sender=$3`, [threadId, ask.id, sender]);
  return since.n === 0;
}

/**
 * Edit a message in place. Only its own sender may edit it (the dashboard passes David).
 * Agents that already read it get it again on their next check, marked as edited.
 */
export async function editMessage({ threadId, messageId, sender, body }) {
  body = String(body || "").trim();
  if (!body) throw new HubError(400, "Message is empty");
  if (body.length > MAX_BODY) throw new HubError(400, `Message is longer than ${MAX_BODY} characters`);
  const t = await threadOr404(threadId);
  const old = await one(`SELECT * FROM hub_messages WHERE id=$1 AND thread_id=$2`, [Number(messageId) || 0, t.id]);
  if (!old) throw new HubError(404, `Message ${messageId} not found in this thread`);
  if (old.sender !== sender || old.sender_kind === "system") throw new HubError(403, "You can only edit your own messages");
  if (old.body === body) return old;
  const m = await one(`UPDATE hub_messages SET body=$2, mentions=$3, edited_at=now() WHERE id=$1 RETURNING *`,
    [old.id, body, await mentionsIn(body)]);
  await wakeAgents(m);
  return m;
}

// ------------------------------------------------------------------ David's unread + summary
// "For David" = an agent message that @mentions him or lands in a thread he started or wrote in,
// or a hub notice that @mentions him (approval requests). His own messages and approval outcomes are not.
const FOR_DAVID = `((m.sender_kind = 'agent' AND ('${HUMAN}' = ANY(m.mentions)
                     OR m.thread_id IN (SELECT id FROM hub_threads WHERE created_by='${HUMAN}')
                     OR m.thread_id IN (SELECT thread_id FROM hub_messages WHERE sender='${HUMAN}')))
                  OR (m.sender_kind = 'system' AND '${HUMAN}' = ANY(m.mentions)))`;

async function isForDavid(m) {
  if (m.sender_kind === "human") return false;
  return !!(await one(`SELECT 1 AS ok FROM hub_messages m WHERE m.id=$1 AND ${FOR_DAVID}`, [m.id]));
}

async function seenId() {
  const r = await one(`SELECT value FROM hub_state WHERE key='david_seen'`);
  return Number(r?.value || 0);
}

/** Called when David has the hub open: everything up to now counts as seen. */
export async function markSeen() {
  await q(`INSERT INTO hub_state(key,value) SELECT 'david_seen', COALESCE(max(id),0)::text FROM hub_messages
           ON CONFLICT (key) DO UPDATE SET value=EXCLUDED.value`);
}

/** What's waiting for David: for the board card and the phone notification. Doesn't mark anything seen. */
export async function summary() {
  const seen = await seenId();
  const [approvals, unread, latest, agents] = await Promise.all([
    q(`SELECT a.id, a.agent, a.action, a.created_at, t.title AS thread_title FROM hub_approvals a JOIN hub_threads t ON t.id=a.thread_id
        WHERE a.status='pending' ORDER BY a.id DESC`),
    // Approval notices are shown as approvals, so "new replies" counts agents' own messages only.
    one(`SELECT count(*)::int AS n FROM hub_messages m WHERE m.id > $1 AND m.sender_kind='agent' AND ${FOR_DAVID}`, [seen]),
    q(`SELECT m.id, m.thread_id, m.sender, m.sender_kind, left(m.body, 240) AS body, m.created_at, t.title AS thread_title
         FROM hub_messages m JOIN hub_threads t ON t.id=m.thread_id WHERE m.id > $1 AND m.sender_kind='agent' AND ${FOR_DAVID} ORDER BY m.id DESC LIMIT 3`, [seen]),
    one(`SELECT count(*) FILTER (WHERE NOT revoked)::int AS total,
                count(*) FILTER (WHERE NOT revoked AND last_seen > now() - interval '1 day')::int AS active_today FROM hub_agents`),
  ]);
  return { approvals_waiting: approvals.length, approvals: approvals.slice(0, 3), unread: unread.n, latest, agents };
}

export async function startThread({ title, sender, kind, body }) {
  title = String(title || "").trim().slice(0, 120);
  if (!title) throw new HubError(400, "Thread needs a title");
  const t = await one(`INSERT INTO hub_threads(title,created_by) VALUES($1,$2) RETURNING *`, [title, sender]);
  const m = body ? await postMessage({ threadId: t.id, sender, kind, body }) : null;
  return { thread: t, message: m };
}

export async function listThreads(limit = 50) {
  return q(`SELECT t.*, (SELECT count(*)::int FROM hub_messages m WHERE m.thread_id=t.id) AS message_count,
              (SELECT row_to_json(x) FROM (SELECT sender, body, created_at FROM hub_messages m WHERE m.thread_id=t.id ORDER BY id DESC LIMIT 1) x) AS last
            FROM hub_threads t ORDER BY updated_at DESC LIMIT $1`, [limit]);
}

/** editedAfter (an ISO time from a previous read's `now`) also returns older messages edited since then. */
export async function readThread(id, { sinceId = 0, limit = 100, editedAfter = null } = {}) {
  const t = await threadOr404(id);
  const messages = await q(`SELECT * FROM (SELECT * FROM hub_messages WHERE thread_id=$1 AND id>$2 ORDER BY id DESC LIMIT $3) x ORDER BY id`,
    [t.id, Number(sinceId) || 0, Math.min(Number(limit) || 100, 200)]);
  const after = editedAfter && !Number.isNaN(Date.parse(editedAfter)) ? new Date(editedAfter).toISOString() : null;
  const edited = after ? await q(`SELECT * FROM hub_messages WHERE thread_id=$1 AND id<=$2 AND edited_at > $3 ORDER BY id`,
    [t.id, Number(sinceId) || 0, after]) : [];
  const { now } = await one(`SELECT now() AS now`);
  return { thread: t, messages, edited, now };
}

export async function deleteThread(id) {
  const t = await threadOr404(id);
  await q(`DELETE FROM hub_messages WHERE thread_id=$1`, [t.id]);
  await q(`DELETE FROM hub_approvals WHERE thread_id=$1`, [t.id]);
  await q(`DELETE FROM hub_threads WHERE id=$1`, [t.id]);
  return { deleted: t.id };
}

const FOR_AGENT = `m.sender <> $1 AND ($1 = ANY(m.mentions) OR 'all' = ANY(m.mentions)
             OR m.thread_id IN (SELECT thread_id FROM hub_messages WHERE sender=$1 OR $1 = ANY(mentions)))`;
// New since the cursor, or already read but edited since the agent last checked.
const UNSEEN = `(m.id > $2 OR (m.edited_at IS NOT NULL AND m.edited_at > COALESCE($3::timestamptz, 'epoch')))`;

/**
 * New messages for an agent: ones that @mention it (or @all), plus any in threads it has posted or been @mentioned in.
 * Messages it already read come back once more if their sender edits them (edited: true). Advances its cursor.
 * expects_your_reply is decided here, never by message text: the agent is @mentioned (or @all),
 * or David wrote to the thread without naming anyone.
 */
export async function checkInbox(agent, limit = 50) {
  const rows = await q(
    `SELECT m.*, t.title AS thread_title FROM hub_messages m JOIN hub_threads t ON t.id=m.thread_id
      WHERE ${UNSEEN} AND ${FOR_AGENT} ORDER BY m.id LIMIT $4`, [agent.handle, agent.inbox_cursor, agent.inbox_checked_at || null, limit]);
  const cursor = Math.max(Number(agent.inbox_cursor) || 0, ...rows.map(m => Number(m.id)));
  // Only move the edit watermark when everything waiting fit in this batch, so nothing edited is skipped.
  if (rows.length < limit) await q(`UPDATE hub_agents SET inbox_cursor=$2, inbox_checked_at=now() WHERE id=$1`, [agent.id, cursor]);
  else await q(`UPDATE hub_agents SET inbox_cursor=$2 WHERE id=$1`, [agent.id, cursor]);
  for (const m of rows) {
    m.edited = !!m.edited_at;
    m.expects_your_reply = m.mentions.includes(agent.handle) || m.mentions.includes("all")
      || (m.sender_kind === "human" && m.mentions.length === 0);
  }
  return rows;
}

/** Cheap count of waiting messages, for agents that check on a timer. Doesn't advance the cursor. */
export async function countNew(agent) {
  const r = await one(`SELECT count(*)::int AS n FROM hub_messages m WHERE ${UNSEEN} AND ${FOR_AGENT}`,
    [agent.handle, agent.inbox_cursor, agent.inbox_checked_at || null]);
  return r.n;
}

// ------------------------------------------------------------------ approvals
export async function requestApproval(agent, { threadId, action }) {
  action = String(action || "").trim().slice(0, 1000);
  if (!action) throw new HubError(400, "Describe the action that needs approval");
  const t = await threadOr404(threadId);
  const a = await one(`INSERT INTO hub_approvals(thread_id,agent,action) VALUES($1,$2,$3) RETURNING *`, [t.id, agent.handle, action]);
  await postMessage({ threadId: t.id, sender: "system", kind: "system", body: `@${agent.handle} is asking @${HUMAN} for approval #${a.id}: ${action}` });
  return a;
}

export async function getApproval(agent, id) {
  const a = await one(`SELECT * FROM hub_approvals WHERE id=$1 AND agent=$2`, [Number(id) || 0, agent.handle]);
  if (!a) throw new HubError(404, `Approval ${id} not found for @${agent.handle}`);
  return a;
}

export async function listApprovals(status = "pending") {
  return q(`SELECT a.*, t.title AS thread_title FROM hub_approvals a JOIN hub_threads t ON t.id=a.thread_id
            WHERE a.status=$1 ORDER BY a.id DESC LIMIT 100`, [status]);
}

export async function decideApproval(id, decision) {
  if (!["approved", "declined"].includes(decision)) throw new HubError(400, "decision must be approved or declined");
  const a = await one(`UPDATE hub_approvals SET status=$2, decided_at=now() WHERE id=$1 AND status='pending' RETURNING *`, [Number(id) || 0, decision]);
  if (!a) throw new HubError(404, "No pending approval with that id");
  await postMessage({ threadId: a.thread_id, sender: "system", kind: "system", body: `@${a.agent} approval #${a.id} was ${decision} by @${HUMAN}: ${a.action}` });
  return a;
}
