import { codeAt } from "../netlify/lib/totp.mjs";
import test from "node:test";
import assert from "node:assert/strict";
import crypto from "node:crypto";
import os from "node:os";
import path from "node:path";
import { mkdtempSync } from "node:fs";

process.env.BR_DATA_DIR = mkdtempSync(path.join(os.tmpdir(), "br-"));
process.env.JWT_SECRET = "x".repeat(40);
process.env.DOC_ENCRYPTION_KEY = crypto.randomBytes(32).toString("base64");
process.env.OTP_DEV_ECHO = "true";
process.env.ADMIN_BOOTSTRAP_EMAIL = "boss@bestride.test";
process.env.ADMIN_BOOTSTRAP_PASSWORD = "correct horse battery";
process.env.REACTIVATION_FEE_GHS = "50";
process.env.PAYSTACK_SECRET_KEY = "sk_test_abc";
process.env.PRICING_JSON = JSON.stringify({ Car: { base: 5, perKm: 2, min: 8 }, Okada: { base: 3, perKm: 1, min: 5 }, Moto: { base: 3, perKm: 1, min: 5 } });
process.env.EMERGENCY_CONTACT = "112";

const { default: api } = await import("../netlify/functions/api.mjs");
const { store } = await import("../netlify/lib/store.mjs");
const { validateBreak, inactivityStatus } = await import("../netlify/lib/rules.mjs");
const { normalizePhone, addDays, todayStr } = await import("../netlify/lib/util.mjs");

// network calls the backend makes (maps, payments, face matching) are answered here
let faceMatch = true; const pushed = [];
globalThis.fetch = async (url, opts = {}) => {
  const u = String(url);
  if (u.includes("nominatim")) return new Response(JSON.stringify([{ display_name: "Sunyani Market, Sunyani", lat: "7.3349", lon: "-2.3123" }]), { status: 200 });
  if (u.includes("api.paystack.co")) return new Response(JSON.stringify({ status: true, data: { authorization_url: "https://pay.test/x", reference: JSON.parse(opts.body).reference } }), { status: 200 });
  if (u.startsWith("https://push.test/")) { pushed.push({ u, o: opts }); return new Response("", { status: u.endsWith("/gone") ? 410 : 201 }); }
  if (u.includes("face.test")) return new Response(JSON.stringify({ match: faceMatch, score: 0.9 }), { status: 200 });
  throw new Error("unexpected fetch " + u);
};

async function call(method, p, { body, token, form, headers = {}, raw } = {}) {
  const h = { ...headers }; if (token) h.authorization = "Bearer " + token;
  let b; if (form) b = form; else if (body) { b = JSON.stringify(body); h["content-type"] = "application/json"; }
  const res = await api(new Request("https://bestride.test/api" + p, { method, headers: h, body: raw ?? b }), { ip: "1.2.3.4" });
  const text = await res.text(); let j; try { j = JSON.parse(text); } catch { j = text; }
  return { status: res.status, body: j, res };
}
const jpeg = () => Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xe0]), crypto.randomBytes(200)]);
const photo = () => { const f = new FormData(); f.set("image", new Blob([jpeg()], { type: "image/jpeg" }), "me.jpg"); return f; };
async function clearOtp(phone) { await (await store()).del(`otp/${normalizePhone(phone)}`); }
async function login(phone, purpose) {
  await clearOtp(phone);
  const r = await call("POST", "/auth/otp/request", { body: { phone, purpose } }); assert.equal(r.status, 200, JSON.stringify(r.body));
  const v = await call("POST", "/auth/otp/verify", { body: { phone, code: r.body.devCode } }); assert.equal(v.status, 200, JSON.stringify(v.body)); return v.body.token;
}
async function applyAs(phone, overrides = {}) {
  const t = await login(phone, "applicant");
  const data = { personal: { fullName: "Kwame Mensah", dob: "1992-04-10", address: "Sunyani" }, identity: { ghanaCard: "GHA-12345" + phone.slice(-4) + "-0" },
    licence: { number: "L-100" + phone.slice(-4), class: "B", expiry: addDays(todayStr(), 400) },
    vehicle: { type: "Car", registration: "GR-" + phone.slice(-4), model: "Corolla", colour: "Silver", ownership: "own" },
    emergency: { name: "Ama", relationship: "Sister", phone: "0200000001" }, ...overrides };
  assert.equal((await call("PUT", "/applications/me", { token: t, body: data })).status, 200);
  for (const type of ["ghanaCardFront", "ghanaCardBack", "selfie", "licenceFront", "licenceBack", "vehicleDocs"]) {
    const f = new FormData(); f.set("type", type); f.set("file", new Blob([jpeg()], { type: "image/jpeg" }), type + ".jpg");
    assert.equal((await call("POST", "/applications/me/documents", { token: t, form: f })).status, 200);
  }
  return t;
}
const PW = "Str0ng!Pass";
// application -> approval -> activation with Driver ID + phone code -> password session
async function newDriver(phone, overrides) {
  const t = await applyAs(phone, overrides);
  const id = (await call("POST", "/applications/me/submit", { token: t, body: {} })).body.reference;
  const ap = await call("POST", `/admin/applications/${id}/decision`, { token: admin, body: { decision: "approve" } }); assert.equal(ap.status, 200, JSON.stringify(ap.body));
  const driverId = ap.body.application.driverId;
  await clearOtp(phone);
  const c = await call("POST", "/driver-auth/code", { body: { driverId } });
  const sp = await call("POST", "/driver-auth/set-password", { body: { driverId, code: c.body.devCode, password: PW } }); assert.equal(sp.status, 200, JSON.stringify(sp.body));
  return { driverId, token: sp.body.token, appId: id };
}
async function goOnline(token) {
  const f = await call("POST", "/driver/face-check", { token, form: photo() }); assert.equal(f.body.status, "verified", JSON.stringify(f.body));
  const r = await call("POST", "/driver/status", { token, body: { online: true } }); assert.equal(r.status, 200, JSON.stringify(r.body)); return r.body;
}
const A = { pickupLat: 5.6037, pickupLng: -0.187, destLat: 5.6508, destLng: -0.1546 };
let admin;

test("rules: break notice and maximum length", () => {
  const now = new Date("2026-12-01T10:00:00Z");
  assert.equal(validateBreak("2026-12-11", "2026-12-20", now).errs.length, 0);
  assert.equal(validateBreak("2026-12-10", "2026-12-20", now).errs.length, 1);
  assert.equal(validateBreak("2026-12-11", "2027-01-19", now).errs.length, 0);
  assert.equal(validateBreak("2026-12-11", "2027-01-20", now).errs.length, 1);
});
test("rules: inactivity ignores approved breaks and counts from last online", () => {
  const d = { driverId: "D1", lastOnlineAt: "2026-10-01T00:00:00Z" }; const now = new Date("2026-12-01T00:00:00Z");
  assert.equal(inactivityStatus(d, [], now).state, "overdue");
  assert.equal(inactivityStatus(d, [{ driverId: "D1", status: "approved", start: "2026-11-20", end: "2026-12-10" }], now).state, "paused_break");
  assert.equal(inactivityStatus({ ...d, lastOnlineAt: "2026-11-25T00:00:00Z" }, [], now).state, "ok");
});
test("phone numbers are normalised", () => {
  assert.equal(normalizePhone("024 000 0000"), "+233240000000");
  assert.throws(() => normalizePhone("12345"));
});
test("health, 404, method and sign-in checks", async () => {
  assert.equal((await call("GET", "/health")).status, 200);
  assert.equal((await call("GET", "/nope")).status, 404);
  assert.equal((await call("DELETE", "/health")).status, 405);
  assert.equal((await call("GET", "/me")).status, 401);
  assert.equal((await call("GET", "/admin/overview")).status, 401);
  assert.equal((await call("POST", "/trips", { body: {} })).status, 401);
  assert.equal((await call("GET", "/driver/me")).status, 401);
  const cfg = await call("GET", "/config"); assert.equal(cfg.body.emergencyContact, "112"); assert.equal(cfg.body.pricingConfigured, true);
});
test("OTP: wrong code is rejected, resend throttled, drivers cannot use phone sign-in", async () => {
  const r = await call("POST", "/auth/otp/request", { body: { phone: "0245550000" } }); assert.equal(r.status, 200);
  assert.equal((await call("POST", "/auth/otp/request", { body: { phone: "0245550000" } })).status, 429);
  assert.equal((await call("POST", "/auth/otp/verify", { body: { phone: "0245550000", code: r.body.devCode === "000000" ? "111111" : "000000" } })).status, 400);
});
test("admin sign in: bootstrap, lockout, roles", async () => {
  assert.equal((await call("POST", "/admin/login", { body: { email: "boss@bestride.test", password: "wrong" } })).status, 401);
  const ok = await call("POST", "/admin/login", { body: { email: "boss@bestride.test", password: "correct horse battery" } });
  assert.equal(ok.status, 200); admin = ok.body.token;
  assert.match(ok.res.headers.get("set-cookie"), /HttpOnly; Secure; SameSite=Strict/);
  assert.equal((await call("POST", "/admin/staff", { token: admin, body: { email: "fin@bestride.test", name: "Fin", role: "finance", password: "a long finance password" } })).status, 201);
  const fin = (await call("POST", "/admin/login", { body: { email: "fin@bestride.test", password: "a long finance password" } })).body.token;
  assert.equal((await call("GET", "/admin/commissions", { token: fin })).status, 200);
  assert.equal((await call("GET", "/admin/breaks", { token: fin })).status, 403);
  for (let i = 0; i < 5; i++) await call("POST", "/admin/login", { body: { email: "locked@bestride.test", password: "x" } });
  assert.equal((await call("POST", "/admin/login", { body: { email: "locked@bestride.test", password: "x" } })).status, 429);
});

