// Mutual exclusion on top of the store's one atomic primitive (createIfAbsent), so two requests can never edit the same
// trip, driver or promo at once. A lock is a short lease: if its holder dies, the next waiter takes it over after ttlMs.
// Taking over a stale lease is itself guarded by a createIfAbsent marker named after the stale holder, so only one waiter wins.
import crypto from "node:crypto";
import { store } from "./store.mjs";
import { HttpError } from "./util.mjs";

const sleep = ms => new Promise(r => setTimeout(r, ms));
export async function withLock(name, fn, { ttlMs = 15_000, waitMs = 8_000 } = {}) {
  const s = await store(), key = `lock/${name}`, token = crypto.randomUUID(), t0 = Date.now();
  for (;;) {
    const rec = { token, until: Date.now() + ttlMs };
    if (await s.createIfAbsent(key, rec)) break;
    const cur = await s.getJSON(key);
    if (!cur) continue;
    if (cur.until < Date.now() && await s.createIfAbsent(`${key}~takeover~${cur.token}`, { by: token, at: Date.now() })) { await s.setJSON(key, rec); break; }
    if (Date.now() - t0 > waitMs) throw new HttpError(503, "Busy. Try again in a moment.");
    await sleep(15 + Math.random() * 35);
  }
  try { return await fn(); }
  finally { try { const cur = await s.getJSON(key); if (cur?.token === token) await s.del(key); } catch {} }
}
// Housekeeping: takeover markers must outlive the stale lease they name, so they are removed later, never at once.
export async function sweepLocks(olderThanMs = 3600_000) {
  const s = await store(); let n = 0;
  for (const k of await s.list("lock/")) if (k.includes("~takeover~")) { const v = await s.getJSON(k); if (v && Date.now() - v.at > olderThanMs) { await s.del(k); n++; } }
  return n;
}
