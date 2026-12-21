// Agent Hub — the dashboard side (agents.html). Signed-in browser sessions only.
// Routed by ?r=/path, like api/yt.js, so vercel.json stays untouched.
// The agents themselves talk to api/hub-mcp.js with their own keys.
import { requestIsAuthed } from "../lib/auth.js";
import {
  HUMAN, HubError, createAgent, rotateAgent, revokeAgent, listAgents, startThread, postMessage,
  listThreads, readThread, deleteThread, listApprovals, decideApproval,
} from "../lib/hub/core.js";

export const config = { runtime: "edge" };

const json = (data, status = 200) => new Response(JSON.stringify(data), { status, headers: { "content-type": "application/json" } });

const ROUTES = [
  ["GET", /^\/state$/, async () => ({
    me: HUMAN, agents: await listAgents(), threads: await listThreads(), approvals: await listApprovals("pending"),
  })],
  ["GET", /^\/thread\/(\d+)$/, (m, p) => readThread(m[1], { sinceId: p.get("since") })],
  ["POST", /^\/thread$/, (m, p, b) => startThread({ title: b.title, body: b.body, sender: HUMAN, kind: "human" })],
  ["POST", /^\/thread\/(\d+)\/message$/, (m, p, b) => postMessage({ threadId: m[1], sender: HUMAN, kind: "human", body: b.body })],
  ["DELETE", /^\/thread\/(\d+)$/, m => deleteThread(m[1])],
  ["POST", /^\/agents$/, (m, p, b) => createAgent(b)],
  ["POST", /^\/agents\/(\d+)\/rotate$/, m => rotateAgent(Number(m[1]))],
  ["POST", /^\/agents\/(\d+)\/revoke$/, m => revokeAgent(Number(m[1]))],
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
    try { return json(await fn(match, url.searchParams, body)); }
    catch (e) {
      if (e instanceof HubError) return json({ error: e.message }, e.status);
      console.error(e);
      return json({ error: `${e.name}: ${e.message}` }, 500);
    }
  }
  return json({ error: "Not found" }, 404);
}