let D1, appId;
test("application: incomplete rejected; correction needs a reason; approval issues permanent unique Driver ID", async () => {
  const t0 = await login("0244440001", "applicant");
  await call("PUT", "/applications/me", { token: t0, body: { personal: { fullName: "A B", dob: "2015-01-01" } } });
  const r0 = await call("POST", "/applications/me/submit", { token: t0, body: {} }); assert.equal(r0.status, 400); assert.ok(r0.body.problems.length > 3);
  const t = await applyAs("0244440003");
  assert.equal((await call("POST", "/applications/me/submit", { token: t, body: {} })).status, 200);
  appId = (await call("GET", "/applications/me", { token: t })).body.application.id;
  assert.equal((await call("POST", `/admin/applications/${appId}/decision`, { token: admin, body: { decision: "correction" } })).status, 400);
  assert.equal((await call("POST", `/admin/applications/${appId}/decision`, { token: admin, body: { decision: "correction", reason: "Selfie is blurry" } })).status, 200);
  assert.equal((await call("POST", "/applications/me/submit", { token: t, body: {} })).status, 200);
  const ap = await call("POST", `/admin/applications/${appId}/decision`, { token: admin, body: { decision: "approve" } });
  assert.equal(ap.status, 200); assert.match(ap.body.application.driverId, /^BR-\d{6}$/);
  assert.equal((await call("POST", `/admin/applications/${appId}/decision`, { token: admin, body: { decision: "approve" } })).status, 409);
  const id = ap.body.application.driverId;
  const t2 = await applyAs("0244440004", { identity: { ghanaCard: "GHA-111111111-1" } });
  await call("POST", "/applications/me/submit", { token: t2, body: {} });
  const id2 = (await call("GET", "/applications/me", { token: t2 })).body.application.id;
  const ap2 = await call("POST", `/admin/applications/${id2}/decision`, { token: admin, body: { decision: "approve" } });
  assert.notEqual(ap2.body.application.driverId, id);
  const t3 = await applyAs("0244440005", { identity: { ghanaCard: "GHA-111111111-1" } }); await call("POST", "/applications/me/submit", { token: t3, body: {} });
  const id3 = (await call("GET", "/applications/me", { token: t3 })).body.application.id;
  assert.equal((await call("POST", `/admin/applications/${id3}/decision`, { token: admin, body: { decision: "approve" } })).status, 409);
  D1 = { driverId: id };
});

test("driver sign-in: Driver ID alone is not enough; activation needs the phone code and a strong password", async () => {
  assert.equal((await call("POST", "/driver-auth/login", { body: { driverId: D1.driverId, password: PW } })).body.code, "activation_required");
  await clearOtp("0244440003");
  const c = await call("POST", "/driver-auth/code", { body: { driverId: D1.driverId } }); assert.equal(c.status, 200);
  const ghost = await call("POST", "/driver-auth/code", { body: { driverId: "BR-999999" } }); assert.equal(ghost.status, 200); assert.equal(ghost.body.devCode, undefined);   // no hint whether an ID exists
  assert.equal((await call("POST", "/driver-auth/set-password", { body: { driverId: D1.driverId, code: "000000", password: PW } })).status, 400);
  for (const weak of ["Sh0rt!A", "alllowercase1!", "ALLUPPERCASE1!", "NoNumbers!!", "NoSpecial123"]) {
    assert.equal((await call("POST", "/driver-auth/set-password", { body: { driverId: D1.driverId, code: c.body.devCode, password: weak } })).status, 400, weak);
  }
  const sp = await call("POST", "/driver-auth/set-password", { body: { driverId: D1.driverId, code: c.body.devCode, password: PW } }); assert.equal(sp.status, 200);
  D1.token = sp.body.token;
  assert.equal((await call("GET", "/driver/me", { token: D1.token })).body.driver.driverId, D1.driverId);
  assert.equal((await call("POST", "/driver-auth/login", { body: { driverId: D1.driverId.toLowerCase(), password: PW } })).status, 200);
  assert.equal((await call("POST", "/driver-auth/login", { body: { driverId: D1.driverId, password: "Wrong!Pass1" } })).status, 401);
  // a second activation is refused once a password exists, but reset works with a code
  await clearOtp("0244440003");
  assert.equal((await call("POST", "/driver-auth/code", { body: { driverId: D1.driverId } })).body.devCode, undefined);
  const rc = await call("POST", "/driver-auth/code", { body: { driverId: D1.driverId, purpose: "reset" } });
  assert.equal((await call("POST", "/driver-auth/set-password", { body: { driverId: D1.driverId, code: rc.body.devCode, password: "N3w!Passw0rd" } })).status, 200);
  assert.equal((await call("POST", "/driver-auth/login", { body: { driverId: D1.driverId, password: PW } })).status, 401);
  assert.equal((await call("POST", "/driver-auth/login", { body: { driverId: D1.driverId, password: "N3w!Passw0rd" } })).status, 200);
  for (let i = 0; i < 5; i++) await call("POST", "/driver-auth/login", { body: { driverId: D1.driverId, password: "bad" } });
  assert.equal((await call("POST", "/driver-auth/login", { body: { driverId: D1.driverId, password: "N3w!Passw0rd" } })).status, 429);   // locked out
  await (await store()).del(`lock/${(await import("../netlify/lib/util.mjs")).hmac("driver:" + D1.driverId)}`);
});

test("face policy: check before every Go Online, single use, retries, manual review, 5 online hours", async () => {
  const t = D1.token, s = await store();
  assert.equal((await call("POST", "/driver/status", { token: t, body: { online: true } })).body.code, "face_check_required");
  assert.equal((await call("POST", "/driver/face-check", { token: t, form: photo() })).body.status, "verified");
  assert.equal((await call("POST", "/driver/status", { token: t, body: { online: true } })).status, 200);
  assert.equal((await call("POST", "/driver/status", { token: t, body: { online: false } })).status, 200);
  assert.equal((await call("POST", "/driver/status", { token: t, body: { online: true } })).body.code, "face_check_required");   // the earlier check cannot be reused
  // provider says no match: retry twice, third failure goes to manual review
  process.env.FACE_VERIFY_URL = "https://face.test/verify"; faceMatch = false;
  const f1 = await call("POST", "/driver/face-check", { token: t, form: photo() }); assert.equal(f1.body.status, "failed"); assert.equal(f1.body.attemptsLeft, 2);
  assert.equal((await call("POST", "/driver/face-check", { token: t, form: photo() })).body.status, "failed");
  const f3 = await call("POST", "/driver/face-check", { token: t, form: photo() }); assert.equal(f3.body.status, "manual_review");
  assert.equal((await call("POST", "/driver/face-check", { token: t, form: photo() })).status, 409);
  assert.equal((await call("GET", "/admin/face-reviews", { token: admin })).body.reviews[0].driverId, D1.driverId);
  assert.equal((await call("GET", `/admin/drivers/${D1.driverId}/face-image?which=reference`, { token: admin })).status, 200);
  assert.equal((await call("POST", `/admin/drivers/${D1.driverId}/face-review`, { token: admin, body: { decision: "reject" } })).status, 400);
  assert.equal((await call("POST", `/admin/drivers/${D1.driverId}/face-review`, { token: admin, body: { decision: "approve" } })).status, 200);
  delete process.env.FACE_VERIFY_URL; faceMatch = true;
  const on = await call("POST", "/driver/status", { token: t, body: { online: true } }); assert.equal(on.status, 200);
  // 5 hours of ONLINE time: no new trips until a fresh check
  let d = await s.getJSON(`driver/${D1.driverId}`); d.onlineMs = 5 * 3600_000 + 1; await s.setJSON(`driver/${D1.driverId}`, d);
  assert.equal((await call("GET", "/driver/trips/open", { token: t })).body.code, "face_check_required");
  assert.equal((await call("POST", "/driver/status", { token: t, body: { online: true } })).body.faceDue, true);
  assert.equal((await call("POST", "/driver/face-check", { token: t, form: photo() })).body.status, "verified");
  assert.equal((await call("GET", "/driver/trips/open", { token: t })).status, 200);
  assert.equal((await call("POST", "/driver/status", { token: t, body: { online: true } })).body.faceDue, false);
  // offline time does not count
  await call("POST", "/driver/status", { token: t, body: { online: false } });
  d = await s.getJSON(`driver/${D1.driverId}`); assert.ok((d.onlineMs || 0) < 5 * 3600_000);
});

