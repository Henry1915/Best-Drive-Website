// Promo codes and the cash-commission ledger.
//
// Cash trips: the driver collects the fare in cash, so the driver owes Best Ride the commission. This file keeps that balance,
// stops new trips when it grows past a limit or gets too old, and lets staff confirm money received.
// Promo codes: Best Ride funds the discount. The passenger pays less cash, and the discount is credited against the driver's commission,
// so the driver is never out of pocket.
import { store } from "./store.mjs";
import { withLock } from "./lock.mjs";
import { bad, conflict, cfg, nowIso, str } from "./util.mjs";
import { r2 } from "./common.mjs";

// ---------------- commission ledger ----------------
export async function saveCommission(cm) {
  const s = await store();
  await s.setJSON(`commission/${cm.tripId}`, cm);
  await s.setJSON(`commissionByDriver/${cm.driverId}/${cm.tripId}`, cm.tripId);
}
export async function driverCommissions(driverId) {
  const s = await store();
  const keys = await s.list(`commissionByDriver/${driverId}/`);
  return (await Promise.all(keys.map(async k => s.getJSON(`commission/${await s.getJSON(k)}`)))).filter(Boolean);
}
const limits = () => ({ limit: Number(cfg("COMMISSION_LIMIT_GHS", 100)), graceDays: Number(cfg("COMMISSION_GRACE_DAYS", 7)) });
export async function commissionBalance(driverId, list) {
  const all = list || await driverCommissions(driverId), { limit, graceDays } = limits();
  const due = all.filter(c => c.status === "due"), pending = all.filter(c => c.status === "pending_confirmation");
  const net = r2(due.reduce((a, c) => a + c.amountGhs, 0)), awaiting = r2(pending.reduce((a, c) => a + c.amountGhs, 0));
  const owing = due.filter(c => c.amountGhs > 0).sort((a, b) => a.at < b.at ? -1 : 1);
  const oldestAt = owing[0]?.at || null, deadline = oldestAt ? new Date(Date.parse(oldestAt) + graceDays * 864e5).toISOString() : null;
  const overLimit = limit > 0 && net >= limit, tooOld = !!deadline && net > 0 && Date.parse(deadline) < Date.now();
  const blocked = overLimit || tooOld;
  const nearLimit = !blocked && limit > 0 && net >= limit * 0.7;
  return { due: net, awaitingConfirmation: awaiting, limit, graceDays, oldestAt, deadline, blocked, nearLimit,
    message: blocked ? (overLimit ? `You owe GHS ${net.toFixed(2)} in commission, which is over the GHS ${limit} limit. Pay it to get new trips.` : `Commission has been unpaid for more than ${graceDays} days. Pay GHS ${net.toFixed(2)} to get new trips.`) : null };
}
// The driver says they have paid; staff confirm. Locks the driver's ledger so a payment is never counted twice.
export async function requestSettlement(driver, { method, reference }) {
  return withLock(`commission:${driver.driverId}`, async () => {
    const s = await store(), list = await driverCommissions(driver.driverId), due = list.filter(c => c.status === "due");
    const net = r2(due.reduce((a, c) => a + c.amountGhs, 0));
    if (!due.length || net <= 0) throw conflict("No commission is due");
    const id = `SET-${Date.now().toString(36).toUpperCase()}${Math.random().toString(36).slice(2, 6).toUpperCase()}`;
    const rec = { id, driverId: driver.driverId, driverName: driver.name, tripIds: due.map(c => c.tripId), amountGhs: net, method, reference, status: "pending", createdAt: nowIso() };
    for (const c of due) { c.status = "pending_confirmation"; c.settlementId = id; await s.setJSON(`commission/${c.tripId}`, c); }
    await s.setJSON(`settlement/${id}`, rec); return rec;
  });
}
export async function decideSettlement(id, { decision, receivedGhs, reason, by }) {
  const s0 = await store(), peek = await s0.getJSON(`settlement/${id}`); if (!peek) throw bad("Settlement not found");
  return withLock(`commission:${peek.driverId}`, async () => {
    const s = await store(), st = await s.getJSON(`settlement/${id}`);
    if (st.status !== "pending") throw conflict(`This settlement is already ${st.status}`);
    const list = (await driverCommissions(st.driverId)).filter(c => c.settlementId === id);
    if (decision === "confirm") {
      const got = Number(receivedGhs);
      if (!(got >= 0) || Math.abs(got - st.amountGhs) > 0.009) throw bad(`Amount received (GHS ${isNaN(got) ? "?" : got.toFixed(2)}) does not match the amount claimed (GHS ${st.amountGhs.toFixed(2)}). Reject it, or ask the driver to pay the difference.`);
      for (const c of list) { c.status = "paid"; c.paidAt = nowIso(); c.reference = st.reference; c.recordedBy = by; await s.setJSON(`commission/${c.tripId}`, c); }
      st.status = "confirmed";
    } else if (decision === "reject") {
      reason = str(reason, "Reason", { max: 300 });
      for (const c of list) { c.status = "due"; delete c.settlementId; await s.setJSON(`commission/${c.tripId}`, c); }
      st.status = "rejected"; st.reason = reason;
    } else throw bad("Decision must be confirm or reject");
    st.decidedAt = nowIso(); st.decidedBy = by; if (decision === "confirm") st.receivedGhs = Number(receivedGhs);
    await s.setJSON(`settlement/${id}`, st); return st;
  });
}

