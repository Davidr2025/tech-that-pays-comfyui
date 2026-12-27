// Supabase access for the video records (server side only: the secret key bypasses row security).
// Env: SUPABASE_URL, SUPABASE_SECRET_KEY.
export const supabaseReady = () => !!(process.env.SUPABASE_URL && process.env.SUPABASE_SECRET_KEY);
const base = () => process.env.SUPABASE_URL.replace(/\/+$/, "");
const auth = () => ({ apikey: process.env.SUPABASE_SECRET_KEY, authorization: `Bearer ${process.env.SUPABASE_SECRET_KEY}` });

export async function sb(method, path, { query, body, headers } = {}) {
  const raw = body instanceof Uint8Array;
  const res = await fetch(`${base()}${path}${query ? `?${new URLSearchParams(query)}` : ""}`, {
    method, headers: { ...auth(), ...(raw ? {} : { "content-type": "application/json", prefer: "return=representation" }), ...headers },
    body: body === undefined ? undefined : raw ? body : JSON.stringify(body)
  });
  if (!res.ok) throw new Error(`Supabase ${method} ${path}: ${res.status} ${(await res.text()).slice(0, 200)}`);
  return res.json();
}

/** Read every row, past the API's page limit. */
export async function sbAll(table, query, page = 500) {
  const rows = [];
  for (let offset = 0; ; offset += page) {
    const part = await sb("GET", `/rest/v1/${table}`, { query: { ...query, limit: page, offset } });
    rows.push(...part);
    if (part.length < page) return rows;
  }
}

// ---- photos: private bucket "avatars", opened with links that expire
const BUCKET = "avatars";
export async function signPaths(paths, seconds = 12 * 3600) {
  if (!paths.length) return new Map();
  const rows = await sb("POST", `/storage/v1/object/sign/${BUCKET}`, { body: { expiresIn: seconds, paths } });
  return new Map(rows.filter(r => r.signedURL).map(r => [r.path, `${base()}/storage/v1${r.signedURL}`]));
}
export const savePhoto = (path, bytes, type) =>
  sb("POST", `/storage/v1/object/${BUCKET}/${path.split("/").map(encodeURIComponent).join("/")}`, { body: bytes, headers: { "content-type": type } });