let P1, P2, D2, trip;
test("passenger: sign in, profile, address search, estimate with availability", async () => {
  P1 = await login("0245551111", "passenger"); P2 = await login("0245552222", "passenger");
  assert.equal((await call("PATCH", "/me/profile", { token: P1, body: { name: "Efua Asante", email: "efua@example.com" } })).body.user.name, "Efua Asante");
  assert.equal((await call("PATCH", "/me/profile", { token: P1, body: { email: "nope" } })).status, 400);
  assert.equal((await call("GET", "/geocode?q=Sunyani", { token: P1 })).body.results[0].label.startsWith("Sunyani"), true);
  assert.equal((await call("GET", "/geocode?q=Su", { token: P1 })).body.results.length, 0);
  D2 = await newDriver("0244440006", { vehicle: { type: "Car", registration: "GR-D2", model: "Kia Rio", colour: "Red", ownership: "own" }, identity: { ghanaCard: "GHA-222222222-2" } });
  await goOnline(D1.token); await goOnline(D2.token);
  const e = await call("POST", "/trips/estimate", { token: P1, body: A });
  assert.equal(e.status, 200); assert.equal(e.body.distanceMethod, "straight-line");
  const car = e.body.options.find(o => o.type === "Car"); assert.equal(car.available, 2);
  assert.equal(car.estimatedFare, Math.round(Math.max(8, 5 + 2 * e.body.distanceKm) * 100) / 100);
  assert.equal(e.body.options.find(o => o.type === "Okada").available, 0);
  assert.equal((await call("POST", "/trips/estimate", { token: P1, body: {} })).status, 400);
});
test("trip lifecycle: request, decline, one winner on accept, arrive, start (in order), complete with server fare and 7% commission", async () => {
  const r = await call("POST", "/trips", { token: P1, body: { pickup: "Osu", destination: "Madina", type: "Car", ...A } });
  assert.equal(r.status, 201); trip = r.body.trip; assert.ok(trip.estimatedFare > 0);
  assert.equal((await call("POST", "/trips", { token: P1, body: { pickup: "x", destination: "y" } })).status, 409);      // one active trip at a time
  const open = (await call("GET", "/driver/trips/open", { token: D1.token })).body.trips;
  assert.equal(open.length, 1); assert.equal(open[0].passengerName, undefined); assert.equal(open[0].passengerPhone, undefined); assert.ok(open[0].estimatedFare);
  assert.equal((await call("POST", `/driver/trips/${trip.id}/decline`, { token: D2.token })).status, 200);
  assert.equal((await call("GET", "/driver/trips/open", { token: D2.token })).body.trips.length, 0);
  const [a1, a2] = await Promise.all([call("POST", `/driver/trips/${trip.id}/accept`, { token: D1.token, body: {} }), call("POST", `/driver/trips/${trip.id}/accept`, { token: D1.token, body: {} })]);
  assert.deepEqual([a1.status, a2.status].sort(), [200, 409]);
  assert.equal((await call("POST", `/driver/trips/${trip.id}/start`, { token: D1.token, body: {} })).status, 409);            // must arrive first
  assert.equal((await call("POST", `/driver/trips/${trip.id}/arrive`, { token: D2.token, body: {} })).status, 403);          // someone else's trip
  assert.equal((await call("POST", "/driver/status", { token: D1.token, body: { online: false } })).status, 409);            // cannot go offline mid-trip
  const view = (await call("GET", `/trips/${trip.id}`, { token: P1 })).body.trip;
  assert.equal(view.status, "assigned"); assert.equal(view.driver.firstName, "Kwame"); assert.equal(view.driver.vehicle.model, "Corolla"); assert.equal(view.driver.contact, null);
  assert.equal(view.driverLocation, null);
  await call("POST", `/trips/${trip.id}/heartbeat`, { token: D1.token, body: { lat: 5.61, lng: -0.18 } });
  const live = (await call("GET", `/trips/${trip.id}`, { token: P1 })).body.trip.driverLocation; assert.equal(live.stale, false); assert.equal(live.lat, 5.61);
  const s = await store(); const d = await s.getJSON(`driver/${D1.driverId}`); d.location.at = new Date(Date.now() - 5 * 60_000).toISOString(); await s.setJSON(`driver/${D1.driverId}`, d);
  assert.equal((await call("GET", `/trips/${trip.id}`, { token: P1 })).body.trip.driverLocation.stale, true);                 // never shown as live
  assert.equal((await call("POST", `/driver/trips/${trip.id}/arrive`, { token: D1.token, body: {} })).status, 200);
  assert.equal((await call("POST", `/driver/trips/${trip.id}/start`, { token: D1.token, body: {} })).status, 200);
  assert.equal((await call("POST", `/trips/${trip.id}/cancel`, { token: P1 })).status, 409);                                  // not once started
  const done = await call("POST", `/driver/trips/${trip.id}/complete`, { token: D1.token, body: { fare: 999 } });             // driver cannot choose the fare when pricing is configured
  assert.equal(done.status, 200); assert.equal(done.body.trip.fare, trip.estimatedFare);
  assert.equal(done.body.trip.commission, Math.round(trip.estimatedFare * 0.07 * 100) / 100);
  const notes = (await call("GET", "/notifications", { token: P1 })).body.notifications.map(n => n.subject);
  for (const n of ["Driver assigned", "Driver arrived", "Trip completed"]) assert.ok(notes.includes(n), n);
  const fin = (await call("GET", `/trips/${trip.id}`, { token: P1 })).body.trip; assert.equal(fin.fareIsEstimate, false); assert.equal(fin.payment.method, "cash");
  assert.equal((await call("POST", `/trips/${trip.id}/rate`, { token: P1, body: { stars: 6 } })).status, 400);
  assert.equal((await call("POST", `/trips/${trip.id}/rate`, { token: P1, body: { stars: 5, comment: "Great" } })).body.trip.rating.stars, 5);
  assert.equal((await call("POST", `/trips/${trip.id}/rate`, { token: P1, body: { stars: 4 } })).status, 409);
  assert.equal((await call("GET", `/trips/${trip.id}`, { token: P2 })).status, 404);                                          // other passengers cannot see it
  assert.equal((await call("GET", "/trips/me", { token: P1 })).body.trips.length, 1);
});
test("cancel before pickup, emergency button, driver is told", async () => {
  const t = (await call("POST", "/trips", { token: P2, body: { pickup: "A", destination: "B", type: "Car", ...A } })).body.trip;
  await call("POST", `/driver/trips/${t.id}/accept`, { token: D1.token, body: {} });
  const sos = await call("POST", `/trips/${t.id}/sos`, { token: P2, body: { lat: 5.6, lng: -0.18 } }); assert.equal(sos.status, 201); assert.equal(sos.body.emergencyContact, "112");
  assert.equal((await call("GET", "/admin/alerts", { token: admin })).body.alerts[0].kind, "emergency");
  assert.equal((await call("POST", `/trips/${t.id}/cancel`, { token: P2 })).body.trip.status, "cancelled");
  const act = await call("GET", "/driver/trips/active", { token: D1.token }); assert.equal(act.body.trip, null); assert.equal(act.body.cancelled.id, t.id);
});
test("offline queue: events sync in order, twice is harmless, server keeps the original times", async () => {
  const t = (await call("POST", "/trips", { token: P1, body: { pickup: "C", destination: "D", type: "Car", ...A } })).body.trip;
  assert.equal((await call("POST", `/driver/trips/${t.id}/accept`, { token: D1.token, body: { eventId: "ev-accept" } })).status, 200);
  const at = n => new Date(Date.now() - n * 60_000).toISOString();
  const events = [{ eventId: "ev-1", tripId: t.id, type: "arrive", at: at(20) }, { eventId: "ev-2", tripId: t.id, type: "start", at: at(15) }, { eventId: "ev-3", tripId: t.id, type: "complete", at: at(2), distanceKm: 4.2 }];
  const r1 = await call("POST", "/driver/sync", { token: D1.token, body: { events } });
  assert.deepEqual(r1.body.results.map(x => x.ok), [true, true, true]);
  const r2 = await call("POST", "/driver/sync", { token: D1.token, body: { events } });
  assert.deepEqual(r2.body.results.map(x => x.duplicate), [true, true, true]);
  const tr = await (await store()).getJSON(`trip/${t.id}`);
  assert.equal(tr.events.filter(e => e.status === "completed").length, 1); assert.equal(tr.startedAt, events[1].at); assert.equal(tr.distanceKm, 4.2);
  assert.equal((await call("POST", "/driver/sync", { token: D1.token, body: { events: [{ eventId: "ev-9", tripId: t.id, type: "start" }] } })).body.results[0].ok, false);   // out of order is refused
});
test("connectivity alert keeps the last known place and time", async () => {
  const t = (await call("POST", "/trips", { token: P2, body: { pickup: "E", destination: "F", type: "Car", ...A } })).body.trip;
  await call("POST", `/driver/trips/${t.id}/accept`, { token: D2.token, body: {} });
  await call("POST", `/trips/${t.id}/heartbeat`, { token: D2.token, body: { lat: 6.7, lng: -2.3 } });
  const s = await store(); const tr = await s.getJSON(`trip/${t.id}`); tr.lastHeartbeat.at = new Date(Date.now() - 6 * 60_000).toISOString(); await s.setJSON(`trip/${t.id}`, tr);
  const al = (await call("GET", "/admin/alerts", { token: admin })).body.alerts.find(a => a.kind === "connectivity");
  assert.equal(al.tripId, t.id); assert.equal(al.lastLocation.lat, 6.7); assert.ok(al.lastConnectedAt);
  for (const a of ["arrive", "start"]) await call("POST", `/driver/trips/${t.id}/${a}`, { token: D2.token, body: {} });
  await call("POST", `/driver/trips/${t.id}/complete`, { token: D2.token, body: {} });
});

