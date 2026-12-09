// Shared lead store for the PreSales CRM.
// All leads live in one private Vercel Blob file (db/leads.json), written with
// ETag checks so two people saving at once never overwrite each other.
// Signatures are kept in separate files (signs/<id>.txt) so the list stays small.
import { get, put, del } from "@vercel/blob";
import { timingSafeEqual } from "node:crypto";

const DB = "db/leads.json";
const ID = /^[A-Za-z0-9_-]{1,64}$/;
const opts = { access: "private", addRandomSuffix: false, contentType: "application/json" };

function codeOk(given) {
  const a = Buffer.from(String(given || ""));
  const b = Buffer.from(process.env.TEAM_CODE || "");
  return b.length > 0 && a.length === b.length && timingSafeEqual(a, b);
}

async function readText(path) {
  const r = await get(path, { access: "private", useCache: false });
  if (!r) return null;
  return { text: await new Response(r.stream).text(), etag: r.blob.etag };
}

async function readDb() {
  const r = await readText(DB);
  if (!r) return { leads: [], etag: null };
  let leads = [];
  try { leads = JSON.parse(r.text).leads || []; } catch { leads = []; }
  return { leads, etag: r.etag };
}

// Read, change and write back; retry if someone else wrote in between.
async function change(fn) {
  for (let i = 0; i < 5; i++) {
    const { leads, etag } = await readDb();
    const next = fn(leads);
    const body = JSON.stringify({ leads: next });
    try {
      await put(DB, body, etag ? { ...opts, ifMatch: etag } : { ...opts, allowOverwrite: false });
      return next;
    } catch (e) {
      if (i === 4) throw e;
      await new Promise(r => setTimeout(r, 120 + Math.random() * 250));
    }
  }
}

export default async function handler(req, res) {
  res.setHeader("Cache-Control", "no-store");
  if (!codeOk(req.headers["x-team-code"])) return res.status(401).json({ error: "Wrong team code" });
  try {
    const q = req.query || {};
    if (req.method === "GET") {
      if (q.sign) {
        if (!ID.test(q.sign)) return res.status(400).json({ error: "Bad id" });
        const s = await readText(`signs/${q.sign}.txt`);
        return res.status(200).json({ sign: s ? s.text : "" });
      }
      const { leads } = await readDb();
      return res.status(200).json({ leads });
    }
    if (req.method === "PUT") {
      const b = typeof req.body === "string" ? JSON.parse(req.body) : req.body || {};
      const lead = b.lead;
      if (!lead || typeof lead !== "object" || !ID.test(String(lead.id || ""))) return res.status(400).json({ error: "Bad lead" });
      if (b.signChanged) {
        const sign = typeof b.sign === "string" && b.sign.startsWith("data:image/png;base64,") && b.sign.length < 400000 ? b.sign : "";
        if (sign) await put(`signs/${lead.id}.txt`, sign, { ...opts, contentType: "text/plain", allowOverwrite: true });
        else await del(`signs/${lead.id}.txt`).catch(() => {});
        lead.hasSign = !!sign;
      }
      delete lead.sign;
      const clean = JSON.parse(JSON.stringify(lead));
      if (JSON.stringify(clean).length > 100000) return res.status(413).json({ error: "Lead too large" });
      await change(list => {
        const old = list.find(l => l.id === clean.id);
        if (!b.signChanged) clean.hasSign = !!(old && old.hasSign);
        return old ? list.map(l => (l.id === clean.id ? clean : l)) : list.concat(clean);
      });
      return res.status(200).json({ lead: clean });
    }
    if (req.method === "DELETE") {
      const id = String(q.id || "");
      if (!ID.test(id)) return res.status(400).json({ error: "Bad id" });
      await change(list => list.filter(l => l.id !== id));
      await del(`signs/${id}.txt`).catch(() => {});
      return res.status(200).json({ ok: true });
    }
    res.setHeader("Allow", "GET, PUT, DELETE");
    return res.status(405).json({ error: "Method not allowed" });
  } catch (e) {
    console.error(e);
    return res.status(500).json({ error: "Storage error" });
  }
}
