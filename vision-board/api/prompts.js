// Prompt Library (prompts.html): David's saved prompts, in the Supabase table prompt_library.
//   GET  /api/prompts                         every prompt, newest change first
//   POST /api/prompts {title, section, description, prompt, model, notes}        add one
//   POST /api/prompts {id, ...same fields}                                       save changes to one
// section is one of SECTIONS (the table's check constraint holds the same list).
// Nothing here deletes. The table has row security on and no policies, so only this server's secret key reaches it.
import { requestIsAuthed } from "../lib/auth.js";
import { sb, sbAll, supabaseReady } from "../lib/supabase.js";

export const config = { runtime: "edge" };
const TABLE = "prompt_library";
const SECTIONS = ["Writing", "Business", "Productivity", "Coding", "Marketing"];

export default async function handler(request) {
  if (!(await requestIsAuthed(request, process.env.SESSION_SECRET))) return json({ error: "Not signed in" }, 401);
  if (!["GET", "POST"].includes(request.method)) return json({ error: "Method not allowed" }, 405);
  if (!supabaseReady()) return json({ error: "Supabase isn't connected yet. Add SUPABASE_URL and SUPABASE_SECRET_KEY in Vercel, then redeploy." }, 503);

  try {
    if (request.method === "GET") {
      return json({ prompts: await sbAll(TABLE, { select: "*", order: "updated_at.desc,id.desc" }) });
    }
    const p = await request.json().catch(() => null);
    const row = clean(p);
    if (typeof row === "string") return json({ error: row }, 400);
    if (p.id === undefined) {
      const [saved] = await sb("POST", `/rest/v1/${TABLE}`, { body: row });
      return json(saved);
    }
    if (!/^\d{1,18}$/.test(String(p.id))) return json({ error: "Bad id" }, 400);
    const [saved] = await sb("PATCH", `/rest/v1/${TABLE}`, { query: { id: `eq.${p.id}` }, body: { ...row, updated_at: new Date().toISOString() } });
    return saved ? json(saved) : json({ error: "That prompt is no longer in the library" }, 404);
  } catch (err) {
    console.error(err);
    return json({ error: "Supabase didn't answer. Try again in a minute." }, 502);
  }
}

function clean(p) {
  if (!p || typeof p !== "object") return "Nothing was sent";
  const title = String(p.title ?? "").trim(), prompt = String(p.prompt ?? "").trim();
  if (!title) return "Give the prompt a title";
  if (!prompt) return "The prompt text is empty";
  if (title.length > 200) return "The title is too long (200 characters at most)";
  if (prompt.length > 50000) return "The prompt is too long (50,000 characters at most)";
  if (!SECTIONS.includes(p.section)) return "Pick a section";
  return {
    title, prompt, section: p.section,
    description: String(p.description ?? "").trim().slice(0, 500) || null,
    model: String(p.model ?? "").trim().slice(0, 40) || null,
    notes: String(p.notes ?? "").trim().slice(0, 10000) || null
  };
}

const json = (body, status = 200) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json", "cache-control": "no-store" } });
