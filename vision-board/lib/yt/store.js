// Where video records and avatar outfits live: Supabase, or Airtable as before.
// The Supabase table data_switch decides, per channel, on the row skill = "render": the same row produce_video.py
// reads, so the dashboard and the render can never look in different places. "supabase" = Supabase only.
// "airtable" and "both" = Airtable here (in "both" the render itself writes its result to both).
// Both stores hand back Airtable-shaped records ({id, fields: {"Video Title": …}}), so the callers don't care which it is.
// A video's id is its Airtable id (rec…) if it came from there, else its Supabase uuid.
import { airtableFetch } from "../airtable.js";
import { sb, sbAll, signPaths, savePhoto, supabaseReady } from "../supabase.js";

const BASE = "appvUPdAwbwUMGoCA";
const OUTFITS = "tbl4qVUfu4LDbismi";            // Avatar Outfits
const OUTFIT_IMAGE_FIELD = "fldWcB8vOtHX7msb2";  // Avatar Outfits.Image (for direct uploads)
export const VIDEO_TABLES = {
  tblLeJUl8iwpcpDXq: { slug: "tech-that-pays", table: "tech_that_pays_videos", name: "Tech That Pays" },
  tbl88nDLHsYQaQjzs: { slug: "limitless-mortgages", table: "limitless_mortgages_videos", name: "Limitless Mortgages" },
};
const UUID = /^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/;
export const isRecordId = s => /^rec[A-Za-z0-9]{14}$/.test(s || "") || UUID.test(s || "");
export const idFilter = id => ({ [UUID.test(id) ? "id" : "airtable_record_id"]: `eq.${id}` });

export async function storeFor(tableId) {
  if (!VIDEO_TABLES[tableId]) throw new Error("Unknown video table");
  // No quiet fallback to Airtable: that would split new records between two places without anyone noticing.
  if (!supabaseReady()) throw new Error("Supabase isn't connected. Add SUPABASE_URL and SUPABASE_SECRET_KEY in Vercel, then redeploy.");
  // If the switch can't be read this fails loudly: guessing could save to the wrong place.
  const [row] = await sb("GET", "/rest/v1/data_switch", { query: { skill: "eq.render", channel: `eq.${VIDEO_TABLES[tableId].slug}`, select: "mode" } });
  return row?.mode === "supabase" ? supabaseStore(tableId) : airtableStore(tableId);
}

// ------------------------------------------------------------------ Supabase
const COLUMN = {
  "Video Title": "video_title", Stage: "stage", "Script JSON": "script_json", Approved: "approved", "Date Added": "date_added",
  Niche: "niche", Keywords: "keywords", "Topic Notes": "topic_notes", "Differentiation Angle": "differentiation_angle",
  "Outlier Reference": "outlier_reference", "Source Links": "source_links", "Idea Score": "idea_score", "Demand Score": "demand_score",
  "Supply Score": "supply_score", "Velocity Score": "velocity_score", "Opportunity Score": "opportunity_score",
  "VidIQ Title Score": "vidiq_title_score", "Title Option 2": "title_option_2", "Title Option 3": "title_option_3",
  "Thumbnail Concept 1": "thumbnail_concept_1", "Thumbnail Expression": "thumbnail_expression",
  "Render Command": "render_command", "Final Video URL": "final_video_url", "Render Cost USD": "render_cost_usd",
  Multiview: "multiview",   // render in multi-view (wide + three-quarter + punch-in); chosen before the render starts
};

function toRecord(row) {
  const fields = { ...(row.research_extra || {}) };
  for (const [name, col] of Object.entries(COLUMN)) if (row[col] !== null && row[col] !== undefined) fields[name] = row[col];
  if (row.script_json) fields["Script JSON"] = typeof row.script_json === "string" ? row.script_json : JSON.stringify(row.script_json);
  delete fields.reference_image;   // an old Airtable link; the outfit is render_image_path now
  return { id: row.airtable_record_id || row.id, createdTime: row.created_at, fields, image_path: row.render_image_path || null };
}

/** Airtable field names → columns; a name without a column goes in research_extra, as in the import. */
function toRow(fields) {
  const row = {}, extra = {};
  for (const [name, value] of Object.entries(fields)) {
    if (name === "Script JSON") row.script_json = typeof value === "string" ? JSON.parse(value) : value;
    else if (COLUMN[name]) row[COLUMN[name]] = value;
    else extra[name] = value;
  }
  return { row, extra };
}