// ---------------- promo codes ----------------
const CODE = v => String(v || "").trim().toUpperCase().replace(/\s+/g, "");
export function cleanPromo(b, existing) {
  const code = CODE(b.code || existing?.code);
  if (!/^[A-Z0-9_-]{3,20}$/.test(code)) throw bad("Code must be 3 to 20 letters or numbers");
  const type = b.type === "fixed" ? "fixed" : "percent", value = Number(b.value);
  if (!(value > 0) || (type === "percent" && value > 100)) throw bad(type === "percent" ? "Percent must be between 1 and 100" : "Enter the discount amount in GHS");
  const optNum = (v, name) => { if (v === undefined || v === null || v === "") return null; const n = Number(v); if (!(n >= 0)) throw bad(`${name} must be a number`); return n; };
  const date = (v, name) => { if (!v) return null; const t = Date.parse(v); if (isNaN(t)) throw bad(`${name} is not a valid date`); return new Date(t).toISOString(); };
  const types = Array.isArray(b.vehicleTypes) ? b.vehicleTypes.filter(t => ["Car", "Okada", "Moto"].includes(t)) : [];
  const rec = { code, type, value, maxDiscount: optNum(b.maxDiscount, "Maximum discount"), minFare: optNum(b.minFare, "Minimum fare"), startsAt: date(b.startsAt, "Start"), endsAt: date(b.endsAt, "End"),
    maxUses: optNum(b.maxUses, "Maximum uses"), perUserLimit: optNum(b.perUserLimit, "Per-passenger limit") ?? 1, vehicleTypes: types, active: b.active !== false, description: String(b.description || "").slice(0, 120) };
  if (rec.startsAt && rec.endsAt && rec.endsAt <= rec.startsAt) throw bad("End must be after start");
  return rec;
}
export function discountFor(p, fare) {
  if (fare == null) return 0;
  let d = p.type === "percent" ? fare * p.value / 100 : p.value;
  if (p.maxDiscount != null) d = Math.min(d, p.maxDiscount);
  return r2(Math.max(0, Math.min(d, fare)));
}
function checkUsable(p, { userId, type, fare }) {
  const now = Date.now();
  if (!p || !p.active) throw bad("That promo code is not valid");
  if (p.startsAt && Date.parse(p.startsAt) > now) throw bad("That promo code is not active yet");
  if (p.endsAt && Date.parse(p.endsAt) < now) throw bad("That promo code has expired");
  if (p.vehicleTypes?.length && type && !p.vehicleTypes.includes(type)) throw bad(`That promo code is only for ${p.vehicleTypes.join(", ")} rides`);
  if (p.maxUses != null && (p.uses || 0) >= p.maxUses) throw bad("That promo code has been fully used");
  if (p.perUserLimit != null && ((p.userUses || {})[userId] || 0) >= p.perUserLimit) throw bad("You have already used that promo code");
  if (p.minFare != null && fare != null && fare < p.minFare) throw bad(`This code needs a fare of at least GHS ${p.minFare}`);
}
export async function getPromo(code) { return (await store()).getJSON(`promo/${CODE(code)}`); }
export async function previewPromo(code, { userId, type, fare }) {   // read-only: used by the fare estimate
  const p = await getPromo(code); checkUsable(p, { userId, type, fare });
  return { code: p.code, description: p.description, discountGhs: discountFor(p, fare) };
}
export async function reservePromo(code, { userId, type, fare }) {   // counts the use now, so two passengers cannot both take the last one
  return withLock(`promo:${CODE(code)}`, async () => {
    const s = await store(), p = await s.getJSON(`promo/${CODE(code)}`); checkUsable(p, { userId, type, fare });
    p.uses = (p.uses || 0) + 1; p.userUses = { ...(p.userUses || {}), [userId]: ((p.userUses || {})[userId] || 0) + 1 };
    await s.setJSON(`promo/${p.code}`, p);
    return { code: p.code, type: p.type, value: p.value, maxDiscount: p.maxDiscount, minFare: p.minFare, userId };
  });
}
export async function releasePromo(t) {                                // a cancelled ride gives the use back
  if (!t.promo || t.promo.released || t.promo.redeemed) return;
  await withLock(`promo:${t.promo.code}`, async () => {
    const s = await store(), p = await s.getJSON(`promo/${t.promo.code}`);
    if (p) { p.uses = Math.max(0, (p.uses || 0) - 1); const u = { ...(p.userUses || {}) }; u[t.promo.userId] = Math.max(0, (u[t.promo.userId] || 0) - 1); p.userUses = u; await s.setJSON(`promo/${p.code}`, p); }
  });
  t.promo.released = true;
}
// Called when the driver completes the trip, with the trip already locked.
export async function redeemPromoFinal(t, fare) {
  if (!t.promo || t.promo.released) return { discount: 0, payable: fare };
  const discount = (t.promo.minFare != null && fare < t.promo.minFare) ? 0 : discountFor(t.promo, fare);
  if (discount === 0) { await releasePromo(t); return { discount: 0, payable: fare }; }
  t.promo.redeemed = true; t.promo.discountGhs = discount;
  await withLock(`promo:${t.promo.code}`, async () => {
    const s = await store(), p = await s.getJSON(`promo/${t.promo.code}`);
    if (p) { p.redeemed = (p.redeemed || 0) + 1; p.discountGivenGhs = r2((p.discountGivenGhs || 0) + discount); await s.setJSON(`promo/${p.code}`, p); }
  });
  return { discount, payable: r2(fare - discount) };
}