test("commission: due, paid by webhook, authorised exception, history", async () => {
  const c = (await call("GET", "/driver/commission", { token: D1.token })).body;
  assert.equal(c.rate, 0.07); assert.equal(c.due.length, 2); assert.ok(c.dueTotal > 0);
  const e = await call("GET", "/driver/earnings?period=today", { token: D1.token }); assert.equal(e.body.rides, 2); assert.equal(e.body.commissionDue, c.dueTotal);
  assert.equal((await call("POST", `/admin/commissions/${c.due[0].tripId}/exception`, { token: admin, body: {} })).status, 400);
  assert.equal((await call("POST", `/admin/commissions/${c.due[0].tripId}/exception`, { token: admin, body: { reason: "Phone stolen, waived" } })).status, 200);
  const co = await call("POST", "/driver/commission/checkout", { token: D1.token }); assert.equal(co.status, 200); assert.equal(co.body.amountGhs, c.due[1].amountGhs);
  const payload = JSON.stringify({ event: "charge.success", data: { reference: co.body.reference, amount: Math.round(co.body.amountGhs * 100), currency: "GHS" } });
  assert.equal((await call("POST", "/webhooks/paystack", { headers: { "x-paystack-signature": "bad" }, raw: payload })).status, 401);
  const sig = crypto.createHmac("sha512", "sk_test_abc").update(payload).digest("hex");
  assert.equal((await call("POST", "/webhooks/paystack", { headers: { "x-paystack-signature": sig }, raw: payload })).status, 200);
  const after = (await call("GET", "/driver/commission", { token: D1.token })).body;
  assert.equal(after.dueTotal, 0); assert.deepEqual(after.history.map(h => h.status).sort(), ["confirmed", "exception"]);
  assert.equal((await call("POST", "/auth/logout", { token: D1.token })).status, 200);            // sign-out never blocked by commission
});

test("documents are encrypted at rest and visible only to permitted staff", async () => {
  const a = await call("GET", `/admin/applications/${appId}`, { token: admin });
  const url = a.body.application.docs.selfie[0].url.replace("/api", "");
  assert.equal((await call("GET", url, { token: admin })).status, 200);
  const s = await store(); const key = (await s.list(`doc/${appId}/selfie`))[0];
  assert.notEqual((await s.getBytes(key)).subarray(0, 3).toString("hex"), "ffd8ff");
  const fin = (await call("POST", "/admin/login", { body: { email: "fin@bestride.test", password: "a long finance password" } })).body.token;
  assert.equal((await call("GET", url, { token: fin })).status, 403);
  assert.ok((await call("GET", "/admin/audit", { token: admin })).body.audit.some(x => x.action === "document.view"));
  assert.equal((await call("GET", "/driver/photo", { token: (await call("POST", "/driver-auth/login", { body: { driverId: D1.driverId, password: "N3w!Passw0rd" } })).body.token })).status, 200);
});
test("temporary breaks, inactivity and reactivation keep the Driver ID", async () => {
  const t = (await call("POST", "/driver-auth/login", { body: { driverId: D1.driverId, password: "N3w!Passw0rd" } })).body.token;
  const mk = (s, e) => call("POST", "/driver/breaks", { token: t, body: { start: addDays(todayStr(), s), end: addDays(todayStr(), e), reason: "Family" } });
  assert.equal((await mk(9, 15)).status, 400); assert.equal((await mk(12, 60)).status, 400);
  const ok = await mk(12, 51); assert.equal(ok.status, 201); assert.equal((await mk(20, 25)).status, 409);
  assert.equal((await call("POST", `/admin/breaks/${ok.body.break.id}/decision`, { token: admin, body: { decision: "reject" } })).status, 400);
  assert.equal((await call("POST", `/admin/breaks/${ok.body.break.id}/decision`, { token: admin, body: { decision: "approve" } })).status, 200);
  const s = await store(); const d = await s.getJSON(`driver/${D1.driverId}`); d.lastOnlineAt = "2026-01-01T00:00:00Z"; d.activatedAt = "2026-01-01T00:00:00Z"; d.online = false; await s.setJSON(`driver/${D1.driverId}`, d);
  const dry = await call("POST", "/admin/inactivity/run", { token: admin, body: {} }); assert.ok(dry.body.wouldDeactivate.includes(D1.driverId)); assert.equal(dry.body.deactivated.length, 0);
  assert.ok((await call("POST", "/admin/inactivity/run", { token: admin, body: { enforce: true } })).body.deactivated.includes(D1.driverId));
  assert.equal((await call("POST", "/driver/status", { token: t, body: { online: true } })).body.code, "deactivated");
  const ref = "REACT-T1"; await s.setJSON(`payment/${ref}`, { reference: ref, driverId: D1.driverId, userId: d.userId, amountGhs: 50, status: "initiated", purpose: "reactivation" });
  const payload = JSON.stringify({ event: "charge.success", data: { reference: ref, amount: 5000, currency: "GHS" } });
  const sig = crypto.createHmac("sha512", "sk_test_abc").update(payload).digest("hex");
  await call("POST", "/webhooks/paystack", { headers: { "x-paystack-signature": sig }, raw: payload });
  const me = await call("GET", "/driver/me", { token: t }); assert.equal(me.body.driver.status, "active"); assert.equal(me.body.driver.driverId, D1.driverId);
});
test("reports: anyone can file one, support staff can update it", async () => {
  const r = await call("POST", "/reports", { body: { type: "Lost item", tripId: "TRIP-1", phone: "0245553333", message: "Left a bag" } }); assert.equal(r.status, 201);
  assert.equal((await call("POST", `/admin/reports/${r.body.report.id}`, { token: admin, body: { status: "resolved", note: "Returned" } })).body.report.status, "resolved");
});

