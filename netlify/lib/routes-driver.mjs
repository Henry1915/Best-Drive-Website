// Driver App endpoints. Sign-in is Driver ID + password (spec section 2); the Driver ID alone is never enough.
import { store, listJSON } from "./store.mjs";
import { json, readJson, HttpError, bad, forbidden, notFound, conflict, nowIso, sortableId, normalizePhone, str, cfg, hmac, todayStr, addDays, daysBetween } from "./util.mjs";
import { docStatuses } from "./ops.mjs";
import { signToken, cookieHeader, TTL, hashPassword, verifyPassword } from "./auth.mjs";
import { requestOtp, verifyOtp, notify, audit, sniffMime, faceCompare, paystackInit } from "./services.mjs";
import { encrypt, decrypt } from "./crypto.mjs";
import { withLock } from "./lock.mjs";
import { pushToDriver } from "./push.mjs";
import { commissionBalance, redeemPromoFinal, saveCommission } from "./money.mjs";
import { currentDriver, km, num, r2, estimateFare, commissionRate, faceGate, faceRequired, hasActiveTrip, pricing, fees } from "./common.mjs";

const ID = v => String(v || "").trim().toUpperCase();
export function checkPasswordPolicy(pw) {
  pw = String(pw || "");
  if (pw.length < 8 || !/[a-z]/.test(pw) || !/[A-Z]/.test(pw) || !/\d/.test(pw) || !/[^A-Za-z0-9]/.test(pw))
    throw bad("Password needs at least 8 characters, with an uppercase letter, a lowercase letter, a number and a special character.");
}
const sessionRes = (body, token) => { const r = json({ token, ...body }); r.headers.append("set-cookie", cookieHeader("user", token)); return r; };
const FACE_MAX_ATTEMPTS = () => Number(cfg("FACE_MAX_ATTEMPTS", 3));

