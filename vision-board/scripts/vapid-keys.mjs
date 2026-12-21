// Prints a new VAPID key pair for Agent Hub phone notifications.
// Put both values in Vercel (ceo-dashboard → Settings → Environment Variables), never in this repo:
//   VAPID_PUBLIC_KEY, VAPID_PRIVATE_KEY
// Replacing the pair later means every phone has to turn notifications on again.
const kp = await crypto.subtle.generateKey({ name: "ECDSA", namedCurve: "P-256" }, true, ["sign", "verify"]);
const raw = new Uint8Array(await crypto.subtle.exportKey("raw", kp.publicKey));
const jwk = await crypto.subtle.exportKey("jwk", kp.privateKey);
const b64u = b => Buffer.from(b).toString("base64url");
console.log(`VAPID_PUBLIC_KEY=${b64u(raw)}`);
console.log(`VAPID_PRIVATE_KEY=${jwk.d}`);