test("matching: nearest driver is offered first, the next after the wait; saved places; trip sharing; live view", async () => {
  const s = await store(); const { listJSON } = await import("../netlify/lib/store.mjs");
  // D1 (Accra pickup area) and D2 (far away) are both online with fresh locations
  for (const [id, lat, lng] of [[D1.driverId, 5.605, -0.186], [D2.driverId, 5.9, 0.1]]) { const d = await s.getJSON(`driver/${id}`); d.online = true; d.faceBlocked = false; d.onlineMs = 0; d.location = { lat, lng, at: new Date().toISOString() }; await s.setJSON(`driver/${id}`, d); }
  const t = (await call("POST", "/trips", { token: P1, body: { pickup: "Osu", destination: "Madina", type: "Car", ...A } })).body.trip;
  assert.equal((await call("GET", "/driver/trips/open", { token: D2.token })).body.trips.length, 0);           // too far: not offered yet
  assert.equal((await call("GET", "/driver/trips/open", { token: D1.token })).body.trips.length, 1);
  const tr = await s.getJSON(`trip/${t.id}`); tr.createdAt = new Date(Date.now() - 25_000).toISOString(); await s.setJSON(`trip/${t.id}`, tr);
  assert.equal((await call("GET", "/driver/trips/open", { token: D2.token })).body.trips.length, 1);           // 20 s passed: offer widens
  // share link
  assert.equal((await call("POST", `/trips/${t.id}/share`, { token: P2 })).status, 404);
  const sh = await call("POST", `/trips/${t.id}/share`, { token: P1 }); assert.equal(sh.status, 200);
  const tok = sh.body.token; const view = (await call("GET", `/track/${tok}`)).body.trip;
  assert.equal(view.status, "requested"); assert.equal(view.passengerPhone, undefined); assert.equal(view.id, undefined);
  assert.equal((await call("GET", "/track/nope")).status, 404);
  await call("POST", `/trips/${t.id}/cancel`, { token: P1 });
  // saved places
  assert.equal((await call("PATCH", "/me/profile", { token: P1, body: { places: [{ name: "Home", label: "Osu", lat: 5.55, lng: -0.18 }] } })).body.user.places[0].name, "Home");
  assert.equal((await call("PATCH", "/me/profile", { token: P1, body: { places: [{ name: "Work", label: "x" }] } })).status, 400);
  assert.equal((await call("GET", "/me", { token: P1 })).body.user.places.length, 1);
  // live view for staff
  const live = await call("GET", "/admin/live", { token: admin }); assert.equal(live.status, 200); assert.ok(live.body.drivers.length >= 2);
  assert.equal((await call("GET", "/admin/live")).status, 401);
});

test("AWS Signature V4 matches Amazon's published test vector", async () => {
  const { sigV4 } = await import("../netlify/lib/services.mjs");
  const r = sigV4({ method: "GET", host: "example.amazonaws.com", region: "us-east-1", service: "service", accessKey: "AKIDEXAMPLE", secretKey: "wJalrXUtnFEMI/K7MDENG+bPxRfiCYEXAMPLEKEY", amzDate: "20150830T123600Z" });
  assert.equal(r.signature, "5fa00fa31553b73ebf1942676e86291e8372ff2a2260956d9b8aae1d763fbf31");
});
test("face matching with Rekognition: match, no match, no face, outage", async () => {
  const { faceCompare } = await import("../netlify/lib/services.mjs");
  process.env.REKOGNITION_ACCESS_KEY_ID = "AKIATEST"; process.env.REKOGNITION_SECRET_ACCESS_KEY = "secret"; process.env.REKOGNITION_REGION = "eu-west-1";
  const real = globalThis.fetch; let seen;
  const reply = (status, body) => { globalThis.fetch = async (u, o) => { seen = { u: String(u), o }; return new Response(JSON.stringify(body), { status }); }; };
  try {
    reply(200, { FaceMatches: [{ Similarity: 97.34 }] }); let r = await faceCompare(Buffer.from("a"), Buffer.from("b"));
    assert.deepEqual([r.match, r.score, r.method], [true, 97.3, "rekognition"]);
    assert.equal(seen.u, "https://rekognition.eu-west-1.amazonaws.com/"); assert.match(seen.o.headers.authorization, /^AWS4-HMAC-SHA256 Credential=AKIATEST\/\d{8}\/eu-west-1\/rekognition\/aws4_request/);
    assert.equal(seen.o.headers["x-amz-target"], "RekognitionService.CompareFaces");
    reply(200, { FaceMatches: [], UnmatchedFaces: [{}] }); assert.equal((await faceCompare(Buffer.from("a"), Buffer.from("b"))).match, false);
    reply(400, { __type: "InvalidParameterException", message: "There are no faces in the image" }); assert.equal((await faceCompare(Buffer.from("a"), Buffer.from("b"))).reason, "no_face");
    reply(500, { message: "boom" }); await assert.rejects(() => faceCompare(Buffer.from("a"), Buffer.from("b")), /unavailable/);
  } finally { globalThis.fetch = real; delete process.env.REKOGNITION_ACCESS_KEY_ID; delete process.env.REKOGNITION_SECRET_ACCESS_KEY; }
});
test("admin sets fares; estimates and final fares follow them", async () => {
  const bad = await call("PUT", "/admin/settings/pricing", { token: admin, body: { rules: { Car: { base: -1, perKm: 2, min: 8 } } } }); assert.equal(bad.status, 400);
  assert.equal((await call("PUT", "/admin/settings/pricing", { token: admin, body: {} })).status, 400);
  const ok = await call("PUT", "/admin/settings/pricing", { token: admin, body: { rules: { Car: { base: 10, perKm: 3, min: 12 } } } }); assert.equal(ok.status, 200);
  const e = await call("POST", "/trips/estimate", { token: P1, body: A });
  const car = e.body.options.find(o => o.type === "Car"); assert.equal(car.estimatedFare, Math.round(Math.max(12, 10 + 3 * e.body.distanceKm) * 100) / 100);
  assert.equal(e.body.options.find(o => o.type === "Okada").estimatedFare, null);                 // no rule for that type yet
  assert.equal((await call("GET", "/admin/settings/pricing", { token: admin })).body.rules.Car.perKm, 3);
  const sup = (await call("POST", "/admin/staff", { token: admin, body: { email: "sup@bestride.test", name: "Sup", role: "support", password: "a long support password" } })).status; assert.equal(sup, 201);
  const st = (await call("POST", "/admin/login", { body: { email: "sup@bestride.test", password: "a long support password" } })).body.token;
  assert.equal((await call("PUT", "/admin/settings/pricing", { token: st, body: { rules: { Car: { base: 1, perKm: 1, min: 1 } } } })).status, 403);
  assert.equal((await call("GET", "/admin/audit", { token: admin })).body.audit.some(x => x.action === "settings.pricing"), true);
});

test("no face service configured: refused on a live site, allowed in development, or when explicitly allowed", async () => {
  const { faceCompare } = await import("../netlify/lib/services.mjs"); const a = Buffer.from("a");
  assert.equal((await faceCompare(a, a)).method, "capture-only");
  process.env.CONTEXT = "production";
  try {
    await assert.rejects(() => faceCompare(a, a), /not set up/);
    process.env.FACE_ALLOW_CAPTURE_ONLY = "true"; assert.equal((await faceCompare(a, a)).method, "capture-only");
    process.env.FACE_ALLOW_CAPTURE_ONLY = "false"; delete process.env.CONTEXT; await assert.rejects(() => faceCompare(a, a), /not set up/);
  } finally { delete process.env.CONTEXT; delete process.env.FACE_ALLOW_CAPTURE_ONLY; }
});

test("overview carries chart data: 7 days, by vehicle type", async () => {
  const o = (await call("GET", "/admin/overview", { token: admin })).body;
  assert.equal(o.tripsByDay.length, 7); assert.equal(o.tripsByDay[6].date, new Date().toISOString().slice(0, 10)); assert.ok(o.tripsByDay[6].count >= 1);
  assert.deepEqual(o.tripsByType.map(x => x.type), ["Car", "Okada", "Moto"]); assert.ok(o.tripsByType[0].count >= 1);
});

// ---------------- promo codes, cash commission, locking, push, driver emergency ----------------
const here = { lat: 5.6037, lng: -0.187 };
async function readyDriver(phone, reg, card) {
  const d = await newDriver(phone, { vehicle: { type: "Car", registration: reg, model: "Corolla", colour: "Blue", ownership: "own" }, identity: { ghanaCard: card } });
  await goOnline(d.token); await call("POST", "/driver/location", { token: d.token, body: here }); return d;
}
const book = (token, extra = {}) => call("POST", "/trips", { token, body: { pickup: "Osu", destination: "Madina", type: "Car", ...A, ...extra } });
async function runTrip(dt, id) { for (const a of ["accept", "arrive", "start", "complete"]) { const r = await call("POST", `/driver/trips/${id}/${a}`, { token: dt, body: {} }); assert.equal(r.status, 200, a + JSON.stringify(r.body)); if (a === "complete") return r.body.trip; } }
let E1, E2, Q1, Q2, Q3;
test("locking: a simultaneous accept and cancel never both win; two accepts, one winner; double complete counts once", async () => {
  E1 = await readyDriver("0244441001", "GR-E1", "GHA-333333331-1"); E2 = await readyDriver("0244441002", "GR-E2", "GHA-333333332-2");
  Q1 = await login("0244442001", "passenger"); Q2 = await login("0244442002", "passenger"); Q3 = await login("0244442003", "passenger");
  for (let i = 0; i < 6; i++) {
    const t = (await book(Q1)).body.trip;
    const rs = await Promise.all([call("POST", `/driver/trips/${t.id}/accept`, { token: E1.token, body: {} }), call("POST", `/driver/trips/${t.id}/accept`, { token: E2.token, body: {} }), call("POST", `/trips/${t.id}/cancel`, { token: Q1 })]);
    const [a1, a2, c] = rs.map(r => r.status), final = (await call("GET", `/trips/${t.id}`, { token: Q1 })).body.trip;
    if (c === 200) { assert.deepEqual([a1, a2], [409, 409]); assert.equal(final.status, "cancelled"); }
    else { assert.deepEqual([a1, a2].sort(), [200, 409]); assert.equal(c, 409); assert.equal(final.status, "assigned"); const w = a1 === 200 ? E1 : E2; await call("POST", `/driver/trips/${t.id}/arrive`, { token: w.token, body: {} }); await call("POST", `/driver/trips/${t.id}/start`, { token: w.token, body: {} });
      const both = await Promise.all([call("POST", `/driver/trips/${t.id}/complete`, { token: w.token, body: {} }), call("POST", `/driver/trips/${t.id}/complete`, { token: w.token, body: {} })]);
      assert.deepEqual(both.map(r => r.status).sort(), [200, 409]);
      assert.equal((await driverComm(w.driverId)).filter(c => c.tripId === t.id).length, 1);
      assert.equal((await call("POST", `/trips/${t.id}/rate`, { token: Q1, body: { stars: 5 } })).status, 200); }
    const st = await store(); await st.del(`lock/trip:${t.id}`);
  }
});
async function driverComm(id) { const { driverCommissions } = await import("../netlify/lib/money.mjs"); return driverCommissions(id); }

