// Promo codes, cash-commission collections, push subscriptions and the driver emergency button.
import { store, listJSON } from "./store.mjs";
import { json, readJson, bad, notFound, conflict, forbidden, nowIso, str, cfg, HttpError } from "./util.mjs";
import { session, requirePerm } from "./auth.mjs";
import { audit, notify, raiseEmergency } from "./services.mjs";
import { currentDriver, num, r2 } from "./common.mjs";
import { commissionRate } from "./common.mjs";
import { withLock } from "./lock.mjs";
import { cleanPromo, commissionBalance, driverCommissions, requestSettlement, decideSettlement } from "./money.mjs";
import { vapidPublicKey, pushEnabled, saveSubscription, removeSubscription } from "./push.mjs";

async function staff(req, perm) {
  const c = session(req, "admin"); const st = await (await store()).getJSON(`staff/${c.sub}`);
  if (!st || st.disabled) throw new HttpError(401, "Sign in required");
  const claims = { sub: st.id, staffRole: st.role, email: st.email }; requirePerm(claims, perm); return claims;
}
const actor = c => `staff:${c.email}`;

export const routes = [
  // ---------- driver emergency button ----------
  ["POST", "/driver/sos", async ({ req }) => {
    const { d } = await currentDriver(req); const s = await store(); const b = await readJson(req);
    const t = (await listJSON("trip/", { limit: 200 })).find(x => x.driverId === d.driverId && ["assigned", "arrived", "started"].includes(x.status)) || null;
    const loc = b.lat != null && num(b.lat) !== null ? { lat: num(b.lat), lng: num(b.lng) } : (d.location ? { lat: d.location.lat, lng: d.location.lng } : null);
    const r = await raiseEmergency({ by: `driver:${d.driverId}`, role: "driver", contact: d.phone, trip: t, driverId: d.driverId, message: b.message, location: loc });
    return json({ report: { id: r.id }, emergencyContact: cfg("EMERGENCY_CONTACT", "") }, 201);
  }],

  // ---------- push subscriptions ----------
  ["GET", "/push/key", async () => json({ publicKey: pushEnabled() ? vapidPublicKey() : null })],
  ["POST", "/driver/push/subscribe", async ({ req }) => {
    const { d } = await currentDriver(req); const b = await readJson(req);
    if (!pushEnabled()) throw new HttpError(503, "Push alerts are not set up on the server yet.");
    if (!(await saveSubscription(d.driverId, b.subscription))) throw bad("That subscription is not valid");
    return json({ ok: true });
  }],
  ["POST", "/driver/push/unsubscribe", async ({ req }) => {
    const { d } = await currentDriver(req); const b = await readJson(req); if (b.endpoint) await removeSubscription(d.driverId, String(b.endpoint)); return json({ ok: true });
  }],

  // ---------- driver: cash commission ----------
  ["GET", "/driver/commission", async ({ req }) => {
    const { d } = await currentDriver(req); const mine = await driverCommissions(d.driverId), bal = await commissionBalance(d.driverId, mine);
    const due = mine.filter(c => c.status === "due");
    return json({ rate: await commissionRate(), balance: bal, dueTotal: bal.due,
      due: due.map(c => ({ tripId: c.tripId, fare: c.fare, amountGhs: c.amountGhs, promoCreditGhs: c.promoCreditGhs || 0, at: c.at })),
      pending: mine.filter(c => c.status === "pending_confirmation").map(c => ({ tripId: c.tripId, amountGhs: c.amountGhs, settlementId: c.settlementId })),
      history: mine.filter(c => ["paid", "exception"].includes(c.status)).sort((a, b) => (b.paidAt || b.at) > (a.paidAt || a.at) ? 1 : -1).slice(0, 50)
        .map(c => ({ tripId: c.tripId, amountGhs: c.amountGhs, status: c.status === "paid" ? "confirmed" : c.status, paidAt: c.paidAt || null, reference: c.reference || null, reason: c.exceptionReason || null })),
      payAt: { momo: cfg("COMMISSION_MOMO_NUMBER", ""), momoName: cfg("COMMISSION_MOMO_NAME", "Best Ride"), office: cfg("COMMISSION_OFFICE", "") } });
  }],
  // The driver says "I have paid" (mobile money reference, or cash handed in at the office). Staff confirm it against what actually arrived.
  ["POST", "/driver/commission/settle", async ({ req }) => {
    const { d } = await currentDriver(req); const b = await readJson(req);
    const method = ["momo", "office"].includes(b.method) ? b.method : null; if (!method) throw bad("Choose how you paid: mobile money or at the office");
    const reference = str(b.reference, method === "momo" ? "Mobile money transaction ID" : "Receipt number", { max: 60 });
    const rec = await requestSettlement(d, { method, reference });
    await audit(`driver:${d.driverId}`, "commission.settlement.requested", rec.id, { amountGhs: rec.amountGhs, method });
    return json({ settlement: rec }, 201);
  }],

  // ---------- admin: collections ----------
  ["GET", "/admin/collections", async ({ req }) => {
    await staff(req, "commission.read");
    const drivers = await listJSON("driver/", { limit: 3000, newestFirst: false }), out = [];
    for (const d of drivers) { const bal = await commissionBalance(d.driverId); if (bal.due !== 0 || bal.awaitingConfirmation) out.push({ driverId: d.driverId, name: d.name, phone: d.phone, status: d.status, ...bal }); }
    out.sort((a, b) => (b.blocked - a.blocked) || b.due - a.due);
    const settlements = (await listJSON("settlement/", { limit: 200 })).sort((a, b) => a.status === "pending" ? -1 : b.status === "pending" ? 1 : 0);
    return json({ limit: Number(cfg("COMMISSION_LIMIT_GHS", 100)), graceDays: Number(cfg("COMMISSION_GRACE_DAYS", 7)), drivers: out, settlements });
  }],
  ["POST", "/admin/settlements/:id/decision", async ({ req, params }) => {
    const c = await staff(req, "commission.manage"); const b = await readJson(req);
    const st = await decideSettlement(params.id, { decision: b.decision, receivedGhs: b.receivedGhs, reason: b.reason, by: actor(c) });
    await audit(actor(c), `commission.settlement.${st.status}`, st.id, { amountGhs: st.amountGhs, receivedGhs: st.receivedGhs ?? null });
    const d = await (await store()).getJSON(`driver/${st.driverId}`);
    if (d) await notify(d.userId, "Commission payment", st.status === "confirmed" ? `Your commission payment of GHS ${st.amountGhs.toFixed(2)} was confirmed. You can take new trips.` : `Your commission payment was not confirmed: ${st.reason}. The amount is still due.`);
    return json({ settlement: st });
  }],
  // Cash handed over in person: staff record it and it is confirmed in one step.
  ["POST", "/admin/drivers/:driverId/collect", async ({ req, params }) => {
    const c = await staff(req, "commission.manage"); const b = await readJson(req); const s = await store();
    const d = await s.getJSON(`driver/${params.driverId}`); if (!d) throw notFound("Driver not found");
    const rec = await requestSettlement(d, { method: "office", reference: str(b.reference, "Receipt number", { max: 60 }) });
    const st = await decideSettlement(rec.id, { decision: "confirm", receivedGhs: b.receivedGhs, by: actor(c) }).catch(async e => { await decideSettlement(rec.id, { decision: "reject", reason: "Amount did not match", by: actor(c) }); throw e; });
    await audit(actor(c), "commission.collected", d.driverId, { amountGhs: st.amountGhs, reference: st.reference });
    await notify(d.userId, "Commission payment", `Your commission payment of GHS ${st.amountGhs.toFixed(2)} was received. You can take new trips.`);
    return json({ settlement: st });
  }],

  // ---------- admin: promo codes ----------
  ["GET", "/admin/promos", async ({ req }) => { await staff(req, "pricing.manage"); return json({ promos: (await listJSON("promo/", { limit: 300, newestFirst: false })).map(({ userUses, ...p }) => p) }); }],
  ["PUT", "/admin/promos", async ({ req }) => {
    const c = await staff(req, "pricing.manage"); const b = await readJson(req); const s = await store();
    const rec = cleanPromo(b);
    return withLock(`promo:${rec.code}`, async () => {                // same lock as redemption, so an edit never loses a use that happened at the same moment
      const cur = await s.getJSON(`promo/${rec.code}`);
      const next = { ...rec, uses: cur?.uses || 0, userUses: cur?.userUses || {}, redeemed: cur?.redeemed || 0, discountGivenGhs: cur?.discountGivenGhs || 0, createdAt: cur?.createdAt || nowIso(), createdBy: cur?.createdBy || actor(c), updatedBy: actor(c), updatedAt: nowIso() };
      await s.setJSON(`promo/${rec.code}`, next); await audit(actor(c), cur ? "promo.update" : "promo.create", rec.code, { type: rec.type, value: rec.value });
      const { userUses, ...pub } = next; return json({ promo: pub });
    });
  }],
  ["POST", "/admin/promos/:code/active", async ({ req, params }) => {
    const c = await staff(req, "pricing.manage"); const b = await readJson(req); const code = params.code.toUpperCase();
    return withLock(`promo:${code}`, async () => {
      const s = await store(), p = await s.getJSON(`promo/${code}`); if (!p) throw notFound();
      p.active = b.active === true; await s.setJSON(`promo/${code}`, p); await audit(actor(c), p.active ? "promo.enable" : "promo.disable", code);
      const { userUses, ...pub } = p; return json({ promo: pub });
    });
  }],
];
