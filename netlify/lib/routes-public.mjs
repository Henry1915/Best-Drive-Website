import { store, listJSON } from "./store.mjs";
import { json, readJson, HttpError, bad, unauthorized, forbidden, notFound, conflict, nowIso, uuid, sortableId, normalizePhone, str, isoDate, cfg, todayStr, addDays } from "./util.mjs";
import { signToken, cookieHeader, session, COOKIE, TTL } from "./auth.mjs";
import { requestOtp, verifyOtp, notify, audit, paystackInit, paystackSignatureOk, sniffMime } from "./services.mjs";
import { encrypt, decrypt } from "./crypto.mjs";
import { validateBreak, canMove, REQUIRED_DOCS, inactivityStatus } from "./rules.mjs";
import { allBreaks } from "./ops.mjs";
import { withLock } from "./lock.mjs";
import { currentUser, currentDriver, derivedStatus, commissionRate, faceGate } from "./common.mjs";

const km = (a, b, c, d) => { const r = x => x * Math.PI / 180, h = Math.sin(r(c - a) / 2) ** 2 + Math.cos(r(a)) * Math.cos(r(c)) * Math.sin(r(d - b) / 2) ** 2; return Math.round(12742 * Math.asin(Math.sqrt(h)) * 10) / 10; };
const num = v => (v === undefined || v === null || v === "" || isNaN(Number(v))) ? null : Number(v);
const MAX_FILE = 4 * 1024 * 1024; // Netlify Functions accept request bodies up to about 6 MB
const DOC_TYPES = ["ghanaCardFront", "ghanaCardBack", "selfie", "licenceFront", "licenceBack", "vehicleDocs", "vehicleAuthorisation"];

// ---------- helpers ----------
const publicApp = a => a && ({
  id: a.id, status: a.status, data: a.data, correction: a.correction || null, canResubmit: a.canResubmit !== false,
  rejection: a.status === "rejected" ? a.rejection : undefined, driverId: a.driverId || null,
  docs: Object.fromEntries(Object.entries(a.docs || {}).map(([k, v]) => [k, v.map(f => ({ name: f.name, size: f.size }))])),
  history: (a.history || []).map(h => ({ at: h.at, status: h.status, reason: h.reason })), submittedAt: a.submittedAt || null,
});

// ---------- validation of the registration data (spec section 4) ----------
export function validateApplication(data, docs) {
  const e = [];
  const need = (cond, msg) => { if (!cond) e.push(msg); };
  const p = data.personal || {}, i = data.identity || {}, l = data.licence || {}, v = data.vehicle || {}, c = data.emergency || {};
  need(p.fullName, "Full legal name is required");
  if (p.dob) { const age = (Date.now() - Date.parse(p.dob)) / 31557600000; need(age >= 18, "Drivers must be 18 or older"); } else e.push("Date of birth is required");
  need(p.address, "Residential address is required");
  need(/^GHA-\d{9}-\d$/i.test(i.ghanaCard || ""), "Ghana Card number must look like GHA-000000000-0");
  need(l.number, "Licence number is required"); need(l.class, "Licence class is required");
  if (l.expiry) need(l.expiry > todayStr(), "Your driving licence has expired"); else e.push("Licence expiry date is required");
  need(["Car", "Okada", "Moto"].includes(v.type), "Vehicle type must be Car, Okada or Moto");
  need(v.registration, "Vehicle registration number is required"); need(v.model, "Vehicle make and model is required"); need(v.colour, "Vehicle colour is required");
  need(["own", "rented"].includes(v.ownership), "Say whether you own the vehicle or it is rented or lent to you");
  need(c.name && c.relationship && c.phone, "Emergency contact name, relationship and phone are required");
  for (const t of REQUIRED_DOCS) need(docs?.[t]?.length, `Missing document: ${t}`);
  if (v.ownership === "rented") need(docs?.vehicleAuthorisation?.length, "Add proof that you are allowed to use this rented vehicle");
  return e;
}
function cleanData(d) {
  const out = {};
  const pick = (obj, keys) => Object.fromEntries(keys.filter(k => obj?.[k] !== undefined).map(k => [k, String(obj[k]).trim().slice(0, 300)]));
  if (d.personal) out.personal = pick(d.personal, ["fullName", "dob", "email", "address"]);
  if (d.identity) out.identity = pick(d.identity, ["ghanaCard"]);
  if (d.licence) out.licence = pick(d.licence, ["number", "class", "expiry"]);
  if (d.vehicle) out.vehicle = pick(d.vehicle, ["type", "registration", "model", "colour", "ownership"]);
  if (d.emergency) { out.emergency = pick(d.emergency, ["name", "relationship"]); if (d.emergency.phone) out.emergency.phone = normalizePhone(d.emergency.phone); }
  return out;
}

