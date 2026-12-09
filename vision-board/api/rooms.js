// Read-only status feed for the Coworker Rooms page (rooms.html).
//
// The Rerun key stays here on the server. The browser only ever gets names,
// statuses, step counts and tool names: never conversations, tool inputs,
// results, outputs or error text.
//
// Env: RERUN_API_KEY — a Rerun "Custom" key with Coworkers: Read and
// Conversations: Read, everything else None.
import { requestIsAuthed } from "../lib/auth.js";

export const config = { runtime: "edge" };

const RERUN_URL = "https://app.rerun.build/api/mcp/account";
const MAX_RUN_DETAILS = 6; // running runs we look inside, per request

export default async function handler(request) {
  if (!(await requestIsAuthed(request, process.env.SESSION_SECRET))) {
    return json({ error: "Not signed in" }, 401);
  }
  if (request.method !== "GET") return json({ error: "Method not allowed" }, 405);

  const key = process.env.RERUN_API_KEY;
  if (!key) return json({ error: "no_key" }, 503);

  try {
    const [team, spaces] = await Promise.all([
      callTool(key, "get_team_status"),
      callTool(key, "list_spaces")
    ]);

    // IDs are always taken from this live response, never stored or hardcoded.
    const boxes = (spaces.spaces || []).map((s) => ({ id: s.id, name: s.name }));
    const agents = (team.agents || []).map((a) => ({
      id: a.id,
      name: a.name,
      box: a.spaceId || null,
      status: a.status,
      waiting: (a.waitingOn || []).map((w) => w.reason),
      running: (a.running || []).map((r) => ({
        runId: r.runId,
        startedAt: r.startedAt,
        steps: r.steps || 0,
        tool: null,
        toolCalls: 0
      })),
      last: a.lastRun ? { status: a.lastRun.status, finishedAt: a.lastRun.finishedAt } : null
    }));

    const live = agents.flatMap((a) => a.running.map((run) => ({ agentId: a.id, run })));
    await Promise.all(
      live.slice(0, MAX_RUN_DETAILS).map(async ({ agentId, run }) => {
        try {
          const detail = await callTool(key, "get_run", { agentId, runId: run.runId, includeToolCalls: true });
          const calls = detail.toolCalls || [];
          run.toolCalls = calls.length;
          run.tool = calls.length ? calls[calls.length - 1].tool : null;
        } catch {
          // A run too large to return, or one that just ended: keep the basic status.
        }
      })
    );

    return json({ checkedAt: team.checkedAt || new Date().toISOString(), boxes, agents }, 200);
  } catch (err) {
    return json({ error: err.publicMessage || "Couldn't reach Rerun" }, 502);
  }
}

async function callTool(key, name, args = {}) {
  const res = await fetch(RERUN_URL, {
    method: "POST",
    headers: { authorization: `Bearer ${key}`, "content-type": "application/json" },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: args } })
  });
  if (res.status === 401) throw publicError("Rerun rejected the key. It may be revoked or mistyped.");
  if (!res.ok) throw publicError(`Rerun answered with ${res.status}`);

  const body = await res.json();
  if (body.error) {
    if (body.error.code === -32002) throw publicError(`The Rerun key isn't allowed to use ${name}`);
    throw publicError("Rerun refused the request");
  }
  const result = body.result || {};
  if (result.isError) throw publicError(`Rerun couldn't run ${name}`);
  return result.structuredContent || JSON.parse(result.content?.[0]?.text || "{}");
}

function publicError(message) {
  const err = new Error(message);
  err.publicMessage = message;
  return err;
}

function json(body, status) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json", "cache-control": "no-store" }
  });
}