// ---------- trip state changes, shared by the live endpoints and the offline sync ----------
async function once(eventId, fn) {
  const s = await store();
  if (eventId) { const prev = await s.getJSON(`event/${eventId}`); if (prev) return { ...prev, duplicate: true }; }
  let result;
  try { result = { ok: true, ...(await fn()) }; } catch (e) { if (!(e instanceof HttpError)) throw e; result = { ok: false, status: e.status, error: e.message, code: e.extra?.code }; }
  if (eventId) await s.setJSON(`event/${eventId}`, { ...result, at: nowIso() });
  return result;
}
async function tripAction(d0, id, action, body) {
  return withLock(`trip:${id}`, () => withLock(`driver:${d0.driverId}`, () => tripActionLocked(d0.driverId, id, action, body)));
}
async function tripActionLocked(driverId, id, action, body) {
  const s = await store();
  const d = await s.getJSON(`driver/${driverId}`);          // read again under the lock so nothing written meanwhile is lost
  const t = await s.getJSON(`trip/${id}`); if (!t) throw notFound("Trip not found");
  const from = { accept: "requested", arrive: "assigned", start: "arrived", complete: "started" }[action];
  if (!from) throw notFound();
  if (t.status !== from) throw conflict(`This trip is ${t.status}`);
  const at = body.at && !isNaN(Date.parse(body.at)) ? new Date(body.at).toISOString() : nowIso();   // offline events keep the time they happened
  if (action === "accept") {
    if (d.status !== "active") throw forbidden("Your account is not active");
    if (!d.online) throw conflict("Go online first");
    if (faceGate(d)) throw new HttpError(403, "A face check is needed before you can take new trips.", { code: "face_check_required" });
    if (await hasActiveTrip(d.driverId)) throw conflict("Finish your current trip first");
    const bal = await commissionBalance(d.driverId);
    if (bal.blocked) throw new HttpError(403, bal.message, { code: "commission_limit" });
    const app = await s.getJSON(`app/${d.appId}`);
    t.driverId = d.driverId; t.driver = { driverId: d.driverId, name: d.name, vehicle: { type: d.vehicleType, model: app?.data?.vehicle?.model || null, colour: app?.data?.vehicle?.colour || null, registration: app?.data?.vehicle?.registration || null } };
    t.status = "assigned"; t.assignedAt = at;
    await notify(t.passengerId, "Driver assigned", `${d.name.split(" ")[0]} is on the way in a ${app?.data?.vehicle?.colour || ""} ${app?.data?.vehicle?.model || t.type}.`.replace(/\s+/g, " "));
  } else {
    if (t.driverId !== d.driverId) throw forbidden();
    if (action === "arrive") { t.status = "arrived"; t.arrivedAt = at; await notify(t.passengerId, "Driver arrived", "Your driver has arrived at the pickup point."); }
    if (action === "start") { t.status = "started"; t.startedAt = at; }
    if (action === "complete") {
      if (t.parcel) {     // proof of delivery: the receiver gives the driver the 4-digit code the sender holds
        if ((t.parcel.codeTries || 0) >= 5) throw forbidden("Too many wrong codes. Contact Best Ride support to complete this delivery.");
        if (String(body.deliveryCode || "").trim() !== t.parcel.code) { t.parcel.codeTries = (t.parcel.codeTries || 0) + 1; await s.setJSON(`trip/${t.id}`, t); throw new HttpError(400, "That delivery code is not right. Ask the receiver for the 4-digit code.", { code: "delivery_code" }); }
        t.parcel.deliveredAt = at;
      }
      const dist = num(body.distanceKm) ?? t.distanceKm ?? null;
      const computed = await estimateFare(t.type, dist);
      const fare = computed != null && t.parcel ? r2(computed + (await fees()).parcelSurchargeGhs) : (computed ?? num(body.fare));          // with pricing configured the server decides the fare
      if (fare == null || fare < 0) throw bad("The final fare is needed. Pricing is not configured, so send it with the request.");
      t.status = "completed"; t.completedAt = at; t.fare = fare; if (dist != null) t.distanceKm = Math.round(dist * 10) / 10;
      t.payment = { method: t.payment?.method || "cash", status: "due_to_driver", amountGhs: fare };   // amount the driver collects (reduced below if a promo applies)
      d.lastWorkedAt = at;
      const rate = await commissionRate();
      t.commission = r2(fare * rate);
      const promo = await redeemPromoFinal(t, fare);          // Best Ride funds the discount: the driver collects less cash and the difference is credited against commission
      t.payment = { ...t.payment, amountGhs: promo.payable, promoDiscountGhs: promo.discount };
      await saveCommission({ tripId: t.id, driverId: d.driverId, fare, rate, grossCommissionGhs: t.commission, promoCreditGhs: promo.discount, amountGhs: r2(t.commission - promo.discount), status: "due", at });
      await notify(t.passengerId, "Trip completed", `Trip completed. Fare: GHS ${fare.toFixed(2)}. Thank you for riding with Best Ride.`);
    }
  }
  t.events.push({ at, status: t.status, recordedAt: nowIso() });
  await s.setJSON(`trip/${t.id}`, t);
  d.lastOnlineAt = nowIso(); await s.setJSON(`driver/${d.driverId}`, d);
  return { trip: driverTripView(t) };
}
// What a driver may see. Before acceptance: no passenger details at all. After: first name only.
function driverTripView(t, forOpen = false) {
  const v = { id: t.id, type: t.type, status: t.status, pickup: t.pickup, destination: t.destination, pickupCoords: t.pickupCoords || null, destCoords: t.destCoords || null,
    distanceKm: t.distanceKm ?? null, estimatedFare: t.estimatedFare ?? null, fare: t.fare ?? null, commission: t.commission ?? null, promoCode: t.promo?.code || null, createdAt: t.createdAt, startedAt: t.startedAt || null, completedAt: t.completedAt || null };
  if (!forOpen && t.driverId) { v.passengerName = (t.passengerName || "Passenger").split(" ")[0]; v.payment = t.payment || null; if (t.parcel) v.parcel = { item: t.parcel.item, receiverName: t.parcel.receiverName, receiverPhone: t.parcel.receiverPhone, note: t.parcel.note }; }
  return v;
}