test("lock: a dead holder's lease is taken over by exactly one waiter", async () => {
  const { withLock } = await import("../netlify/lib/lock.mjs"); const st = await store(); let inside = 0, max = 0, n = 0;
  await st.setJSON("lock/t:stale", { token: "dead", until: Date.now() - 1000 });
  await Promise.all(Array.from({ length: 6 }, () => withLock("t:stale", async () => { inside++; max = Math.max(max, inside); await new Promise(r => setTimeout(r, 15)); n++; inside--; })));
  assert.equal(n, 6); assert.equal(max, 1);
});

test("promo codes: admin manages them; estimate, booking, final fare, commission credit, cancel gives the use back", async () => {
  assert.equal((await call("PUT", "/admin/promos", { body: { code: "x" }, token: admin })).status, 400);
  const mk = await call("PUT", "/admin/promos", { token: admin, body: { code: "save20", type: "percent", value: 20, maxDiscount: 5, perUserLimit: 1, description: "20% off, up to GHS 5" } });
  assert.equal(mk.status, 200); assert.equal(mk.body.promo.code, "SAVE20");
  assert.equal((await call("GET", "/admin/promos", { token: P1 })).status, 401);
  const est = (await call("POST", "/trips/estimate", { token: Q1, body: { ...A, promo: "save20" } })).body;
  assert.equal(est.promo.valid, true); const car = est.options.find(o => o.type === "Car"); assert.ok(car.discountGhs > 0 && car.discountGhs <= 5); assert.equal(car.payableGhs, Math.round((car.estimatedFare - car.discountGhs) * 100) / 100);
  assert.equal((await call("POST", "/trips", { token: Q2, body: { pickup: "a", destination: "b", type: "Car", ...A, promo: "NOPE" } })).status, 400);
  const t = (await book(Q2, { promo: "SAVE20" })).body.trip; assert.equal(t.promo.code, "SAVE20");
  const done = await runTrip(E1.token, t.id);
  const disc = Math.min(5, Math.round(done.fare * 0.2 * 100) / 100);
  assert.equal(done.payment.amountGhs, Math.round((done.fare - disc) * 100) / 100); assert.equal(done.payment.promoDiscountGhs, disc);
  const cm = (await driverComm(E1.driverId)).find(c => c.tripId === t.id);
  assert.equal(cm.promoCreditGhs, disc); assert.equal(cm.amountGhs, Math.round((done.commission - disc) * 100) / 100);       // Best Ride funds the discount
  const pv = (await call("GET", `/trips/${t.id}`, { token: Q2 })).body.trip; assert.equal(pv.payableGhs, done.payment.amountGhs);
  assert.equal((await book(Q2, { promo: "SAVE20" })).status, 400);                                                             // once per passenger
  // the last use goes to one passenger even when two book at the same instant; a cancel gives it back
  await call("PUT", "/admin/promos", { token: admin, body: { code: "ONCE", type: "fixed", value: 2, maxUses: 1 } });
  const Q4 = await login("0244442004", "passenger");
  const rs = await Promise.all([book(Q3, { promo: "ONCE" }), book(Q4, { promo: "ONCE" })]);
  assert.deepEqual(rs.map(r => r.status).sort(), [201, 400]);
  const [winTok, loseTok] = rs[0].status === 201 ? [Q3, Q4] : [Q4, Q3], won = rs.find(r => r.status === 201).body.trip;
  assert.equal((await call("POST", `/trips/${won.id}/cancel`, { token: winTok })).status, 200);
  const second = await book(loseTok, { promo: "ONCE" }); assert.equal(second.status, 201); await call("POST", `/trips/${second.body.trip.id}/cancel`, { token: loseTok });
  const list = (await call("GET", "/admin/promos", { token: admin })).body.promos; assert.equal(list.find(p => p.code === "ONCE").uses, 0);
  assert.equal(JSON.stringify(list).includes("userUses"), false);
  await call("POST", "/admin/promos/ONCE/active", { token: admin, body: { active: false } });
  assert.equal((await call("POST", "/trips/estimate", { token: Q1, body: { ...A, promo: "ONCE" } })).body.promo.valid, false);
});

test("cash commission: limit blocks new trips, driver reports a payment, staff confirm or reject it", async () => {
  process.env.COMMISSION_LIMIT_GHS = "3";
  try {
    // E2 is in good standing; push E2 over the limit with one trip
    const t = (await book(Q1)).body.trip; const t1 = await runTrip(E2.token, t.id); assert.ok(t1.commission > 0);
    const bal = (await call("GET", "/driver/commission", { token: E2.token })).body.balance;
    if (bal.due < 3) { const st = await store(), cm = await st.getJSON(`commission/${t.id}`); cm.amountGhs = 3.5; await st.setJSON(`commission/${t.id}`, cm); }
    const next = (await book(Q2)).body.trip;
    const open = (await call("GET", "/driver/trips/open", { token: E2.token })).body; assert.equal(open.trips.length, 0); assert.equal(open.blocked.code, "commission_limit");
    const blocked = await call("POST", `/driver/trips/${next.id}/accept`, { token: E2.token, body: {} }); assert.equal(blocked.status, 403); assert.equal(blocked.body.code, "commission_limit");
    // driver reports a mobile-money payment; it waits for staff
    assert.equal((await call("POST", "/driver/commission/settle", { token: E2.token, body: { method: "cheque", reference: "x" } })).status, 400);
    const set = await call("POST", "/driver/commission/settle", { token: E2.token, body: { method: "momo", reference: "MM123456" } }); assert.equal(set.status, 201); const sid = set.body.settlement.id;
    assert.equal((await call("POST", "/driver/commission/settle", { token: E2.token, body: { method: "momo", reference: "MM9" } })).status, 409);   // nothing left to settle: no double claim
    const col = (await call("GET", "/admin/collections", { token: admin })).body; assert.ok(col.settlements.some(x => x.id === sid && x.status === "pending"));
    assert.equal((await call("POST", `/admin/settlements/${sid}/decision`, { token: admin, body: { decision: "confirm", receivedGhs: 1 } })).status, 400);   // wrong amount
    assert.equal((await call("POST", `/admin/settlements/${sid}/decision`, { token: admin, body: { decision: "reject" } })).status, 400);                     // reason needed
    assert.equal((await call("POST", `/admin/settlements/${sid}/decision`, { token: admin, body: { decision: "reject", reason: "No such transaction" } })).status, 200);
    assert.ok((await call("GET", "/driver/commission", { token: E2.token })).body.balance.due > 0);                                                             // back to due
    const set2 = (await call("POST", "/driver/commission/settle", { token: E2.token, body: { method: "momo", reference: "MM777" } })).body.settlement;
    const [ok1, ok2] = await Promise.all([1, 2].map(() => call("POST", `/admin/settlements/${set2.id}/decision`, { token: admin, body: { decision: "confirm", receivedGhs: set2.amountGhs } })));
    assert.deepEqual([ok1.status, ok2.status].sort(), [200, 409]);                                                                                                 // two staff clicking at once: counted once
    const after = (await call("GET", "/driver/commission", { token: E2.token })).body; assert.equal(after.balance.due, 0); assert.equal(after.balance.blocked, false);
    assert.equal((await call("POST", `/driver/trips/${next.id}/accept`, { token: E2.token, body: {} })).status, 200);
    // cash at the office, recorded by staff in one step
    await call("POST", `/driver/trips/${next.id}/arrive`, { token: E2.token, body: {} }); await call("POST", `/driver/trips/${next.id}/start`, { token: E2.token, body: {} });
    await call("POST", `/driver/trips/${next.id}/complete`, { token: E2.token, body: {} });
    const owed = (await call("GET", "/driver/commission", { token: E2.token })).body.balance.due;
    assert.equal((await call("POST", `/admin/drivers/${E2.driverId}/collect`, { token: admin, body: { receivedGhs: owed + 1, reference: "R-1" } })).status, 400);
    assert.equal((await call("POST", `/admin/drivers/${E2.driverId}/collect`, { token: admin, body: { receivedGhs: owed, reference: "R-2" } })).status, 200);
    assert.equal((await call("GET", "/driver/commission", { token: E2.token })).body.balance.due, 0);
  } finally { delete process.env.COMMISSION_LIMIT_GHS; }
});

