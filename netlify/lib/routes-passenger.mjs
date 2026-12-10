// Passenger App and website passenger access. Same endpoints for both, so there is one booking system.
import crypto from "node:crypto";
import { store, listJSON } from "./store.mjs";
import { json, readJson, HttpError, bad, notFound, conflict, nowIso, sortableId, str, cfg } from "./util.mjs";
import { geocode, reverseGeocode, routeDistance, audit, notify, raiseEmergency } from "./services.mjs";
import { currentUser, km, num, estimateFare, pricing, stale, r2, fees } from "./common.mjs";
import { withLock } from "./lock.mjs";
import { previewPromo, reservePromo, releasePromo, discountFor } from "./money.mjs";
import { pushToDriver } from "./push.mjs";

const TYPES = ["Car", "Okada", "Moto"];
const coords = b => [b.pickupLat, b.pickupLng, b.destLat, b.destLng].map(num);
const hasCoords = c => c.every(x => x !== null);
const ACTIVE = ["requested", "assigned", "arrived", "started"];
const MAX_SCHEDULED = 3, DISPATCH_LEAD_MIN = 10;      // a scheduled ride is offered to drivers 10 minutes before the pickup time

// What a passenger may see: enough to identify the ride, nothing more (spec section 6).
async function passengerView(t) {
  const s = await store();
  const v = { id: t.id, status: t.status, type: t.type, pickup: t.pickup, destination: t.destination, pickupCoords: t.pickupCoords || null, destCoords: t.destCoords || null,
    distanceKm: t.distanceKm ?? null, estimatedFare: t.estimatedFare ?? null, fare: t.fare ?? null, fareIsEstimate: t.status !== "completed",
    payment: t.payment || { method: "cash", status: "pending" }, createdAt: t.createdAt, events: (t.events || []).map(e => ({ at: e.at, status: e.status })), rating: t.rating || null, driver: null, driverLocation: null,
    promo: t.promo ? { code: t.promo.code, discountGhs: t.promo.discountGhs ?? null } : null, payableGhs: t.status === "completed" ? (t.payment?.amountGhs ?? t.fare ?? null) : null,
    parcel: t.parcel ? { item: t.parcel.item, receiverName: t.parcel.receiverName, receiverPhone: t.parcel.receiverPhone, note: t.parcel.note, code: t.parcel.code, delivered: t.status === "completed" } : null, scheduledFor: t.scheduledFor || null, cancellationFee: t.status === "cancelled" ? (t.cancellationFeeGhs || null) : (["assigned", "arrived"].includes(t.status) ? ((await fees()).cancelFeeGhs || null) : null), canCancel: ["scheduled", "requested", "assigned", "arrived"].includes(t.status) };
  if (t.driverId && ["assigned", "arrived", "started", "completed"].includes(t.status)) {
    const d = await s.getJSON(`driver/${t.driverId}`);
    v.driver = { firstName: t.driver?.name?.split(" ")[0] || "Driver", vehicle: t.driver?.vehicle || null, contact: cfg("ALLOW_DRIVER_CALL", "false") === "true" ? d?.phone || null : null };
    if (d?.location && ["assigned", "arrived", "started"].includes(t.status))
      v.driverLocation = { lat: d.location.lat, lng: d.location.lng, at: d.location.at, stale: stale(d.location.at, 45) };   // the app must not present a stale position as live
  }
  return v;
}

// Share a trip: a link that shows only the first name, vehicle and live position, and stops working an hour after the trip ends.
async function sharedView(tok) {
  const s = await store(); const sh = await s.getJSON(`share/${tok}`); if (!sh) throw notFound();
  const t = await s.getJSON(`trip/${sh.tripId}`); if (!t) throw notFound();
  const over = ["completed", "cancelled"].includes(t.status);
  if (over && Date.now() - Date.parse(t.completedAt || t.cancelledAt || t.createdAt) > 3600_000) throw notFound();
  const v = await passengerView(t);
  return { status: v.status, type: v.type, pickup: v.pickup, destination: v.destination, pickupCoords: v.pickupCoords, destCoords: v.destCoords, driver: v.driver && { firstName: v.driver.firstName, vehicle: v.driver.vehicle }, driverLocation: over ? null : v.driverLocation, updatedAt: nowIso() };
}