function setSession(res, kind, token) { res.headers.append("set-cookie", cookieHeader(kind, token)); return res; }

// ---------- routes ----------
export const routes = [
  ["GET", "/health", async () => json({ ok: true, time: nowIso() })],

  // --- sign in with phone code ---
  ["POST", "/auth/otp/request", async ({ req }) => {
    const b = await readJson(req);
    const phone = normalizePhone(b.phone);
    const purpose = ["applicant", "passenger"].includes(b.purpose) ? b.purpose : "applicant";
    const s = await store();
    const dev = await requestOtp(phone, purpose);
    return json({ sent: true, ...(dev ? { devCode: dev } : {}) });
  }],
  ["POST", "/auth/otp/verify", async ({ req }) => {
    const b = await readJson(req);
    const phone = normalizePhone(b.phone);
    const purpose = await verifyOtp(phone, b.code);
    const s = await store();
    let id = await s.getJSON(`userByPhone/${phone}`);
    let u = id && await s.getJSON(`user/${id}`);
    if (!u) {
      u = { id: uuid(), phone, roles: [], createdAt: nowIso() };
      if (!(await s.createIfAbsent(`userByPhone/${phone}`, u.id))) { id = await s.getJSON(`userByPhone/${phone}`); u = await s.getJSON(`user/${id}`); }
    }
    const role = purpose;
    if (!u.roles.includes(role)) u.roles.push(role);
    if (b.name && !u.name) u.name = str(b.name, "Name", { max: 120 });
    await s.setJSON(`user/${u.id}`, u);
    const token = signToken({ kind: "user", sub: u.id }, TTL.user);
    return setSession(json({ token, user: { id: u.id, phone: u.phone, name: u.name || null, roles: u.roles, driverId: u.driverId || null } }), "user", token);
  }],
  ["POST", "/auth/logout", async () => {
    const r = json({ ok: true }); r.headers.append("set-cookie", cookieHeader("user", null)); r.headers.append("set-cookie", cookieHeader("admin", null)); return r;
  }],
  ["GET", "/me", async ({ req }) => {
    const u = await currentUser(req); const s = await store();
    const appId = await s.getJSON(`appByUser/${u.id}`);
    const a = appId && await s.getJSON(`app/${appId}`);
    const d = u.driverId ? await s.getJSON(`driver/${u.driverId}`) : null;
    return json({ user: { id: u.id, phone: u.phone, name: u.name || null, email: u.email || null, places: u.places || [], roles: u.roles }, application: publicApp(a), driver: d && { driverId: d.driverId, status: d.status } });
  }],

  // --- driver application (spec sections 4 and 5) ---
  ["GET", "/applications/me", async ({ req }) => {
    const u = await currentUser(req); const s = await store();
    const id = await s.getJSON(`appByUser/${u.id}`);
    const a = id && await s.getJSON(`app/${id}`);
    const d = u.driverId ? await s.getJSON(`driver/${u.driverId}`) : null;
    return json({ application: a ? { ...publicApp(a), status: derivedStatus(a, d) } : null });
  }],
  ["PUT", "/applications/me", async ({ req }) => {
    const u = await currentUser(req); const s = await store();
    const b = await readJson(req);
    let id = await s.getJSON(`appByUser/${u.id}`);
    let a = id && await s.getJSON(`app/${id}`);
    if (!a) {
      a = { id: sortableId("APP"), userId: u.id, status: "draft", data: {}, docs: {}, history: [{ at: nowIso(), status: "draft", by: "applicant" }], createdAt: nowIso() };
      if (!(await s.createIfAbsent(`appByUser/${u.id}`, a.id))) throw conflict("Application already exists");
    }
    if (!["draft", "needs_correction"].includes(a.status) && !(a.status === "rejected" && a.canResubmit !== false)) throw conflict("This application can no longer be edited");
    const c = cleanData(b);
    for (const k of Object.keys(c)) a.data[k] = { ...(a.data[k] || {}), ...c[k] };
    a.data.personal = { ...(a.data.personal || {}), phone: u.phone };
    a.updatedAt = nowIso();
    await s.setJSON(`app/${a.id}`, a);
    return json({ application: publicApp(a) });
  }],
  ["POST", "/applications/me/documents", async ({ req }) => {
    const u = await currentUser(req); const s = await store();
    const id = await s.getJSON(`appByUser/${u.id}`);
    const a = id && await s.getJSON(`app/${id}`);
    if (!a) throw conflict("Save your personal details first");
    if (!["draft", "needs_correction", "rejected"].includes(a.status)) throw conflict("Documents can no longer be changed");
    let form; try { form = await req.formData(); } catch { throw bad("Send the file as multipart form data"); }
    const type = String(form.get("type") || "");
    const file = form.get("file");
    if (!DOC_TYPES.includes(type)) throw bad("Unknown document type");
    if (!file || typeof file === "string") throw bad("Attach a file");
    if (file.size > MAX_FILE) throw new HttpError(413, "That file is larger than 4 MB. Take a smaller photo or compress it.");
    const buf = Buffer.from(await file.arrayBuffer());
    const mime = sniffMime(buf);
    if (!mime) throw bad("Only JPG, PNG, WebP or PDF files are accepted");
    const list = type === "vehicleDocs" ? (a.docs[type] || []) : [];
    if (list.length >= 5) throw bad("You can add up to 5 vehicle documents");
    const key = `doc/${a.id}/${type}-${list.length}-${Date.now()}`;
    await s.setBytes(key, encrypt(buf));
    for (const old of (type === "vehicleDocs" ? [] : a.docs[type] || [])) await s.del(old.key);
    a.docs[type] = [...list, { key, name: String(file.name || type).slice(0, 120), mime, size: buf.length, at: nowIso() }];
    a.updatedAt = nowIso();
    await s.setJSON(`app/${a.id}`, a);
    return json({ ok: true, docs: publicApp(a).docs });
  }],
  ["POST", "/applications/me/submit", async ({ req }) => {
    const u = await currentUser(req); const s = await store();
    const id = await s.getJSON(`appByUser/${u.id}`);
    const a = id && await s.getJSON(`app/${id}`);
    if (!a) throw conflict("Start your application first");
    if (!canMove(a.status, "submitted") || (a.status === "rejected" && a.canResubmit === false)) throw conflict(`An application that is ${a.status} cannot be submitted`);
    const errs = validateApplication(a.data, a.docs);
    if (errs.length) throw bad("Please fix these before submitting", { problems: errs });
    a.status = "submitted"; a.submittedAt = nowIso(); a.correction = null; a.updatedAt = nowIso();
    a.history.push({ at: nowIso(), status: "submitted", by: "applicant" });
    await s.setJSON(`app/${a.id}`, a);
    await audit(`user:${u.id}`, "application.submit", a.id);
    return json({ application: publicApp(a), reference: a.id });
  }],

  // --- approved driver account (spec sections 6 and 7) ---
  ["GET", "/driver/me", async ({ req }) => {
    const { d } = await currentDriver(req);
    const breaks = (await allBreaks()).filter(b => b.driverId === d.driverId);
    const payments = await listJSON(`paymentByDriver/${d.driverId}/`, { limit: 20 });
    const fee = cfg("REACTIVATION_FEE_GHS", "");
    return json({
      driver: { driverId: d.driverId, name: d.name, vehicleType: d.vehicleType, status: d.status, online: !!d.online, passwordSet: !!d.passwordHash, deactivation: d.deactivation || null },
      face: { status: d.face?.status || "none", blocked: !!d.faceBlocked, due: faceGate(d) === "face_check_required", onlineMs: d.onlineMs || 0 },
      inactivity: inactivityStatus(d, breaks), breaks,
      reactivation: d.status === "inactive" ? { feeGhs: fee ? Number(fee) : null, paymentsEnabled: !!(fee && process.env.PAYSTACK_SECRET_KEY), payments } : null,
    });
  }],
  ["POST", "/driver/breaks", async ({ req }) => {
    const { d } = await currentDriver(req); const s = await store();
    if (d.status !== "active") throw conflict("Temporary breaks are for active drivers");
    const b = await readJson(req);
    const start = isoDate(b.start, "Start date"), end = isoDate(b.end, "End date"), reason = str(b.reason, "Reason", { max: 500 });
    const { errs, days } = validateBreak(start, end);
    if (errs.length) throw bad(errs.join(" "), { problems: errs });
    const mine = (await allBreaks()).filter(x => x.driverId === d.driverId && ["pending", "approved"].includes(x.status) && x.end >= todayStr());
    if (mine.some(x => !(end < x.start || start > x.end))) throw conflict("You already have a break request that overlaps these dates");
    const br = { id: sortableId("BRK"), driverId: d.driverId, userId: d.userId, name: d.name, start, end, days, reason, status: "pending", requestedAt: nowIso(), requestedOn: todayStr() };
    await s.setJSON(`break/${br.id}`, br);
    await audit(`driver:${d.driverId}`, "break.request", br.id, { start, end });
    return json({ break: br }, 201);
  }],
  ["POST", "/driver/reactivation/checkout", async ({ req, url }) => {
    const { u, d } = await currentDriver(req); const s = await store();
    if (d.status !== "inactive") throw conflict("Your account is already active");
    const fee = Number(cfg("REACTIVATION_FEE_GHS", NaN));
    if (!(fee > 0)) throw new HttpError(409, "The reactivation fee has not been set yet. Contact support.");
    const reference = sortableId("REACT");
    const email = d.email || `${u.phone.replace("+", "")}@${cfg("PAYMENT_EMAIL_DOMAIN", "pay.bestride.example")}`;
    const init = await paystackInit({ email, amountGhs: fee, reference, callbackUrl: `${url.origin}/driver-portal.html`, metadata: { purpose: "reactivation", driverId: d.driverId } });
    const pay = { reference, driverId: d.driverId, userId: u.id, amountGhs: fee, status: "initiated", createdAt: nowIso(), purpose: "reactivation" };
    await s.setJSON(`payment/${reference}`, pay); await s.setJSON(`paymentByDriver/${d.driverId}/${reference}`, pay);
    return json({ reference, authorizationUrl: init.authorization_url });
  }],
  ["POST", "/webhooks/paystack", async ({ req }) => {
    const raw = await req.text();
    if (!paystackSignatureOk(raw, req.headers.get("x-paystack-signature"))) throw new HttpError(401, "Bad signature");
    const ev = JSON.parse(raw); const s = await store();
    if (ev.event === "charge.success") {
      const ref = ev.data?.reference;
      if (ref) await withLock(`payment:${ref}`, async () => {          // Paystack can deliver the same event twice at once: only one may count it
      const pay = await s.getJSON(`payment/${ref}`);
      if (pay && pay.status === "initiated" && ev.data.amount >= Math.round(pay.amountGhs * 100) && ev.data.currency === "GHS") {
        pay.status = "paid"; pay.paidAt = nowIso(); await s.setJSON(`payment/${ref}`, pay); await s.setJSON(`paymentByDriver/${pay.driverId}/${ref}`, pay);
        const d = await s.getJSON(`driver/${pay.driverId}`);
        if (pay.purpose === "commission") {
          await withLock(`commission:${pay.driverId}`, async () => { for (const tid of pay.tripIds || []) { const c = await s.getJSON(`commission/${tid}`); if (c && c.status === "due") { c.status = "paid"; c.paidAt = nowIso(); c.reference = ref; await s.setJSON(`commission/${tid}`, c); } } });
          await audit("system:paystack", "commission.paid", pay.driverId, { reference: ref, amountGhs: pay.amountGhs });
          if (d) await notify(d.userId, "Commission payment", `Your commission payment of GHS ${pay.amountGhs.toFixed(2)} was received.`);
        } else if (d && d.status === "inactive") {
          d.status = "active"; d.activatedAt = nowIso(); d.lastOnlineAt = nowIso(); d.reactivatedAt = nowIso(); await s.setJSON(`driver/${d.driverId}`, d);   // same Driver ID is kept
          await audit("system:paystack", "driver.reactivate", d.driverId, { reference: ref, amountGhs: pay.amountGhs });
          await notify(d.userId, "Account reactivated", "Your payment was received and your account is active again.");
        }
      }
      });
    }
    return json({ received: true });
  }],


  ["POST", "/reports", async ({ req }) => {
    const s = await store(); const b = await readJson(req);
    let contact;
    try { const u = await currentUser(req); contact = u.phone; } catch { contact = normalizePhone(b.phone); }
    const r = { id: sortableId("REP"), type: ["Complaint", "Lost item", "Other"].includes(b.type) ? b.type : "Other", tripId: str(b.tripId, "Trip ID", { optional: true, max: 40 }) || null,
      contact, message: str(b.message, "Message", { max: 2000 }), status: "open", createdAt: nowIso(), notes: [] };
    await s.setJSON(`report/${r.id}`, r);
    return json({ report: { id: r.id } }, 201);
  }],
  ["GET", "/notifications", async ({ req }) => {
    const u = await currentUser(req);
    return json({ notifications: await listJSON(`notification/${u.id}/`, { limit: 30 }) });
  }],
];
