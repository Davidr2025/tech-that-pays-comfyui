// Tool balances for the YouTube Research header: what's left on each paid service the video machine uses.
// Live where the service has a balance API and its key is set in Vercel; otherwise the last value someone
// recorded (yt_balances), shown with its date. Nothing here guesses a number.
// RunPod and Fish Audio keys stay on David's PC: pc-helper reads those two there and sends only the number (source 'pc').
import { q } from "./db.js";

const T = 8000;
async function getJson(url, init = {}) {
  const r = await (globalThis.__balFetch || fetch)(url, { ...init, signal: AbortSignal.timeout(T) });
  const text = await r.text();
  let d = null; try { d = JSON.parse(text); } catch { /* not JSON */ }
  if (!r.ok) throw new Error(`HTTP ${r.status}${d?.msg || d?.message ? `: ${d.msg || d.message}` : ""}`);
  return d;
}
const num = v => (v === null || v === undefined || v === "" || isNaN(+v) ? null : +v);

// Each live source: env key name, how to read the balance, and the unit it comes back in.
const LIVE = {
  kie: {
    name: "Kie", env: "KIE_API_KEY", unit: "credits", used_for: "AI images: thumbnails, outfits, multi-view",
    async read(key) {
      const d = await getJson("https://api.kie.ai/api/v1/chat/credit", { headers: { Authorization: `Bearer ${key}` } });
      if (d?.code && d.code !== 200) throw new Error(d.msg || `code ${d.code}`);
      return num(d?.data);
    },
  },
  runpod: {
    name: "RunPod", env: "RUNPOD_API_KEY", unit: "usd", used_for: "GPU time for renders",
    async read(key) {
      // GraphQL API (Runpod says it retires in early 2027; the REST v2 billing endpoint replaces it).
      const d = await getJson(`https://api.runpod.io/graphql?api_key=${encodeURIComponent(key)}`, {
        method: "POST", headers: { "content-type": "application/json" },
        body: JSON.stringify({ query: "query { myself { clientBalance currentSpendPerHr } }" }),
      });
      if (d?.errors?.length) throw new Error(d.errors[0].message);
      const m = d?.data?.myself;
      return m ? { amount: num(m.clientBalance), note: num(m.currentSpendPerHr) ? `spending $${(+m.currentSpendPerHr).toFixed(2)}/hr now` : null } : null;
    },
  },
  fish: {
    name: "Fish Audio", env: "FISH_AUDIO_API_KEY", unit: "usd", used_for: "Voiceovers", free: "on the free voice, so this isn't used",   // VPS .env FISH_AUDIO_MODEL=s2.1-pro-free
    async read(key) {
      const d = await getJson("https://api.fish.audio/wallet/self/api-credit", { headers: { Authorization: `Bearer ${key}` } });
      return num(d?.credit ?? d?.balance ?? d?.data?.credit);
    },
  },
};
// No balance API that this dashboard can call: values are recorded by hand or by an agent that can see them.
const RECORDED = {
  vidiq: { name: "vidIQ", unit: "credits", used_for: "Research, titles, thumbnail scores", why: "vidIQ has no public balance API; record it from vidIQ or ask an agent with the vidIQ connector" },
  subscribr: { name: "Subscribr", unit: "credits", used_for: "Research and ideas", why: "no balance API found yet; record it from Subscribr or ask an agent with the Subscribr connector" },
};
const PC_READ = ["runpod", "fish"];
export const SERVICES = [...Object.keys(LIVE), ...Object.keys(RECORDED)];

export async function balances() {
  const rows = await q(`SELECT service, amount, unit, note, source, recorded_at FROM yt_balances`);
  const last = Object.fromEntries(rows.map(r => [r.service, r]));
  const items = await Promise.all(SERVICES.map(async id => {
    const live = LIVE[id], rec = RECORDED[id], cfg = live || rec;
    const base = { id, name: cfg.name, unit: cfg.unit, used_for: cfg.used_for, free: cfg.free };
    const prev = last[id] ? { amount: num(last[id].amount), unit: last[id].unit, note: last[id].note, source: last[id].source, at: last[id].recorded_at } : null;
    if (rec) return { ...base, mode: "recorded", why: rec.why, ...(prev || { amount: null }) };
    const key = process.env[live.env];
    if (!key && PC_READ.includes(id)) return { ...base, mode: "pc", why: "read by the helper on your PC", ...(prev || { amount: null }) };
    if (!key) return { ...base, mode: "no_key", why: `${live.env} isn't set in Vercel`, last: prev };
    try {
      let v = await live.read(key);
      const note = v && typeof v === "object" ? v.note : null;
      if (v && typeof v === "object") v = v.amount;
      if (v === null) throw new Error("the reply had no balance in it");
      await q(`INSERT INTO yt_balances(service, amount, unit, note, source, recorded_at) VALUES($1,$2,$3,$4,'live',now())
        ON CONFLICT(service) DO UPDATE SET amount=EXCLUDED.amount, unit=EXCLUDED.unit, note=EXCLUDED.note, source='live', recorded_at=now()`,
        [id, v, live.unit, note]);
      return { ...base, mode: "live", amount: v, note, at: new Date().toISOString() };
    } catch (e) {
      return { ...base, mode: "error", why: e.message, last: prev };
    }
  }));
  return { items, checked_at: new Date().toISOString() };
}

export async function recordBalance(id, b, source) {
  const pc = source === "pc" && PC_READ.includes(id);
  if (!RECORDED[id] && !pc) throw Object.assign(new Error(LIVE[id] ? `${LIVE[id].name} is read live; it can't be typed in` : "Unknown service"), { status: 400 });
  const amount = num(b.amount);
  if (amount === null || (amount < 0 && !pc)) throw Object.assign(new Error("Give the balance as a number"), { status: 400 });
  const note = b.note ? String(b.note).slice(0, 200) : null;
  await q(`INSERT INTO yt_balances(service, amount, unit, note, source, recorded_at) VALUES($1,$2,$3,$4,$5,now())
    ON CONFLICT(service) DO UPDATE SET amount=EXCLUDED.amount, unit=EXCLUDED.unit, note=EXCLUDED.note, source=EXCLUDED.source, recorded_at=now()`,
    [id, amount, (RECORDED[id] || LIVE[id]).unit, note, source]);
  return { ok: true };
}