export const routes = [
  ["POST", "/trips/:id/share", async ({ req, params, url }) => {
    const u = await currentUser(req); const s = await store(); const t = await s.getJSON(`trip/${params.id}`);
    if (!t || t.passengerId !== u.id) throw notFound();
    if (!ACTIVE.includes(t.status)) throw conflict("Only a trip in progress can be shared");
    const tok = t.shareToken || crypto.randomBytes(18).toString("base64url");
    if (!t.shareToken) { t.shareToken = tok; await s.setJSON(`trip/${t.id}`, t); await s.setJSON(`share/${tok}`, { tripId: t.id, at: nowIso() }); }
    return json({ token: tok, url: `${cfg("APP_URL", url.origin)}/track.html?t=${tok}` });
  }],
  ["GET", "/track/:token", async ({ params }) => json({ trip: await sharedView(params.token) })],
  ["GET", "/config", async () => json({
    emergencyContact: cfg("EMERGENCY_CONTACT", ""), supportPhone: cfg("SUPPORT_PHONE", ""), paymentMethods: cfg("PAYMENT_METHODS", "cash").split(",").map(x => x.trim()).filter(Boolean),
    vehicleTypes: TYPES, geocoding: cfg("GEOCODER", "nominatim") !== "off", pricingConfigured: !!(await pricing()), tileUrl: cfg("MAP_TILE_URL", "https://tile.openstreetmap.org/{z}/{x}/{y}.png"),
    tileAttribution: cfg("MAP_TILE_ATTRIBUTION", "© OpenStreetMap contributors"), faceIntervalHours: Number(cfg("FACE_INTERVAL_HOURS", 5)), mapCenter: { lat: Number(cfg("MAP_CENTER_LAT", 7.34)), lng: Number(cfg("MAP_CENTER_LNG", -2.33)) } })],
  ["PATCH", "/me/profile", async ({ req }) => {
    const u = await currentUser(req); const s = await store(); const b = await readJson(req);
    if (b.name !== undefined) u.name = str(b.name, "Name", { max: 120 });
    if (b.email !== undefined) { const e = String(b.email).trim(); if (e && !/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(e)) throw bad("Enter a valid email address"); u.email = e; }
    if (b.places !== undefined) {                       // saved places such as Home and Work
      if (!Array.isArray(b.places) || b.places.length > 6) throw bad("You can save up to 6 places");
      u.places = b.places.map(p => { const lat = num(p.lat), lng = num(p.lng); if (lat === null || lng === null) throw bad("Pick a place from the search results"); return { name: str(p.name, "Place name", { max: 30 }), label: str(p.label, "Place", { max: 200 }), lat, lng }; });
    }
    await s.setJSON(`user/${u.id}`, u); return json({ user: { id: u.id, phone: u.phone, name: u.name || null, email: u.email || null, places: u.places || [] } });
  }],
  ["GET", "/geocode", async ({ req, url }) => {
    await currentUser(req); const q = (url.searchParams.get("q") || "").trim();
    if (q.length < 3) return json({ results: [] });
    return json({ results: await geocode(q) });
  }],
  ["GET", "/reverse", async ({ req, url }) => {
    await currentUser(req); const lat = num(url.searchParams.get("lat")), lng = num(url.searchParams.get("lng"));
    if (lat === null || lng === null) throw bad("Send lat and lng");
    return json({ label: await reverseGeocode(lat, lng) });
  }],
  ["POST", "/trips/estimate", async ({ req }) => {
    const u = await currentUser(req); const b = await readJson(req); const c = coords(b);
    if (!hasCoords(c)) throw bad("Choose a pickup and a destination on the map or from the search results");
    const straight = km(...c); const route = await routeDistance(...c, straight); const rules = await pricing();
    const drivers = (await listJSON("driver/", { limit: 5000, newestFirst: false })).filter(d => d.status === "active" && d.online && !stale(d.lastOnlineAt, 150));
    let promoMsg = null;
    const options = await Promise.all(TYPES.map(async type => {
      const base = await estimateFare(type, route.distanceKm, rules), estimatedFare = base != null && type === "Moto" ? r2(base + (await fees()).parcelSurchargeGhs) : base, o = { type, available: drivers.filter(d => d.vehicleType === type).length, estimatedFare };
      if (b.promo) { try { const pr = await previewPromo(b.promo, { userId: u.id, type, fare: estimatedFare }); o.discountGhs = pr.discountGhs; o.payableGhs = estimatedFare == null ? null : r2(estimatedFare - pr.discountGhs); o.promoOk = true; } catch (e) { o.promoOk = false; promoMsg = promoMsg || e.message; } }
      return o;
    }));
    return json({ distanceKm: route.distanceKm, durationMin: route.durationMin, distanceMethod: route.method, pricingConfigured: !!rules, options,
      ...(b.promo ? { promo: { code: String(b.promo).trim().toUpperCase(), valid: options.some(o => o.promoOk), message: options.some(o => o.promoOk) ? null : promoMsg } } : {}),
      note: "Fares are estimates and can change." });
  }],
  ["POST", "/trips", async ({ req }) => {
    const u = await currentUser(req); const s = await store(); const b = await readJson(req);
    if (!u.roles.includes("passenger")) { u.roles.push("passenger"); await s.setJSON(`user/${u.id}`, u); }
    const mine = await myTrips(u.id, 10);
    if (!b.scheduledFor && mine.some(t => ACTIVE.includes(t.status))) throw conflict("You already have a trip in progress");
    const methods = cfg("PAYMENT_METHODS", "cash").split(",").map(x => x.trim());
    const t = { id: sortableId("TRIP"), passengerId: u.id, passengerName: u.name || null, passengerPhone: u.phone, pickup: str(b.pickup, "Pickup", { max: 200 }), destination: str(b.destination, "Destination", { max: 200 }),
      type: TYPES.includes(b.type) ? b.type : "Car", status: "requested", createdAt: nowIso(), events: [{ at: nowIso(), status: "requested" }],
      payment: { method: methods.includes(b.paymentMethod) ? b.paymentMethod : methods[0], status: "pending" } };
    if (t.type === "Moto") {   // Moto is the delivery service: a parcel goes from the pickup to a receiver at the destination
      const p = b.parcel || {};
      t.parcel = { item: str(p.item, "What is being sent", { max: 120 }), receiverName: str(p.receiverName, "Receiver name", { max: 80 }), receiverPhone: str(p.receiverPhone, "Receiver phone", { max: 20 }), note: p.note ? str(p.note, "Note", { max: 200 }) : null, code: String(crypto.randomInt(1000, 10000)), codeTries: 0 };   // the sender tells the receiver this code; the driver must enter it to complete
    }
    if (b.scheduledFor) {
      const at = Date.parse(b.scheduledFor), now = Date.now();
      if (!Number.isFinite(at) || at < now + 20 * 60_000) throw bad("Choose a pickup time at least 20 minutes from now");
      if (at > now + 7 * 86400_000) throw bad("You can schedule a ride up to 7 days ahead");
      if (mine.filter(x => x.status === "scheduled").length >= MAX_SCHEDULED) throw conflict(`You can have up to ${MAX_SCHEDULED} scheduled rides at a time`);
      t.status = "scheduled"; t.scheduledFor = new Date(at).toISOString(); t.events = [{ at: nowIso(), status: "scheduled" }];
    }
    const c = coords(b);
    if (hasCoords(c)) {
      t.pickupCoords = { lat: c[0], lng: c[1] }; t.destCoords = { lat: c[2], lng: c[3] };
      const route = await routeDistance(...c, km(...c)); t.distanceKm = route.distanceKm; t.estimatedFare = await estimateFare(t.type, t.distanceKm); if (t.estimatedFare != null && t.parcel) t.estimatedFare = r2(t.estimatedFare + (await fees()).parcelSurchargeGhs);
    }
    if (b.promo) t.promo = await reservePromo(b.promo, { userId: u.id, type: t.type, fare: t.estimatedFare });    // counts the use atomically; a bad code stops the booking with a clear message
    try { await s.setJSON(`trip/${t.id}`, t); await s.setJSON(`tripByPassenger/${u.id}/${t.id}`, t.id); }
    catch (e) { await releasePromo(t); throw e; }
    if (t.status === "requested") await alertNearbyDrivers(t);
    return json({ trip: await passengerView(t) }, 201);
  }],
  ["GET", "/trips/me", async ({ req }) => {
    const u = await currentUser(req); await releaseDueScheduled();
    return json({ trips: await Promise.all((await myTrips(u.id, 30)).map(passengerView)) });
  }],
  ["GET", "/trips/:id", async ({ req, params }) => {
    const u = await currentUser(req); const t = await (await store()).getJSON(`trip/${params.id}`);
    if (!t || t.passengerId !== u.id) throw notFound(); return json({ trip: await passengerView(t) });
  }],
  ["POST", "/trips/:id/cancel", async ({ req, params }) => {
    const u = await currentUser(req); const s = await store();
    return withLock(`trip:${params.id}`, async () => {       // cancelling and a driver accepting at the same instant: whichever gets the lock first wins, the other sees the new status
      const t = await s.getJSON(`trip/${params.id}`);
      if (!t || t.passengerId !== u.id) throw notFound();
      if (!["scheduled", "requested", "assigned", "arrived"].includes(t.status)) throw conflict(`A trip that is ${t.status} cannot be cancelled`);
      const fee = ["assigned", "arrived"].includes(t.status) ? (await fees()).cancelFeeGhs : 0;     // only once a driver is on the way
      if (fee > 0) { t.cancellationFeeGhs = fee; await audit(`user:${u.id}`, "trip.cancel_fee", t.id, { fee }); }
      t.status = "cancelled"; t.cancelledAt = nowIso(); t.cancelledBy = "passenger"; t.events.push({ at: nowIso(), status: "cancelled" });
      await releasePromo(t); await s.setJSON(`trip/${t.id}`, t);
      if (t.driverId) await notify((await s.getJSON(`driver/${t.driverId}`)).userId, "Trip cancelled", "The passenger cancelled this trip.");
      return json({ trip: await passengerView(t) });
    });
  }],
  ["POST", "/trips/:id/rate", async ({ req, params }) => {
    const u = await currentUser(req); const s = await store(); const b = await readJson(req);
    return withLock(`trip:${params.id}`, async () => {
      const t = await s.getJSON(`trip/${params.id}`);
      if (!t || t.passengerId !== u.id) throw notFound();
      if (t.status !== "completed") throw conflict("You can rate a trip after it is completed"); if (t.rating) throw conflict("You already rated this trip");
      const stars = Number(b.stars); if (!(stars >= 1 && stars <= 5 && Number.isInteger(stars))) throw bad("Choose 1 to 5 stars");
      t.rating = { stars, comment: String(b.comment || "").slice(0, 500), at: nowIso() }; await s.setJSON(`trip/${t.id}`, t); return json({ trip: await passengerView(t) });
    });
  }],
  ["POST", "/trips/:id/sos", async ({ req, params }) => {         // emergency entry point: raises an emergency report that the control centre sees first
    const u = await currentUser(req); const s = await store(); const b = await readJson(req); const t = await s.getJSON(`trip/${params.id}`);
    if (!t || t.passengerId !== u.id) throw notFound();
    const r = await raiseEmergency({ by: `user:${u.id}`, role: "passenger", contact: u.phone, trip: t, message: b.message, location: b.lat != null ? { lat: num(b.lat), lng: num(b.lng) } : null });
    return json({ report: { id: r.id }, emergencyContact: cfg("EMERGENCY_CONTACT", "") }, 201);
  }],
  ["POST", "/notifications/read", async ({ req }) => {
    const u = await currentUser(req); const s = await store();
    for (const n of await listJSON(`notification/${u.id}/`, { limit: 50 })) if (!n.read) { n.read = true; await s.setJSON(`notification/${u.id}/${n.id}`, n); }
    return json({ ok: true });
  }],
];
// Scheduled rides become normal requests DISPATCH_LEAD_MIN minutes before pickup. Safe to call often: each ride is released once, under its lock.
export async function releaseDueScheduled() {
  const s = await store(); let n = 0;
  for (const t0 of await listJSON("trip/", { limit: 300 })) {
    if (t0.status !== "scheduled" || Date.parse(t0.scheduledFor) - Date.now() > DISPATCH_LEAD_MIN * 60_000) continue;
    await withLock(`trip:${t0.id}`, async () => {
      const t = await s.getJSON(`trip/${t0.id}`); if (!t || t.status !== "scheduled") return;
      t.status = "requested"; t.releasedAt = nowIso(); t.events.push({ at: nowIso(), status: "requested" }); await s.setJSON(`trip/${t.id}`, t); n++;
      await notify(t.passengerId, "Finding your driver", "Your scheduled ride is coming up. We are looking for a driver now.");
      await alertNearbyDrivers(t);
    });
  }
  return n;
}
async function myTrips(userId, n) {
  const s = await store(); const keys = (await s.list(`tripByPassenger/${userId}/`)).reverse().slice(0, n);
  return (await Promise.all(keys.map(async k => s.getJSON(`trip/${await s.getJSON(k)}`)))).filter(Boolean);
}