function supabaseStore(tableId) {
  const { slug, table, name } = VIDEO_TABLES[tableId], path = `/rest/v1/${table}`;
  const one = async id => (await sb("GET", path, { query: { select: "*", ...idFilter(id) } }))[0];
  const outfitRow = async id => isRecordId(id) ? (await sb("GET", "/rest/v1/outfits", { query: { select: "*", channel: `eq.${slug}`, ...idFilter(id) } }))[0] : null;
  const toOutfits = async rows => {
    const links = await signPaths(rows.map(r => r.image_path));
    return rows.map(r => ({ id: r.airtable_record_id || r.id, name: r.name, channel: name, format: r.format, default: r.is_default,
      made_with: r.made_with || "", prompt: r.prompt || "", tested: r.tested, image: links.get(r.image_path) || null,
      image_full: links.get(r.image_path) || null, image_path: r.image_path }));
  };
  const store = {
    kind: "supabase",
    url: id => `/videos.html?channel=${slug}&id=${id}`,
    async list(stages) {
      const rows = await sbAll(table, { select: "*", format: "eq.Long Form", stage: `in.(${stages.map(s => `"${s}"`).join(",")})`, order: "date_added.desc.nullslast,id" });
      return rows.map(toRecord);
    },
    /** First record whose Outlier Reference mentions `text` (a YouTube video id), or null. */
    async findRef(text) {
      const [row] = await sb("GET", path, { query: { select: "*", outlier_reference: `ilike.*${text}*`, limit: 1 } });
      return row ? toRecord(row) : null;
    },
    async recent(n) {
      return sb("GET", path, { query: { select: "video_title,keywords,topic_notes,stage,date_added", order: "date_added.desc.nullslast,id", limit: n } });
    },
    async get(id) {
      const row = await one(id);
      if (!row) throw new Error("That video isn't in Supabase");
      return toRecord(row);
    },
    async patch(id, fields) {
      const { row, extra } = toRow(fields), picture = row.thumbnail_concept_1;
      delete row.thumbnail_concept_1;   // never written over what is on the card: see below
      if (Object.keys(extra).length) row.research_extra = { ...((await one(id))?.research_extra || {}), ...extra };
      const [saved] = await sb("PATCH", path, { query: idFilter(id), body: row });
      if (!saved) throw new Error("That video isn't in Supabase");
      if (picture) await store.addPicture(saved, picture);
      return toRecord(saved);
    },
    async create(fields) {
      const { row, extra } = toRow(fields), picture = row.thumbnail_concept_1;
      delete row.thumbnail_concept_1;
      const [saved] = await sb("POST", path, { body: { format: "Long Form", ...row, research_extra: extra } });
      if (picture) await store.addPicture(saved, picture);
      return toRecord(saved);
    },
    /** A thumbnail link that came with a script: on the card where there is room, else kept under Other fields. */
    async addPicture(row, link) {
      if (!/^https:\/\//.test(link)) return;
      const { putLink } = await import("./card.js");
      const r = await putLink(table, row.id, link).catch(e => (console.error("card picture", e.message), { full: true }));
      if (r.full) await sb("PATCH", path, { query: idFilter(row.id), body: { research_extra: { ...(row.research_extra || {}), "Extra Thumbnail URL": link } } });
    },
    /** Put the chosen outfit on the video. produce_video.py makes its own link when the render starts. */
    async setOutfit(id, outfit, fields) {
      const { row, extra } = toRow(fields), body = { ...row, render_image_path: outfit.image_path };
      if (Object.keys(extra).length) body.research_extra = { ...((await one(id))?.research_extra || {}), ...extra };
      const [saved] = await sb("PATCH", path, { query: idFilter(id), body });
      if (!saved) throw new Error("That video isn't in Supabase");
    },
    async thumbnailFace() {
      const [row] = await sb("GET", "/rest/v1/avatars", { query: { select: "image_path", channel: `eq.${slug}`, purpose: "eq.thumbnail", limit: 1 } });
      return row ? (await signPaths([row.image_path])).get(row.image_path) || null : null;
    },
    async outfits(format) {
      return toOutfits(await sb("GET", "/rest/v1/outfits", { query: { select: "*", channel: `eq.${slug}`, format: `eq.${format}`, archived: "is.false" } }));
    },
    async outfit(id) { const row = await outfitRow(id); return row ? (await toOutfits([row]))[0] : null; },
    async updateOutfit(id, b) {
      const row = {};
      if (b.name !== undefined) row.name = b.name;
      if (b.tested !== undefined) row.tested = b.tested;
      if (b.archived !== undefined) row.archived = b.archived;
      await sb("PATCH", "/rest/v1/outfits", { query: { channel: `eq.${slug}`, ...idFilter(id) }, body: row });
      return store.outfit(id);
    },
    async setDefaultOutfit(o) {
      await sb("PATCH", "/rest/v1/outfits", { query: { channel: `eq.${slug}`, format: `eq.${o.format}`, is_default: "is.true" }, body: { is_default: false } });
      await sb("PATCH", "/rest/v1/outfits", { query: { channel: `eq.${slug}`, ...idFilter(o.id) }, body: { is_default: true } });
    },
    /** `photo`: {bytes, type} */
    async addOutfit({ name: label, format, made_with, prompt }, photo) {
      const image_path = `${slug}/outfits/${crypto.randomUUID()}.${{ "image/jpeg": "jpg", "image/webp": "webp" }[photo.type] || "png"}`;
      await savePhoto(image_path, photo.bytes, photo.type);
      const [row] = await sb("POST", "/rest/v1/outfits", { body: { channel: slug, format, name: label, made_with, prompt, image_path } });
      return (await toOutfits([row]))[0];
    },
  };
  return store;
}

// ------------------------------------------------------------------ Airtable (as before; used when the switch says so)
const at = (path, opts) => (globalThis.__pipelineFetch || airtableFetch)(`https://api.airtable.com/v0/${BASE}/${path}`, opts);
const send = (method, body) => ({ method, body: JSON.stringify(body) });
const airOutfit = r => {
  const f = r.fields || {}, img = (f.Image || [])[0];
  return { id: r.id, name: f.Name || "(unnamed)", channel: f.Channel || "", format: f.Format || "", default: !!f.Default,
    made_with: f["Made With"] || "", prompt: f.Prompt || "", tested: !!f["Test Rendered"],
    image: img ? (img.thumbnails?.large?.url || img.url) : null, image_full: img?.url || null };
};

function airtableStore(tableId) {
  const { name } = VIDEO_TABLES[tableId];
  const store = {
    kind: "airtable",
    url: id => `https://airtable.com/${BASE}/${tableId}/${id}`,
    async list(stages, names) {
      const formula = encodeURIComponent(`OR(${stages.map(s => `{Stage}='${s}'`).join(",")})`);
      const fields = names.map(f => `fields[]=${encodeURIComponent(f)}`).join("&");
      let recs = [], offset;
      do {
        const page = await at(`${tableId}?pageSize=100&filterByFormula=${formula}&${fields}${offset ? `&offset=${offset}` : ""}`);
        recs = recs.concat(page.records); offset = page.offset;
      } while (offset && recs.length < 500);
      return recs;
    },
    get: id => at(`${tableId}/${id}`),
    async findRef(text) {
      const page = await at(`${tableId}?pageSize=1&filterByFormula=${encodeURIComponent(`FIND('${text.replace(/'/g, "")}',{Outlier Reference})`)}`);
      return page.records[0] || null;
    },
    patch: (id, fields) => at(`${tableId}/${id}`, send("PATCH", { fields })),
    create: fields => at(tableId, send("POST", { fields })),
    setOutfit: (id, outfit, fields) => at(`${tableId}/${id}`, send("PATCH", { fields: {
      reference_image: [{ url: outfit.image_full, filename: `outfit-${outfit.id}.png` }], ...fields } })),
    async outfits(format) {
      const formula = encodeURIComponent(`AND({Channel}='${name}',{Format}='${format}',NOT({Archived}))`);
      return (await at(`${OUTFITS}?pageSize=100&filterByFormula=${formula}`)).records.map(airOutfit);
    },
    async outfit(id) {
      if (!isRecordId(id)) return null;
      try { const o = airOutfit(await at(`${OUTFITS}/${id}`)); return o.channel === name ? o : null; } catch { return null; }
    },
    async updateOutfit(id, b) {
      const fields = {};
      if (b.name !== undefined) fields.Name = b.name;
      if (b.tested !== undefined) fields["Test Rendered"] = b.tested;
      if (b.archived !== undefined) fields.Archived = b.archived;
      return airOutfit(await at(`${OUTFITS}/${id}`, send("PATCH", { fields })));
    },
    async setDefaultOutfit(o) {
      const others = (await store.outfits(o.format)).filter(x => x.default && x.id !== o.id);
      const records = [{ id: o.id, fields: { Default: true } }, ...others.map(x => ({ id: x.id, fields: { Default: false } }))];
      await at(OUTFITS, send("PATCH", { records: records.slice(0, 10) }));
    },
    async addOutfit({ name: label, format, made_with, prompt }, photo) {
      const rec = await at(OUTFITS, send("POST", { typecast: true, fields: { Name: label, Channel: name, Format: format, "Made With": made_with, ...(prompt ? { Prompt: prompt } : {}) } }));
      let bin = ""; for (let i = 0; i < photo.bytes.length; i += 8192) bin += String.fromCharCode(...photo.bytes.subarray(i, i + 8192));
      const res = await (globalThis.__uploadFetch || fetch)(`https://content.airtable.com/v0/${BASE}/${rec.id}/${OUTFIT_IMAGE_FIELD}/uploadAttachment`, {
        method: "POST", headers: { Authorization: `Bearer ${process.env.AIRTABLE_PAT}`, "Content-Type": "application/json" },
        body: JSON.stringify({ contentType: photo.type, file: btoa(bin), filename: "outfit" }) });
      if (!res.ok) {
        await at(`${OUTFITS}/${rec.id}`, { method: "DELETE" }).catch(() => {});
        throw new Error(`Airtable didn't take the image (${res.status})`);
      }
      return store.outfit(rec.id);
    },
  };
  return store;
}