export const routes = [
  // ---------- sign in ----------
  ["POST", "/driver-auth/code", async ({ req }) => {          // first-time activation and forgot password both send a code to the phone on file
    const b = await readJson(req); const s = await store();
    const id = ID(b.driverId), d = await s.getJSON(`driver/${id}`);
    const purpose = b.purpose === "reset" ? "reset" : "activate";
    let dev = null;
    if (d && ((purpose === "activate" && !d.passwordHash) || (purpose === "reset" && d.passwordHash))) dev = await requestOtp(d.phone, "driverpw");
    return json({ sent: true, message: "If this Driver ID can use that option, a code was sent to the phone number registered with it.", ...(dev ? { devCode: dev } : {}) });
  }],
  ["POST", "/driver-auth/set-password", async ({ req }) => {
    const b = await readJson(req); const s = await store();
    const id = ID(b.driverId), d = await s.getJSON(`driver/${id}`);
    if (!d) throw bad("That code does not match.");
    checkPasswordPolicy(b.password);
    if ((await verifyOtp(d.phone, b.code)) !== "driverpw") throw bad("That code does not match.");
    d.passwordHash = hashPassword(b.password); d.passwordSetAt = nowIso(); await s.setJSON(`driver/${d.driverId}`, d);
    await audit(`driver:${d.driverId}`, "driver.password.set", d.driverId);
    const token = signToken({ kind: "user", sub: d.userId }, TTL.user);
    return sessionRes({ driver: { driverId: d.driverId, name: d.name } }, token);
  }],
  ["POST", "/driver-auth/login", async ({ req }) => {
    const b = await readJson(req); const s = await store();
    const id = ID(b.driverId); if (!id || !b.password) throw bad("Enter your Driver ID and password");
    const lockKey = `lock/${hmac("driver:" + id)}`, lock = (await s.getJSON(lockKey)) || { fails: 0 };
    if (lock.until && lock.until > Date.now()) throw new HttpError(429, "Too many attempts. Try again in a few minutes or reset your password.");
    const d = await s.getJSON(`driver/${id}`);
    if (d && !d.passwordHash) throw new HttpError(409, "Create your password first.", { code: "activation_required" });
    if (!d || !verifyPassword(String(b.password), d.passwordHash)) {
      lock.fails++; if (lock.fails >= 5) { lock.until = Date.now() + 15 * 60_000; lock.fails = 0; }
      await s.setJSON(lockKey, lock); await audit(`login:${id}`, "driver.login.failed", id);
      throw new HttpError(401, "Driver ID or password is not right.");
    }
    await s.setJSON(lockKey, { fails: 0 });
    const token = signToken({ kind: "user", sub: d.userId }, TTL.user);
    return sessionRes({ driver: { driverId: d.driverId, name: d.name, status: d.status } }, token);
  }],

  // ---------- face verification (spec section 4) ----------
  ["POST", "/driver/face-check", async ({ req }) => {
    const { d } = await currentDriver(req); const s = await store();
    if (d.status !== "active") throw forbidden("Account is not active");
    if (d.face?.status === "manual_review") throw conflict("Your photo is waiting for a manual review by Best Ride. Contact support if this takes too long.");
    let form; try { form = await req.formData(); } catch { throw bad("Send the photo as multipart form data"); }
    const file = form.get("image");
    if (!file || typeof file === "string") throw bad("Take a photo first");
    if (file.size > 4 * 1024 * 1024) throw new HttpError(413, "That photo is larger than 4 MB");
    const buf = Buffer.from(await file.arrayBuffer());
    if (!["image/jpeg", "image/png", "image/webp"].includes(sniffMime(buf))) throw bad("Only JPG, PNG or WebP photos are accepted");
    const app = await s.getJSON(`app/${d.appId}`); const ref = app?.docs?.selfie?.[0];
    const refBuf = ref ? decrypt(await s.getBytes(ref.key)) : null;
    const cmp = refBuf ? await faceCompare(buf, refBuf) : { match: false, method: "no-reference" };
    const checkId = sortableId("FACE"); const key = `face/${d.driverId}/${checkId}`;
    await s.setBytes(key, encrypt(buf));
    d.faceFails = cmp.match ? 0 : (d.faceFails || 0) + 1;
    const status = cmp.match ? "verified" : d.faceFails >= FACE_MAX_ATTEMPTS() ? "manual_review" : "failed";
    d.face = { checkId, at: nowIso(), status, method: cmp.method, score: cmp.score ?? null, used: false, key };
    if (status === "verified") { d.faceBlocked = false; if (d.online) { d.onlineMs = 0; d.face.used = true; } }
    else if (d.online) d.faceBlocked = true;          // no new trips until resolved; an active trip can still finish
    const old = (await s.list(`face/${d.driverId}/`)).slice(0, -5); for (const k of old) await s.del(k);
    await s.setJSON(`driver/${d.driverId}`, d);
    await audit(`driver:${d.driverId}`, `face.${status}`, d.driverId, { method: cmp.method, checkId });
    if (status === "manual_review") await notify(d.userId, "Face check", "We could not match your photo. It has been sent to Best Ride for a manual review.");
    return json({ status, checkId, method: cmp.method, attemptsLeft: Math.max(0, FACE_MAX_ATTEMPTS() - (d.faceFails || 0)),
      message: status === "verified" ? "Face check passed." : cmp.reason === "no_face" ? "We could not see a clear face. Face the camera in good light and retry." : status === "manual_review" ? "Your photo was sent for manual review." : "We could not match your face. Retry in good light, facing the camera." });
  }],

  // ---------- online status ----------
  ["POST", "/driver/status", async ({ req }) => {
    const { d: d0 } = await currentDriver(req); const b = await readJson(req);
    return withLock(`driver:${d0.driverId}`, async () => {
    const s = await store(); const d = await s.getJSON(`driver/${d0.driverId}`);
    if (d.status !== "active") throw new HttpError(403, "Your account is deactivated. Reactivate it on the Best Ride website.", { code: "deactivated" });
    const now = Date.now();
    if (b.online) {
      if (!d.online && cfg("BLOCK_EXPIRED_LICENCE", "true") !== "false") {      // an expired licence means no new shifts, until staff update it
        const bad1 = (await docStatuses(d, s)).find(x => x.daysLeft < 0); if (bad1) throw new HttpError(403, `Your ${bad1.label.toLowerCase()} expired on ${bad1.expiry}. Contact Best Ride support to update it before you go online.`, { code: "licence_expired" });
      }
      if (!d.online) {                                       // the driver deliberately taps Go Online: a fresh face check is required every time
        if (faceRequired()) {
          const f = d.face;
          if (!f || f.status !== "verified" || f.used || now - Date.parse(f.at) > 10 * 60_000)
            throw new HttpError(403, "Complete the face check to go online.", { code: "face_check_required" });
          f.used = true;
        }
        d.online = true; d.onlineMs = 0; d.faceBlocked = false; d.onlineSince = nowIso();
      } else d.onlineMs = (d.onlineMs || 0) + Math.min(now - (d.lastBeatAt || now), 180_000);    // only online time counts toward the 5 hours
      d.lastBeatAt = now; d.lastOnlineAt = nowIso();
      if (num(b.lat) !== null && num(b.lng) !== null) d.location = { lat: num(b.lat), lng: num(b.lng), at: nowIso() };
    } else {
      if (await hasActiveTrip(d.driverId)) throw conflict("Finish your current trip before going offline.");
      d.online = false; d.lastBeatAt = null;
    }
    await s.setJSON(`driver/${d.driverId}`, d);
    const gate = faceGate(d);
    return json({ online: !!d.online, faceDue: !!gate, onlineMs: d.onlineMs || 0, faceIntervalHours: Number(cfg("FACE_INTERVAL_HOURS", 5)) });
    });
  }],
  ["POST", "/driver/location", async ({ req }) => {
    const { d } = await currentDriver(req); const s = await store(); const b = await readJson(req);
    if (num(b.lat) === null || num(b.lng) === null) throw bad("Send lat and lng");
    return withLock(`driver:${d.driverId}`, async () => { const f = await s.getJSON(`driver/${d.driverId}`); f.location = { lat: num(b.lat), lng: num(b.lng), at: nowIso() }; await s.setJSON(`driver/${d.driverId}`, f); return json({ ok: true }); });
  }],

  // ---------- ride requests and trips (spec sections 3 and 5) ----------
  ["GET", "/driver/trips/open", async ({ req }) => {
    const { d } = await currentDriver(req);
    if (d.status !== "active" || !d.online) return json({ trips: [] });
    if (faceGate(d)) throw new HttpError(403, "A face check is needed before new requests.", { code: "face_check_required" });
    if (await hasActiveTrip(d.driverId)) return json({ trips: [] });
    const bal = await commissionBalance(d.driverId);
    if (bal.blocked) return json({ trips: [], blocked: { code: "commission_limit", message: bal.message, due: bal.due } });
    await (await import("./routes-passenger.mjs")).releaseDueScheduled();
    const all = await listJSON("trip/", { limit: 100 });
    const mine = all.filter(t => t.status === "requested" && t.type === d.vehicleType && !(t.declinedBy || []).includes(d.driverId));
    const eligible = await matchFilter(d, mine);
    const trips = eligible.map(t => {
      const v = driverTripView(t, true);
      if (d.location && t.pickupCoords && !stale(d.location.at, 120)) v.pickupDistanceKm = km(d.location.lat, d.location.lng, t.pickupCoords.lat, t.pickupCoords.lng);
      return v;
    });
    return json({ trips });
  }],
  ["GET", "/driver/trips/active", async ({ req }) => {
    const { d } = await currentDriver(req);
    const all = await listJSON("trip/", { limit: 200 });
    const t = all.find(x => x.driverId === d.driverId && ["assigned", "arrived", "started"].includes(x.status));
    const recentCancel = all.find(x => x.driverId === d.driverId && x.status === "cancelled" && Date.now() - Date.parse(x.cancelledAt || 0) < 5 * 60_000 && !x.driverSawCancel);
    return json({ trip: t ? driverTripView(t) : null, cancelled: recentCancel ? driverTripView(recentCancel) : null });
  }],
  ["POST", "/driver/trips/:id/ack-cancel", async ({ req, params }) => {
    const { d } = await currentDriver(req); const s = await store(); const t = await s.getJSON(`trip/${params.id}`);
    if (t && t.driverId === d.driverId) { t.driverSawCancel = true; await s.setJSON(`trip/${t.id}`, t); } return json({ ok: true });
  }],
  ["POST", "/driver/trips/:id/decline", async ({ req, params }) => {
    const { d } = await currentDriver(req); const s = await store();
    return withLock(`trip:${params.id}`, async () => {
      const t = await s.getJSON(`trip/${params.id}`); if (!t || t.status !== "requested") throw notFound();
      t.declinedBy = [...new Set([...(t.declinedBy || []), d.driverId])]; await s.setJSON(`trip/${t.id}`, t); return json({ ok: true });
    });
  }],
  ["POST", "/driver/trips/:id/:action", async ({ req, params }) => {
    const { d } = await currentDriver(req); const b = await readJson(req);
    if (!["accept", "arrive", "start", "complete"].includes(params.action)) throw notFound();
    const r = await once(b.eventId, () => tripAction(d, params.id, params.action, b));
    if (!r.ok) throw new HttpError(r.status, r.error, { code: r.code });
    return json(r);
  }],
  ["POST", "/driver/sync", async ({ req }) => {               // offline queue: events are applied in order and are safe to send twice
    const { d } = await currentDriver(req); const b = await readJson(req, 500_000);
    const events = Array.isArray(b.events) ? b.events.slice(0, 50) : [];
    const results = [];
    for (const e of events) {
      if (!e.eventId || !["arrive", "start", "complete"].includes(e.type)) { results.push({ eventId: e.eventId || null, ok: false, status: 400, error: "Bad event" }); continue; }
      const fresh = await (await store()).getJSON(`driver/${d.driverId}`);
      const r = await once(e.eventId, () => tripAction(fresh, e.tripId, e.type, e));
      results.push({ eventId: e.eventId, ok: r.ok, duplicate: !!r.duplicate, status: r.status, error: r.error, trip: r.trip });
    }
    return json({ results, serverTime: nowIso() });
  }],
  ["GET", "/driver/trips", async ({ req }) => {
    const { d } = await currentDriver(req);
    const all = await listJSON("trip/", { limit: 400 });
    return json({ trips: all.filter(t => t.driverId === d.driverId).slice(0, 50).map(t => driverTripView(t)) });
  }],
  ["POST", "/trips/:id/heartbeat", async ({ req, params }) => {   // sent during a trip; silence raises a control-centre alert with the last known place and time
    const { d } = await currentDriver(req); const s = await store(); const b = await readJson(req);
    return withLock(`trip:${params.id}`, async () => {                 // a heartbeat must never write back an older trip status over a newer one
      const t = await s.getJSON(`trip/${params.id}`);
      if (!t || t.driverId !== d.driverId) throw notFound();
      t.lastHeartbeat = { at: nowIso(), lat: num(b.lat), lng: num(b.lng) };
      if (num(b.lat) !== null) await withLock(`driver:${d.driverId}`, async () => { const f = await s.getJSON(`driver/${d.driverId}`); f.location = { lat: num(b.lat), lng: num(b.lng), at: nowIso() }; await s.setJSON(`driver/${d.driverId}`, f); });
      await s.setJSON(`trip/${t.id}`, t); return json({ ok: true });
    });
  }],

  // ---------- earnings, commission, profile (spec sections 3, 6) ----------
  ["GET", "/driver/earnings", async ({ req, url }) => {
    const { d } = await currentDriver(req);
    const period = ["today", "week", "month"].includes(url.searchParams.get("period")) ? url.searchParams.get("period") : "today";
    const span = { today: 1, week: 7, month: 30 }[period], today = todayStr();
    const from = addDays(today, -(span - 1)), prevFrom = addDays(from, -span);
    const mine = (await listJSON("trip/", { limit: 1500 })).filter(t => t.driverId === d.driverId && t.status === "completed");
    const day = t => t.completedAt.slice(0, 10);
    const net = l => r2(l.reduce((a, t) => a + (t.fare || 0) + (t.bonus || 0) - (t.commission || 0), 0));
    const cur = mine.filter(t => day(t) >= from), prev = mine.filter(t => day(t) >= prevFrom && day(t) < from);
    const comm = await listJSON("commission/", { limit: 2000 });
    const status = x => comm.find(c => c.tripId === x.id)?.status || "none";
    return json({ period, from, rides: cur.length, distanceKm: Math.round(cur.reduce((a, t) => a + (t.distanceKm || 0), 0) * 10) / 10,
      fares: r2(cur.reduce((a, t) => a + (t.fare || 0), 0)), bonuses: r2(cur.reduce((a, t) => a + (t.bonus || 0), 0)), commission: r2(cur.reduce((a, t) => a + (t.commission || 0), 0)), net: net(cur),
      commissionPaid: r2(cur.filter(t => ["paid", "exception"].includes(status(t))).reduce((a, t) => a + (t.commission || 0), 0)),
      commissionDue: r2(cur.filter(t => status(t) === "due").reduce((a, t) => a + (t.commission || 0), 0)),
      changePct: net(prev) > 0 ? Math.round((net(cur) - net(prev)) / net(prev) * 100) : null,
      series: [4, 3, 2, 1, 0].map(i => net(mine.filter(t => day(t) === addDays(today, -i)))), commissionRate: await commissionRate() });
  }],
  ["GET", "/driver/commission", async ({ req }) => {
    const { d } = await currentDriver(req);
    const mine = (await listJSON("commission/", { limit: 2000 })).filter(c => c.driverId === d.driverId);
    const due = mine.filter(c => c.status === "due");
    return json({ rate: await commissionRate(), dueTotal: r2(due.reduce((a, c) => a + c.amountGhs, 0)), due: due.map(c => ({ tripId: c.tripId, fare: c.fare, amountGhs: c.amountGhs, at: c.at })),
      history: mine.filter(c => c.status !== "due").sort((a, b) => (b.paidAt || b.at) > (a.paidAt || a.at) ? 1 : -1).slice(0, 50).map(c => ({ tripId: c.tripId, amountGhs: c.amountGhs, status: c.status === "paid" ? "confirmed" : c.status, paidAt: c.paidAt || null, reference: c.reference || null, reason: c.exceptionReason || null })) });
  }],
  ["POST", "/driver/commission/checkout", async ({ req, url }) => {
    const { u, d } = await currentDriver(req); const s = await store();
    const due = (await listJSON("commission/", { limit: 2000 })).filter(c => c.driverId === d.driverId && c.status === "due");
    if (!due.length) throw conflict("No commission is due");
    const total = r2(due.reduce((a, c) => a + c.amountGhs, 0)), reference = sortableId("COMM");
    const email = d.email || `${u.phone.replace("+", "")}@${cfg("PAYMENT_EMAIL_DOMAIN", "pay.bestride.example")}`;
    const init = await paystackInit({ email, amountGhs: total, reference, callbackUrl: cfg("APP_URL", url.origin), metadata: { purpose: "commission", driverId: d.driverId } });
    const pay = { reference, driverId: d.driverId, userId: u.id, amountGhs: total, status: "initiated", createdAt: nowIso(), purpose: "commission", tripIds: due.map(c => c.tripId) };
    await s.setJSON(`payment/${reference}`, pay); await s.setJSON(`paymentByDriver/${d.driverId}/${reference}`, pay);
    return json({ reference, authorizationUrl: init.authorization_url, amountGhs: total });
  }],
  ["GET", "/driver/profile", async ({ req }) => {
    const { u, d } = await currentDriver(req); const s = await store();
    const a = await s.getJSON(`app/${d.appId}`); const data = a?.data || {};
    const rated = (await listJSON("trip/", { limit: 1500 })).filter(t => t.driverId === d.driverId && t.rating?.stars);
    const rating = { count: rated.length, average: rated.length ? Math.round(rated.reduce((a, t) => a + t.rating.stars, 0) / rated.length * 10) / 10 : null };
    return json({ driverId: d.driverId, status: d.status, phone: u.phone, rating, personal: data.personal, licence: { number: data.licence?.number, class: data.licence?.class, expiry: data.licence?.expiry, daysLeft: data.licence?.expiry ? daysBetween(todayStr(), data.licence.expiry) : null }, expiring: (await docStatuses(d, s)).filter(x => x.daysLeft <= 30).sort((a, b) => a.daysLeft - b.daysLeft),
      vehicle: data.vehicle, emergency: data.emergency, documents: Object.entries(a?.docs || {}).map(([k, v]) => ({ type: k, count: v.length })),
      verification: { application: a?.status || null, face: d.face?.status || "none", faceCheckedAt: d.face?.at || null } });
  }],
  ["GET", "/driver/photo", async ({ req }) => {
    const { d } = await currentDriver(req); const s = await store();
    const a = await s.getJSON(`app/${d.appId}`); const f = a?.docs?.selfie?.[0];
    const enc = f && await s.getBytes(f.key); if (!enc) throw notFound();
    return new Response(decrypt(enc), { headers: { "content-type": f.mime, "cache-control": "private, max-age=300", "x-content-type-options": "nosniff" } });
  }],
];
// Nearest-first matching: the closest online driver is offered a ride first, and every MATCH_SECONDS (default 20) the offer widens
// to the next closest. MATCH_SECONDS=0 shows every request to every driver of that vehicle type.
async function matchFilter(d, trips) {
  const secs = Number(cfg("MATCH_SECONDS", 20)); if (!secs || !trips.length) return trips;
  const drivers = (await listJSON("driver/", { limit: 1000 })).filter(x => x.online && x.status === "active" && !x.faceBlocked);
  return trips.filter(t => {
    const pool = drivers.filter(x => x.vehicleType === t.type && !(t.declinedBy || []).includes(x.driverId));
    const dist = x => x.location && t.pickupCoords && !stale(x.location.at, 120) ? km(x.location.lat, x.location.lng, t.pickupCoords.lat, t.pickupCoords.lng) : Infinity;
    pool.sort((a, b) => dist(a) - dist(b) || (a.driverId < b.driverId ? -1 : 1));
    const allowed = 1 + Math.floor((Date.now() - Date.parse(t.releasedAt || t.createdAt)) / (secs * 1000));
    const rank = pool.findIndex(x => x.driverId === d.driverId);
    return rank >= 0 && rank < allowed;
  });
}
const stale = (at, secs) => !at || Date.now() - Date.parse(at) > secs * 1000;