// Push the new request to the closest online drivers of that vehicle type who can take it. The list on their screen still widens by MATCH_SECONDS.
async function alertNearbyDrivers(t) {
  try {
    const { commissionBalance } = await import("./money.mjs");
    const radius = Number(cfg("PUSH_RADIUS_KM", 10)), max = Number(cfg("PUSH_MAX_DRIVERS", 3));
    const ds = (await listJSON("driver/", { limit: 2000, newestFirst: false })).filter(d => d.online && d.status === "active" && !d.faceBlocked && d.vehicleType === t.type && !stale(d.lastOnlineAt, 150));
    const ranked = ds.map(d => ({ d, k: d.location && t.pickupCoords && !stale(d.location.at, 120) ? km(d.location.lat, d.location.lng, t.pickupCoords.lat, t.pickupCoords.lng) : null }))
      .filter(x => x.k === null || x.k <= radius).sort((a, b) => (a.k ?? 99) - (b.k ?? 99)).slice(0, max);
    for (const { d, k } of ranked) {
      if ((await commissionBalance(d.driverId)).blocked) continue;
      await pushToDriver(d.driverId, { title: "New ride request", body: `${t.pickup} to ${t.destination}${t.distanceKm != null ? " · " + t.distanceKm + " km" : ""}${k != null ? " · " + k + " km away" : ""}`, tag: "ride-" + t.id, requireInteraction: true, url: "./" }, { ttl: 45 });
    }
  } catch (e) { console.error("push alert failed", e.message); }
}
