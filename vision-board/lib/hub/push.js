// Phone notifications for David (Web Push with VAPID), written against Web Crypto so it runs on the Edge runtime.
//
// Pushes carry NO payload. The phone's service worker (sw.js) wakes up, fetches /api/hub?r=/summary with
// David's own session cookie, and builds the notification from that. So no message text ever passes
// through Apple's or Google's push servers, and no payload encryption is needed.
//
// Env: VAPID_PUBLIC_KEY (base64url, 65-byte uncompressed P-256 point), VAPID_PRIVATE_KEY (base64url, 32-byte d).
// Generate a pair with: node vision-board/scripts/vapid-keys.mjs
import { q } from "./db.js";

const THROTTLE_MS = 60 * 1000; // at most one ordinary push a minute per device; approvals always go out

const b64u = bytes => btoa(String.fromCharCode(...new Uint8Array(bytes))).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
const fromB64u = s => Uint8Array.from(atob(s.replace(/-/g, "+").replace(/_/g, "/") + "===".slice((s.length + 3) % 4)), c => c.charCodeAt(0));

export function pushConfigured() {
  return !!(process.env.VAPID_PUBLIC_KEY && process.env.VAPID_PRIVATE_KEY);
}
export const publicKey = () => process.env.VAPID_PUBLIC_KEY || null;

let keyPromise = null;
function signingKey() {
  if (!keyPromise) {
    const pub = fromB64u(process.env.VAPID_PUBLIC_KEY);
    keyPromise = crypto.subtle.importKey("jwk", {
      kty: "EC", crv: "P-256", d: process.env.VAPID_PRIVATE_KEY, x: b64u(pub.slice(1, 33)), y: b64u(pub.slice(33, 65)), ext: true,
    }, { name: "ECDSA", namedCurve: "P-256" }, false, ["sign"]).catch(e => { keyPromise = null; throw e; });
  }
  return keyPromise;
}

async function vapidJwt(endpoint, subject) {
  const enc = o => b64u(new TextEncoder().encode(JSON.stringify(o)));
  const unsigned = `${enc({ typ: "JWT", alg: "ES256" })}.${enc({ aud: new URL(endpoint).origin, exp: Math.floor(Date.now() / 1000) + 12 * 3600, sub: subject })}`;
  const sig = await crypto.subtle.sign({ name: "ECDSA", hash: "SHA-256" }, await signingKey(), new TextEncoder().encode(unsigned));
  return `${unsigned}.${b64u(sig)}`; // Web Crypto gives raw r||s, which is exactly what ES256 wants
}

/** Push services David's browsers may use. Anything else is refused, so a saved "endpoint" can't aim our requests elsewhere. */
const PUSH_HOSTS = [/\.push\.apple\.com$/, /^fcm\.googleapis\.com$/, /^updates\.push\.services\.mozilla\.com$/, /\.notify\.windows\.com$/, /^push\.services\.mozilla\.com$/];
export function checkEndpoint(endpoint) {
  let u;
  try { u = new URL(String(endpoint)); } catch { return null; }
  return u.protocol === "https:" && PUSH_HOSTS.some(re => re.test(u.hostname)) ? u.toString() : null;
}

async function sendOne(endpoint, subject, urgent) {
  const res = await fetch(endpoint, {
    method: "POST",
    headers: {
      authorization: `vapid t=${await vapidJwt(endpoint, subject)}, k=${process.env.VAPID_PUBLIC_KEY}`,
      ttl: "86400", urgency: urgent ? "high" : "normal", "content-length": "0",
    },
    signal: AbortSignal.timeout(5000),
  });
  if (res.status === 404 || res.status === 410) await q(`DELETE FROM hub_push_subs WHERE endpoint=$1`, [endpoint]); // phone unsubscribed
  return res.status;
}

/**
 * Wake every phone/browser David turned notifications on for. subject identifies the sender to the push
 * service (an https URL; Apple requires one) and is the board's own address, never David's email.
 */
export async function notifyDavid({ urgent = false, subject, force = false } = {}) {
  if (!pushConfigured()) return [];
  const subs = await q(`SELECT endpoint FROM hub_push_subs WHERE $1 OR last_push_at IS NULL OR last_push_at < now() - ($2 || ' milliseconds')::interval`,
    [urgent || force, String(THROTTLE_MS)]);
  if (!subs.length) return [];
  await q(`UPDATE hub_push_subs SET last_push_at=now() WHERE endpoint = ANY($1::text[])`, [subs.map(s => s.endpoint)]);
  const results = await Promise.allSettled(subs.map(s => sendOne(s.endpoint, subject || "https://ceo-dashboard-ls.vercel.app", urgent)));
  return results.map(r => r.status === "fulfilled" ? r.value : r.reason?.name || "error");
}

export async function saveSubscription({ endpoint, device }) {
  const ep = checkEndpoint(endpoint);
  if (!ep) return null;
  await q(`INSERT INTO hub_push_subs(endpoint,device) VALUES($1,$2) ON CONFLICT (endpoint) DO UPDATE SET device=$2`, [ep, String(device || "").slice(0, 120)]);
  return ep;
}
export async function removeSubscription(endpoint) {
  await q(`DELETE FROM hub_push_subs WHERE endpoint=$1`, [String(endpoint || "")]);
}
export async function countSubscriptions() {
  return (await q(`SELECT count(*)::int AS n FROM hub_push_subs`))[0].n;
}