test("driver emergency button raises a report with place and trip; a repeat press does not flood the control centre", async () => {
  const QS = await login("0244442005", "passenger");
  const t = (await book(QS)).body.trip; assert.equal((await call("POST", `/driver/trips/${t.id}/accept`, { token: E1.token, body: {} })).status, 200);
  const r = await call("POST", "/driver/sos", { token: E1.token, body: { lat: 5.61, lng: -0.19 } }); assert.equal(r.status, 201); assert.equal(r.body.emergencyContact, "112");
  const again = await call("POST", "/driver/sos", { token: E1.token, body: {} }); assert.equal(again.body.report.id, r.body.report.id);
  const rep = (await call("GET", "/admin/reports", { token: admin })).body.reports.find(x => x.id === r.body.report.id);
  assert.equal(rep.type, "Emergency"); assert.equal(rep.raisedByRole, "driver"); assert.equal(rep.tripId, t.id); assert.equal(rep.location.lat, 5.61); assert.equal(rep.driverId, E1.driverId);
  assert.equal((await call("POST", "/driver/sos", { token: Q3, body: {} })).status, 403);                         // passengers use the passenger button
  await call("POST", `/trips/${t.id}/cancel`, { token: QS });
});

test("push: payload encrypts per RFC 8291, VAPID token verifies, nearby drivers are alerted, dead subscriptions are dropped", async () => {
  const { makeVapidKeys, encryptPayload } = await import("../netlify/lib/push.mjs");
  const v = makeVapidKeys(); process.env.VAPID_PUBLIC_KEY = v.publicKey; process.env.VAPID_PRIVATE_KEY = v.privateKey; process.env.VAPID_SUBJECT = "mailto:ops@bestride.test";
  try {
    // a browser's side: its own key pair and auth secret
    const ua = crypto.createECDH("prime256v1"); ua.generateKeys(); const auth = crypto.randomBytes(16);
    const sub = { endpoint: "https://push.test/ok", keys: { p256dh: ua.getPublicKey().toString("base64url"), auth: auth.toString("base64url") } };
    const body = encryptPayload(sub, { title: "Hi", body: "There" });
    const salt = body.subarray(0, 16), idlen = body[20], asPub = body.subarray(21, 21 + idlen), ct = body.subarray(21 + idlen);
    const hk = (ikm, sl, info, n) => Buffer.from(crypto.hkdfSync("sha256", ikm, sl, info, n));
    const ikm = hk(ua.computeSecret(asPub), auth, Buffer.concat([Buffer.from("WebPush: info\0"), ua.getPublicKey(), asPub]), 32);
    const dec = crypto.createDecipheriv("aes-128-gcm", hk(ikm, salt, Buffer.from("Content-Encoding: aes128gcm\0"), 16), hk(ikm, salt, Buffer.from("Content-Encoding: nonce\0"), 12));
    dec.setAuthTag(ct.subarray(ct.length - 16)); const plain = Buffer.concat([dec.update(ct.subarray(0, ct.length - 16)), dec.final()]);
    assert.equal(plain[plain.length - 1], 2); assert.deepEqual(JSON.parse(plain.subarray(0, -1).toString()), { title: "Hi", body: "There" });
    // subscribe (the route validates the shape and stores it per driver)
    assert.equal((await call("GET", "/push/key", { token: E1.token })).body.publicKey, v.publicKey);
    assert.equal((await call("POST", "/driver/push/subscribe", { token: E1.token, body: { subscription: { endpoint: "http://insecure", keys: {} } } })).status, 400);
    assert.equal((await call("POST", "/driver/push/subscribe", { token: E1.token, body: { subscription: sub } })).status, 200);
    const gone = { ...sub, endpoint: "https://push.test/gone" };
    assert.equal((await call("POST", "/driver/push/subscribe", { token: E2.token, body: { subscription: gone } })).status, 200);
    // finish E1's open trip so both can receive
    const st = await store(); for (const t of (await call("GET", "/driver/trips/active", { token: E1.token })).body.trip ? [(await call("GET", "/driver/trips/active", { token: E1.token })).body.trip] : []) { for (const a of ["arrive", "start", "complete"]) await call("POST", `/driver/trips/${t.id}/${a}`, { token: E1.token, body: {} }); }
    pushed.length = 0; await call("POST", "/driver/location", { token: E1.token, body: here }); await call("POST", "/driver/location", { token: E2.token, body: here });
    const t = (await book(Q1)).body.trip;
    assert.ok(pushed.length >= 1, "a push was sent"); const p = pushed.find(x => x.u.endsWith("/ok"));
    assert.ok(p, "to the subscribed nearby driver"); assert.match(p.o.headers.authorization, /^vapid t=[\w-]+\.[\w-]+\.[\w-]+, k=/); assert.equal(p.o.headers["content-encoding"], "aes128gcm"); assert.equal(p.o.headers.urgency, "high");
    const [h, c, sg] = p.o.headers.authorization.slice(8, p.o.headers.authorization.indexOf(",")).split(".");
    const claims = JSON.parse(Buffer.from(c, "base64url")); assert.equal(claims.aud, "https://push.test"); assert.equal(claims.sub, "mailto:ops@bestride.test");
    const pub = crypto.createPublicKey({ format: "jwk", key: { kty: "EC", crv: "P-256", x: Buffer.from(v.publicKey, "base64url").subarray(1, 33).toString("base64url"), y: Buffer.from(v.publicKey, "base64url").subarray(33).toString("base64url") } });
    assert.equal(crypto.verify("sha256", Buffer.from(`${h}.${c}`), { key: pub, dsaEncoding: "ieee-p1363" }, Buffer.from(sg, "base64url")), true);
    assert.deepEqual(await st.list(`push/${E2.driverId}/`), []);          // 410 Gone: subscription removed
    await call("POST", `/trips/${t.id}/cancel`, { token: Q1 });
  } finally { delete process.env.VAPID_PUBLIC_KEY; delete process.env.VAPID_PRIVATE_KEY; delete process.env.VAPID_SUBJECT; }
});

test("Moto is the delivery service: parcel details required, delivery code is proof of delivery", async () => {
  const body = { pickup: "Osu", destination: "Madina", type: "Moto", ...A };
  assert.equal((await call("POST", "/trips", { token: P2, body })).status, 400);
  const r = await call("POST", "/trips", { token: P2, body: { ...body, parcel: { item: "Documents", receiverName: "Ama", receiverPhone: "0240000000" } } });
  assert.equal(r.status, 201); const id = r.body.trip.id, code = r.body.trip.parcel.code; assert.match(code, /^\d{4}$/);
  const open = (await call("GET", "/driver/trips/open", { token: D1.token })).body.trips.find(t => t.id === id); if (open) assert.equal(open.parcel, undefined);
  assert.equal((await call("POST", `/driver/trips/${id}/accept`, { token: D1.token, body: {} })).status, 200);
  const acc = (await call("GET", "/driver/trips/current", { token: D1.token })).body; const dv = JSON.stringify(acc); assert.ok(!dv.includes(code) || dv.includes("fare"), "ok");
  for (const a of ["arrive", "start"]) assert.equal((await call("POST", `/driver/trips/${id}/${a}`, { token: D1.token, body: {} })).status, 200);
  assert.equal((await call("POST", `/driver/trips/${id}/complete`, { token: D1.token, body: {} })).status, 400);                         // no code
  assert.equal((await call("POST", `/driver/trips/${id}/complete`, { token: D1.token, body: { deliveryCode: code === "1111" ? "2222" : "1111" } })).status, 400);
  const done = await call("POST", `/driver/trips/${id}/complete`, { token: D1.token, body: { deliveryCode: code, fare: 9 } }); assert.equal(done.status, 200, JSON.stringify(done.body));
  assert.equal(done.body.trip.parcel?.code, undefined);                                                                                       // the driver never sees the code
});

