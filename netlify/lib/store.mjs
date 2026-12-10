// Storage adapter. Production: Netlify Blobs (strong consistency). Local/tests: JSON files in BR_DATA_DIR.
// createIfAbsent() is the only atomic primitive; it is used to guarantee unique Driver IDs and unique identity numbers.
import { promises as fs } from "node:fs";
import path from "node:path";

let impl;
export function resetStore() { impl = undefined; }

export async function store() {
  if (impl) return impl;
  if (process.env.NETLIFY || process.env.NETLIFY_BLOBS_CONTEXT || process.env.BR_STORE === "blobs") {
    const { getStore } = await import("@netlify/blobs");
    const s = getStore({ name: "bestride", consistency: "strong" });
    impl = {
      async getJSON(k) { return (await s.get(k, { type: "json" })) ?? null; },
      async setJSON(k, v) { await s.set(k, JSON.stringify(v)); },
      async createIfAbsent(k, v) { const r = await s.set(k, JSON.stringify(v), { onlyIfNew: true }); return r?.modified !== false; },
      async getBytes(k) { const b = await s.get(k, { type: "arrayBuffer" }); return b ? Buffer.from(b) : null; },
      async setBytes(k, buf) { await s.set(k, buf); },
      async del(k) { await s.delete(k); },
      async list(prefix) { const r = await s.list({ prefix }); return r.blobs.map(b => b.key).sort(); },
    };
  } else {
    const dir = process.env.BR_DATA_DIR || ".data";
    const file = k => path.join(dir, encodeURIComponent(k));
    impl = {
      async getJSON(k) { try { return JSON.parse(await fs.readFile(file(k), "utf8")); } catch { return null; } },
      async setJSON(k, v) { await fs.mkdir(dir, { recursive: true }); await fs.writeFile(file(k), JSON.stringify(v)); },
      async createIfAbsent(k, v) {
        await fs.mkdir(dir, { recursive: true });
        try { await fs.writeFile(file(k), JSON.stringify(v), { flag: "wx" }); return true; } catch (e) { if (e.code === "EEXIST") return false; throw e; }
      },
      async getBytes(k) { try { return await fs.readFile(file(k)); } catch { return null; } },
      async setBytes(k, buf) { await fs.mkdir(dir, { recursive: true }); await fs.writeFile(file(k), buf); },
      async del(k) { try { await fs.unlink(file(k)); } catch {} },
      async list(prefix) {
        try { return (await fs.readdir(dir)).map(decodeURIComponent).filter(k => k.startsWith(prefix)).sort(); } catch { return []; }
      },
    };
  }
  return impl;
}

export async function listJSON(prefix, { limit = 200, newestFirst = true } = {}) {
  const s = await store();
  let keys = await s.list(prefix);
  if (newestFirst) keys.reverse();
  keys = keys.slice(0, limit);
  return (await Promise.all(keys.map(k => s.getJSON(k)))).filter(Boolean);
}
