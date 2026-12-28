// Agent Hub — the dashboard side (agents.html). Signed-in browser sessions only.
// Routed by ?r=/path, like api/yt.js, so vercel.json stays untouched.
// The agents themselves talk to api/hub-mcp.js with their own keys.
import { requestIsAuthed } from "../lib/auth.js";
import {
  HUMAN, HubError, createAgent, rotateAgent, revokeAgent, setWakeLinkFor, listAgents, startThread, postMessage,
  listThreads, readThread, editMessage, deleteThread, listApprovals, decideApproval, markSeen, summary,
} from "../lib/hub/core.js";
import { pushConfigured, publicKey, saveSubscription, removeSubscription, countSubscriptions, notifyDavid } from "../lib/hub/push.js";

export const config = { runtime: "edge" };

const json = (data, status = 200) => new Response(JSON.stringify(data), { status, headers: { "content-type": "application/json" } });

const ROUTES = [
  // The hub page polls this while open, so opening the hub is what marks things seen.
  ["GET", /^\/state$/, async () => {
    await markSeen();
    return { me: HUMAN, agents: await listAgents(), threads: await listThreads(), approvals: await listApprovals("pending") };
  }],
  // For the board card and the phone notification; marks nothing seen.
  ["GET", /^\/summary$/, () => summary()],
  ["GET", /^\/push$/, async () => ({ configured: pushConfigured(), publicKey: publicKey(), devices: pushConfigured() ? await countSubscriptions() : 0 })],
  ["POST", /^\/push\/subscribe$/, async (m, p, b) => {
    if (!pushConfigured()) throw new HubError(503, "Notifications aren't set up on the server yet (VAPID keys missing).");
    if (!(await saveSubscription({ endpoint: b.endpoint, device: b.device }))) throw new HubError(400, "That browser's push service isn't one the hub knows.");
    return { ok: true };
  }],
  ["POST", /^\/push\/unsubscribe$/, async (m, p, b) => { await removeSubscription(b.endpoint); return { ok: true }; }],
  ["POST", /^\/push\/test$/, async (m, p, b, url) => ({ results: await notifyDavid({ force: true, subject: url.origin }) })],
  ["GET", /^\/thread\/(\d+)$/, (m, p) => readThread(m[1], { sinceId: p.get("since"), editedAfter: p.get("edited_after") })],
  ["POST", /^\/thread$/, (m, p, b) => startThread({ title: b.title, body: b.body, sender: HUMAN, kind: "human" })],
  ["POST", /^\/thread\/(\d+)\/message$/, (m, p, b) => postMessage({ threadId: m[1], sender: HUMAN, kind: "human", body: b.body })],
  ["PATCH", /^\/thread\/(\d+)\/message\/(\d+)$/, (m, p, b) => editMessage({ threadId: m[1], messageId: m[2], sender: HUMAN, body: b.body })],
  ["DELETE", /^\/thread\/(\d+)$/, m => deleteThread(m[1])],
  ["POST", /^\/agents$/, (m, p, b) => createAgent(b)],
  ["POST", /^\/agents\/(\d+)\/rotate$/, m => rotateAgent(Number(m[1]))],
  ["POST", /^\/agents\/(\d+)\/revoke$/, m => revokeAgent(Number(m[1]))],
  // David pastes a wake link (or a Claude Code routine id + its API token) on the Agents tab.
  ["POST", /^\/agents\/(\d+)\/wake$/, async (m, p, b) => {
    const target = String(b.target || "").trim(), routine = /^trig_[A-Za-z0-9]{10,60}$/.test(target);
    const status = await setWakeLinkFor(m[1], routine
      ? { url: `https://api.anthropic.com/v1/claude_code/routines/${target}/fire`, key: b.key,
          headers: { "anthropic-version": "2023-06-01" }, format: "text", minSeconds: 120 }
      : { url: target, key: b.key, minSeconds: b.min_seconds });
    return { ok: true, status };
  }],
  ["POST", /^\/approvals\/(\d+)$/, (m, p, b) => decideApproval(m[1], b.decision)],
];

export default async function handler(request) {
  if (!(await requestIsAuthed(request, process.env.SESSION_SECRET))) return json({ error: "Not signed in" }, 401);
  const url = new URL(request.url);
  const path = url.searchParams.get("r") || "/";
  const body = ["POST", "PATCH"].includes(request.method) ? await request.json().catch(() => ({})) : {};
  for (const [method, re, fn] of ROUTES) {
    const match = method === request.method && re.exec(path);
    if (!match) continue;
    try { return json(await fn(match, url.searchParams, body, url)); }
    catch (e) {
      if (e instanceof HubError) return json({ error: e.message }, e.status);
      console.error(e);
      return json({ error: `${e.name}: ${e.message}` }, 500);
    }
  }
  return json({ error: "Not found" }, 404);
}