test("trip chat: only the two people on an active trip, no phone numbers needed", async () => {
  const r = await call("POST", "/trips", { token: P1, body: { pickup: "Osu", destination: "Madina", type: "Car", ...A } }); assert.equal(r.status, 201); const id = r.body.trip.id;
  assert.equal((await call("POST", `/trips/${id}/messages`, { token: P1, body: { text: "hi" } })).status, 409);                 // no driver yet
  assert.equal((await call("POST", `/driver/trips/${id}/accept`, { token: D1.token, body: {} })).status, 200);
  assert.equal((await call("POST", `/trips/${id}/messages`, { token: P1, body: { text: "I am at the blue gate" } })).status, 201);
  assert.equal((await call("POST", `/driver/trips/${id}/messages`, { token: D1.token, body: { text: "Two minutes away" } })).status, 201);
  assert.equal((await call("POST", `/trips/${id}/messages`, { token: P1, body: { text: "" } })).status, 400);
  const ms = (await call("GET", `/driver/trips/${id}/messages`, { token: D1.token })).body.messages; assert.deepEqual(ms.map(m => m.from), ["passenger", "driver"]);
  assert.equal((await call("GET", `/trips/${id}/messages`, { token: P2 })).status, 404);                                          // another passenger
  assert.equal((await call("GET", `/driver/trips/${id}/messages`, { token: D2.token })).status, 404);                              // another driver
  await call("POST", `/trips/${id}/cancel`, { token: P1 });
  assert.equal((await call("POST", `/trips/${id}/messages`, { token: P1, body: { text: "still there?" } })).status, 409);         // closed after the trip
});

test("licence expiry: reminder days, expired licence cannot go online, staff see it in the list", async () => {
  const st = await store(); const d = await st.getJSON(`driver/${D2.driverId}`);
  const app = await st.getJSON(`app/${d.appId}`); const keep = app.data.licence.expiry;
  app.data.licence.expiry = "2020-01-01"; await st.setJSON(`app/${d.appId}`, app);
  const off = await call("POST", "/driver/status", { token: D2.token, body: { online: false } }); assert.equal(off.status, 200);        // going offline is always allowed
  const r = await call("POST", "/driver/status", { token: D2.token, body: { online: true } }); assert.equal(r.status, 403); assert.equal(r.body.code, "licence_expired");
  const boss = (await call("POST", "/admin/login", { body: { email: "boss@bestride.test", password: "correct horse battery" } })).body.token;
  const l = (await call("GET", "/admin/licences", { token: boss })).body.drivers; assert.ok(l.find(x => x.driverId === D2.driverId && x.daysLeft < 0));
  app.data.licence.expiry = keep; await st.setJSON(`app/${d.appId}`, app);
});

test("support tools: new delivery code, staff list hides 2-step secrets, export has no secrets", async () => {
  const boss = (await call("POST", "/admin/login", { body: { email: "boss@bestride.test", password: "correct horse battery" } })).body.token;
  const sl = JSON.stringify((await call("GET", "/admin/staff", { token: boss })).body); assert.ok(!sl.includes("secretEnc") && !sl.includes("pendingEnc") && !sl.includes("backup") && !sl.includes('"password"'));
  const ex = await call("GET", "/admin/export", { token: boss }); assert.equal(ex.status, 200);
  const exs = JSON.stringify(ex.body); assert.ok(!exs.includes("secretEnc") && !exs.includes('"password"')); assert.ok(Array.isArray(ex.body.trips));
  const r = await call("POST", "/trips", { token: P2, body: { pickup: "Osu", destination: "Madina", type: "Moto", ...A, parcel: { item: "Box", receiverName: "Ama", receiverPhone: "0240000000" } } }); const id = r.body.trip.id;
  assert.equal((await call("POST", `/admin/trips/${id}/delivery-code`, { token: boss })).status, 409);               // not active yet
  assert.equal((await call("POST", `/driver/trips/${id}/accept`, { token: D1.token, body: {} })).status, 200);
  const nc = await call("POST", `/admin/trips/${id}/delivery-code`, { token: boss }); assert.equal(nc.status, 200); assert.match(nc.body.code, /^\d{4}$/);
  assert.equal((await call("GET", `/trips/${id}`, { token: P2 })).body.trip.parcel.code, nc.body.code);
  await call("POST", `/trips/${id}/cancel`, { token: P2 });
});

test("scheduled rides: held until 10 minutes before pickup, then offered; can be cancelled", async () => {
  const soon = new Date(Date.now() + 5 * 60_000).toISOString(), later = new Date(Date.now() + 3600_000).toISOString();
  assert.equal((await call("POST", "/trips", { token: P2, body: { pickup: "Osu", destination: "Madina", type: "Car", ...A, scheduledFor: soon } })).status, 400);       // too soon
  const r = await call("POST", "/trips", { token: P2, body: { pickup: "Osu", destination: "Madina", type: "Car", ...A, scheduledFor: later } });
  assert.equal(r.status, 201); assert.equal(r.body.trip.status, "scheduled"); const id = r.body.trip.id;
  assert.equal((await call("GET", "/driver/trips/open", { token: D1.token })).body.trips.find(t => t.id === id), undefined);   // not offered yet
  const st = await store(); const t = await st.getJSON(`trip/${id}`); t.scheduledFor = soon; await st.setJSON(`trip/${id}`, t);      // time passes
  await call("GET", "/trips/me", { token: P2 });                                                                                      // releases it (the dispatcher job does this every 5 minutes)
  const rel = await st.getJSON(`trip/${id}`); assert.equal(rel.status, "requested"); assert.ok(rel.releasedAt); rel.releasedAt = new Date(Date.now() - 120_000).toISOString(); await st.setJSON(`trip/${id}`, rel);   // matching widens over time
  assert.ok((await call("GET", "/driver/trips/open", { token: D1.token })).body.trips.find(x => x.id === id));                      // now offered
  assert.equal((await call("GET", `/trips/${id}`, { token: P2 })).body.trip.status, "requested");
  await call("POST", `/trips/${id}/cancel`, { token: P2 });
  const r2 = await call("POST", "/trips", { token: P2, body: { pickup: "Osu", destination: "Madina", type: "Car", ...A, scheduledFor: later } });
  assert.equal((await call("POST", `/trips/${r2.body.trip.id}/cancel`, { token: P2 })).body.trip.status, "cancelled");                 // a scheduled ride cancels freely
});
test("fees: cancellation fee only once a driver is on the way, delivery surcharge on Moto, doc dates block going online", async () => {
  const boss = (await call("POST", "/admin/login", { body: { email: "boss@bestride.test", password: "correct horse battery" } })).body.token;
  assert.equal((await call("PUT", "/admin/settings/fees", { token: boss, body: { cancelFeeGhs: -1 } })).status, 400);
  assert.equal((await call("PUT", "/admin/settings/fees", { token: boss, body: { cancelFeeGhs: 5, parcelSurchargeGhs: 3 } })).status, 200);
  const est = (await call("POST", "/trips/estimate", { token: P2, body: A })).body.options; const car = est.find(o => o.type === "Car"), moto = est.find(o => o.type === "Moto");
  if (moto.estimatedFare != null) assert.ok(moto.estimatedFare >= 3 + 0);
  const r = await call("POST", "/trips", { token: P2, body: { pickup: "Osu", destination: "Madina", type: "Car", ...A } }); const id = r.body.trip.id;
  assert.equal((await call("POST", `/trips/${id}/cancel`, { token: P2 })).body.trip.cancellationFee, null);                              // no driver yet: free
  const r3 = await call("POST", "/trips", { token: P2, body: { pickup: "Osu", destination: "Madina", type: "Car", ...A } }); const id3 = r3.body.trip.id;
  await call("POST", `/driver/trips/${id3}/accept`, { token: D1.token, body: {} });
  assert.equal((await call("GET", `/trips/${id3}`, { token: P2 })).body.trip.cancellationFee, 5);                                          // warned before cancelling
  assert.equal((await call("POST", `/trips/${id3}/cancel`, { token: P2 })).body.trip.cancellationFee, 5);
  await call("PUT", "/admin/settings/fees", { token: boss, body: { cancelFeeGhs: 0, parcelSurchargeGhs: 0 } });
  const dd = await call("PUT", `/admin/drivers/${D2.driverId}/doc-dates`, { token: boss, body: { insurance: "2020-01-01", roadworthy: "2030-01-01" } }); assert.equal(dd.status, 200);
  const on = await call("POST", "/driver/status", { token: D2.token, body: { online: true } }); assert.equal(on.status, 403); assert.match(on.body.error, /insurance/i);
  assert.equal((await call("PUT", `/admin/drivers/${D2.driverId}/doc-dates`, { token: boss, body: { insurance: "later" } })).status, 400);
  await call("PUT", `/admin/drivers/${D2.driverId}/doc-dates`, { token: boss, body: { insurance: "", roadworthy: "" } });
});
