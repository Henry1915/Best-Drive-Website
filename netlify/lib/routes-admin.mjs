import crypto from "node:crypto";
import { store, listJSON } from "./store.mjs";
import { json, readJson, bad, conflict, notFound, forbidden, HttpError, nowIso, uuid, str, cfg, hmac, todayStr, daysBetween } from "./util.mjs";
import { hashPassword, verifyPassword, verifyToken, signToken, cookieHeader, session, requirePerm, can, TTL, PERMISSIONS } from "./auth.mjs";
import { withLock } from "./lock.mjs";
import { audit, notify, issueDriverId, idxKey } from "./services.mjs";
import { decrypt, encrypt } from "./crypto.mjs";
import { newSecret, verifyCode, otpauthUri, newBackupCodes } from "./totp.mjs";
import { canMove, inactivityStatus, BREAK_MAX_DAYS, BREAK_NOTICE_DAYS } from "./rules.mjs";
import { allBreaks, allDrivers, deactivate, runMaintenance, docStatuses } from "./ops.mjs";
import { derivedStatus, pricing, commissionRate, fees } from "./common.mjs";

const mfaRequired = () => cfg("ADMIN_REQUIRE_2FA", "") === "true";
const totpSecret = st => decrypt(Buffer.from(st.totp.secretEnc, "base64")).toString();
// Checks a 6-digit app code (never the same step twice) or a one-time backup code. Returns true when it is good.
async function checkSecondFactor(s, st, code) {
  const c = String(code || "").trim();
  if (st.totp?.enabled) {
    const step = verifyCode(totpSecret(st), c);
    if (step != null && step > (st.totp.lastStep || 0)) { st.totp.lastStep = step; await s.setJSON(`staff/${st.id}`, st); return true; }
    const h = hmac("backup:" + c.toLowerCase()), i = (st.totp.backup || []).indexOf(h);
    if (i > -1) { st.totp.backup.splice(i, 1); await s.setJSON(`staff/${st.id}`, st); return "backup"; }
  }
  return false;
}
async function staff(req, perm, allowSetup = false) {
  const c = session(req, "admin");
  const st = await (await store()).getJSON(`staff/${c.sub}`);
  if (!st || st.disabled) throw new HttpError(401, "Sign in required");
  if (!allowSetup && mfaRequired() && !st.totp?.enabled) throw new HttpError(403, "Set up two-step sign-in to continue", { code: "mfa_setup_required" });
  const claims = { sub: st.id, staffRole: st.role, email: st.email };
  if (perm) requirePerm(claims, perm);
  return claims;
}
const actor = c => `staff:${c.email}`;
const ipOf = x => x;

async function loadApps() { return listJSON("app/", { limit: 2000, newestFirst: true }); }

// ---------- routes ----------
export const routes = [
  // --- staff sign in ---
  ["POST", "/admin/login", async ({ req }) => {
    const s = await store(); const b = await readJson(req);
    const email = String(b.email || "").trim().toLowerCase(), password = String(b.password || "");
    if (!email || !password) throw bad("Enter your email and password");
    const lockKey = `lock/${hmac(email)}`; const lock = (await s.getJSON(lockKey)) || { fails: 0 };
    if (lock.until && lock.until > Date.now()) throw new HttpError(429, "Too many attempts. Try again in a few minutes.");
    let st = null; const sid = await s.getJSON(`staffByEmail/${hmac(email)}`);
    if (sid) st = await s.getJSON(`staff/${sid}`);
    // First-run bootstrap: the very first superadmin comes from environment variables.
    if (!st && (await s.list("staff/")).length === 0 && process.env.ADMIN_BOOTSTRAP_EMAIL && email === process.env.ADMIN_BOOTSTRAP_EMAIL.toLowerCase() && process.env.ADMIN_BOOTSTRAP_PASSWORD === password) {
      st = { id: uuid(), email, name: "Administrator", role: "superadmin", password: hashPassword(password), createdAt: nowIso() };
      await s.setJSON(`staff/${st.id}`, st); await s.setJSON(`staffByEmail/${hmac(email)}`, st.id);
      await audit("system", "staff.bootstrap", email);
    }
    const ok = st && !st.disabled && verifyPassword(password, st.password);
    if (!ok) {
      lock.fails++; if (lock.fails >= 5) { lock.until = Date.now() + 15 * 60_000; lock.fails = 0; }
      await s.setJSON(lockKey, lock); await audit(`login:${email}`, "admin.login.failed", email);
      throw new HttpError(401, "Email or password is not right.");
    }
    await s.setJSON(lockKey, { fails: 0 });
    if (st.totp?.enabled) {            // password is right: the account still needs its second step before any session exists
      await audit(`staff:${email}`, "admin.login.password_ok", st.id);
      return json({ mfa: true, ticket: signToken({ kind: "admin-mfa", sub: st.id }, 300) });
    }
    await audit(`staff:${email}`, "admin.login", st.id);
    const token = signToken({ kind: "admin", sub: st.id }, TTL.admin);
    const res = json({ token, staff: { id: st.id, email: st.email, name: st.name, role: st.role, permissions: PERMISSIONS[st.role] } });
    res.headers.append("set-cookie", cookieHeader("admin", token)); return res;
  }],
  ["POST", "/admin/login/2fa", async ({ req }) => {
    const s = await store(); const b = await readJson(req);
    const t = verifyToken(b.ticket); if (!t || t.kind !== "admin-mfa") throw new HttpError(401, "Sign in again");
    const st = await s.getJSON(`staff/${t.sub}`); if (!st || st.disabled || !st.totp?.enabled) throw new HttpError(401, "Sign in again");
    const lockKey = `lock/mfa:${st.id}`; const lock = (await s.getJSON(lockKey)) || { fails: 0 };
    if (lock.until && lock.until > Date.now()) throw new HttpError(429, "Too many attempts. Try again in a few minutes.");
    const ok = await checkSecondFactor(s, st, b.code);
    if (!ok) { lock.fails++; if (lock.fails >= 5) { lock.until = Date.now() + 15 * 60_000; lock.fails = 0; } await s.setJSON(lockKey, lock); await audit(`staff:${st.email}`, "admin.login.2fa_failed", st.id); throw new HttpError(401, "That code is not right."); }
    await s.setJSON(lockKey, { fails: 0 }); await audit(`staff:${st.email}`, ok === "backup" ? "admin.login.backup_code" : "admin.login", st.id);
    const token = signToken({ kind: "admin", sub: st.id }, TTL.admin);
    const res = json({ token, staff: { id: st.id, email: st.email, name: st.name, role: st.role, permissions: PERMISSIONS[st.role] }, backupLeft: ok === "backup" ? st.totp.backup.length : undefined });
    res.headers.append("set-cookie", cookieHeader("admin", token)); return res;
  }],
  ["GET", "/admin/me", async ({ req }) => { const c = await staff(req, null, true); const st = await (await store()).getJSON(`staff/${c.sub}`); return json({ email: c.email, role: c.staffRole, permissions: PERMISSIONS[c.staffRole], twoStep: !!st.totp?.enabled, twoStepRequired: mfaRequired() }); }],
  // two-step sign-in set-up: start (shows the key), confirm with a code (returns one-time backup codes), turn off (needs a current code)
  ["POST", "/admin/2fa/setup", async ({ req }) => {
    const c = await staff(req, null, true); const s = await store(); const st = await s.getJSON(`staff/${c.sub}`);
    if (st.totp?.enabled) throw conflict("Two-step sign-in is already on");
    const secret = newSecret(); st.totp = { enabled: false, pendingEnc: encrypt(Buffer.from(secret)).toString("base64") };
    await s.setJSON(`staff/${st.id}`, st); return json({ secret, uri: otpauthUri(secret, st.email) });
  }],
  ["POST", "/admin/2fa/enable", async ({ req }) => {
    const c = await staff(req, null, true); const s = await store(); const b = await readJson(req); const st = await s.getJSON(`staff/${c.sub}`);
    if (!st.totp?.pendingEnc) throw bad("Start set-up first");
    const secret = decrypt(Buffer.from(st.totp.pendingEnc, "base64")).toString(); const step = verifyCode(secret, b.code);
    if (step == null) throw bad("That code is not right. Check the time on your phone and try again.");
    const codes = newBackupCodes();
    st.totp = { enabled: true, secretEnc: st.totp.pendingEnc, lastStep: step, backup: codes.map(x => hmac("backup:" + x)), enabledAt: nowIso() };
    await s.setJSON(`staff/${st.id}`, st); await audit(actor(c), "staff.2fa.enable", st.email);
    return json({ enabled: true, backupCodes: codes });
  }],
  ["POST", "/admin/2fa/disable", async ({ req }) => {
    const c = await staff(req, null, true); const s = await store(); const b = await readJson(req); const st = await s.getJSON(`staff/${c.sub}`);
    if (!st.totp?.enabled) throw conflict("Two-step sign-in is not on");
    if (mfaRequired()) throw forbidden("Two-step sign-in is required for all staff and cannot be turned off");
    if (!verifyPassword(String(b.password || ""), st.password) || !(await checkSecondFactor(s, st, b.code))) throw bad("Password or code is not right");
    delete st.totp; await s.setJSON(`staff/${st.id}`, st); await audit(actor(c), "staff.2fa.disable", st.email); return json({ enabled: false });
  }],
  ["POST", "/admin/staff/:id/2fa-reset", async ({ req, params }) => {   // a super-admin can clear a lost phone; the person re-enrols at next sign-in
    const c = await staff(req, "staff.manage"); const s = await store(); const st = await s.getJSON(`staff/${params.id}`); if (!st) throw notFound();
    delete st.totp; await s.setJSON(`staff/${st.id}`, st); await audit(actor(c), "staff.2fa.reset", st.email); return json({ ok: true });
  }],
  ["GET", "/admin/licences", async ({ req }) => {          // active drivers with a document that has expired or expires within 60 days, soonest first
    await staff(req, "drivers.read"); const s = await store(); const out = [];
    for (const d of (await allDrivers()).filter(x => x.status === "active")) for (const x of await docStatuses(d, s)) if (x.daysLeft <= 60) out.push({ driverId: d.driverId, name: d.name, doc: x.label, expiry: x.expiry, daysLeft: x.daysLeft });
    return json({ drivers: out.sort((a, b) => a.daysLeft - b.daysLeft) });
  }],
  ["PUT", "/admin/drivers/:id/doc-dates", async ({ req, params }) => {      // staff enter the insurance and road-worthiness dates after checking the papers
    const c = await staff(req, "drivers.decide"); const s = await store(); const b = await readJson(req);
    const d = await s.getJSON(`driver/${params.id}`); if (!d) throw notFound();
    const ok = v => v === "" || v == null || /^\d{4}-\d{2}-\d{2}$/.test(v);
    if (!ok(b.insurance) || !ok(b.roadworthy)) throw bad("Dates must look like 2027-03-31");
    d.docDates = { insurance: b.insurance || null, roadworthy: b.roadworthy || null }; d.docReminded = {};
    await s.setJSON(`driver/${d.driverId}`, d); await audit(actor(c), "driver.doc_dates", d.driverId, d.docDates); return json({ docDates: d.docDates });
  }],
  ["GET", "/admin/settings/fees", async ({ req }) => { await staff(req, "pricing.manage"); return json(await fees()); }],
  ["PUT", "/admin/settings/fees", async ({ req }) => {
    const c = await staff(req, "pricing.manage"); const st = await store(); const b = await readJson(req);
    const n = (v, name) => { const x = Number(v === "" || v == null ? 0 : v); if (!Number.isFinite(x) || x < 0 || x > 1000) throw bad(`${name} must be a number from 0 to 1000`); return Math.round(x * 100) / 100; };
    const rec = { cancelFeeGhs: n(b.cancelFeeGhs, "Cancellation fee"), parcelSurchargeGhs: n(b.parcelSurchargeGhs, "Delivery surcharge"), updatedAt: nowIso(), updatedBy: c.email };
    await st.setJSON("settings/fees", rec); await audit(actor(c), "settings.fees", "fees", rec); return json(rec);
  }],
  ["GET", "/admin/staff", async ({ req }) => { await staff(req, "staff.manage"); const l = await listJSON("staff/", { limit: 200 }); return json({ staff: l.map(({ password, totp, ...x }) => ({ ...x, totp: { enabled: !!totp?.enabled } })) }); }],
  ["POST", "/admin/staff", async ({ req }) => {
    const c = await staff(req, "staff.manage"); const s = await store(); const b = await readJson(req);
    const email = str(b.email, "Email").toLowerCase(), role = String(b.role);
    if (!PERMISSIONS[role]) throw bad("Unknown role");
    if (String(b.password || "").length < 12) throw bad("Use a password of at least 12 characters");
    const st = { id: uuid(), email, name: str(b.name, "Name"), role, password: hashPassword(b.password), createdAt: nowIso() };
    if (!(await s.createIfAbsent(`staffByEmail/${hmac(email)}`, st.id))) throw conflict("A staff member with this email already exists");
    await s.setJSON(`staff/${st.id}`, st); await audit(actor(c), "staff.create", email, { role });
    return json({ staff: { id: st.id, email, role } }, 201);
  }],

  // --- overview ---
  ["GET", "/admin/overview", async ({ req }) => {
    const c = await staff(req, "overview.read"); const s = await store();
    const trips = await listJSON("trip/", { limit: 500 }); const today = todayStr();
    const drivers = await allDrivers(); const apps = await loadApps(); const breaks = await allBreaks(); const reports = await listJSON("report/", { limit: 500 });
    const comm = await listJSON("commission/", { limit: 2000 });
    const sum = st => Math.round(comm.filter(x => x.status === st).reduce((a, x) => a + x.amountGhs, 0) * 100) / 100;
    const fresh = Date.now() - 15 * 60_000;
    const alerts = await connectivityAlerts();
    const att = {
      applications: apps.filter(a => ["submitted", "under_review"].includes(a.status)).length,
      breaks: breaks.filter(b => b.status === "pending").length, faceReviews: drivers.filter(d => d.face?.status === "manual_review").length,
      reports: reports.filter(r => r.status === "open").length, alerts: alerts.length,
      settlements: (await listJSON("settlement/", { limit: 300 })).filter(x => x.status === "pending").length,
    };
    return json({
      tripsByDay: Array.from({ length: 7 }, (_, i) => { const day = new Date(Date.now() - (6 - i) * 86400_000).toISOString().slice(0, 10); return { date: day, count: trips.filter(t => t.status === "completed" && t.completedAt?.slice(0, 10) === day).length, fares: Math.round(trips.filter(t => t.status === "completed" && t.completedAt?.slice(0, 10) === day).reduce((a, t) => a + (t.fare || 0), 0) * 100) / 100 }; }),
      tripsByType: ["Car", "Okada", "Moto"].map(type => ({ type, count: trips.filter(t => t.status === "completed" && t.type === type).length })),
      onlineNow: drivers.filter(d => d.online && Date.parse(d.lastOnlineAt || 0) > fresh).length, totalDrivers: drivers.length,
      completedTripsToday: trips.filter(t => t.status === "completed" && t.completedAt?.slice(0, 10) === today).length,
      activeDrivers: drivers.filter(d => d.status === "active" && d.online && Date.parse(d.lastOnlineAt || 0) > fresh).length,
      commissionCollectedGhs: sum("paid"), commissionPendingGhs: sum("due"), commissionAwaitingGhs: sum("pending_confirmation"), attention: att, needsAttention: Object.values(att).reduce((a, b) => a + b, 0),
    });
  }],

  // --- drivers and applications ---
  ["GET", "/admin/drivers", async ({ req, url }) => {
    await staff(req, "drivers.read"); const s = await store();
    const q = (url.searchParams.get("q") || "").toLowerCase(), status = url.searchParams.get("status");
    const apps = await loadApps(); const out = [];
    for (const a of apps) {
      const d = a.driverId ? await s.getJSON(`driver/${a.driverId}`) : null;
      const row = { id: a.id, driverId: a.driverId || null, name: a.data?.personal?.fullName || "(no name yet)", phone: a.data?.personal?.phone, vehicleType: a.data?.vehicle?.type || null, status: derivedStatus(a, d), submittedAt: a.submittedAt || null };
      if (a.status === "draft") continue;
      if (status && row.status !== status) continue;
      if (q && ![row.id, row.driverId, row.name, row.phone].some(v => String(v || "").toLowerCase().includes(q))) continue;
      out.push(row);
    }
    return json({ drivers: out });
  }],
  ["GET", "/admin/applications/:id", async ({ req, params }) => {
    const c = await staff(req, "drivers.read"); const s = await store();
    const a = await s.getJSON(`app/${params.id}`); if (!a) throw notFound();
    const d = a.driverId ? await s.getJSON(`driver/${a.driverId}`) : null;
    await audit(actor(c), "application.view", a.id);
    const canSeeDocs = can(c.staffRole, "documents.read");
    return json({ application: { ...a, status: derivedStatus(a, d), docs: Object.fromEntries(Object.entries(a.docs).map(([k, v]) => [k, v.map((f, i) => ({ name: f.name, size: f.size, mime: f.mime, url: canSeeDocs ? `/api/admin/documents/${a.id}/${k}/${i}` : null }))])) }, driver: d });
  }],
  ["GET", "/admin/documents/:appId/:type/:i", async ({ req, params }) => {
    const c = await staff(req, "documents.read"); const s = await store();
    const a = await s.getJSON(`app/${params.appId}`); const f = a?.docs?.[params.type]?.[Number(params.i)];
    if (!f) throw notFound();
    const enc = await s.getBytes(f.key); if (!enc) throw notFound();
    await audit(actor(c), "document.view", a.id, { type: params.type });
    return new Response(decrypt(enc), { headers: { "content-type": f.mime, "content-disposition": "inline", "cache-control": "no-store", "x-content-type-options": "nosniff" } });
  }],
  ["POST", "/admin/applications/:id/decision", async ({ req, params }) => {
    const c = await staff(req, "drivers.decide"); const s = await store(); const b = await readJson(req);
    const a = await s.getJSON(`app/${params.id}`); if (!a) throw notFound();
    const map = { review: "under_review", correction: "needs_correction", approve: "approved", reject: "rejected" };
    const to = map[b.decision]; if (!to) throw bad("Decision must be review, correction, approve or reject");
    if (!canMove(a.status, to)) throw conflict(`An application that is ${a.status} cannot be moved to ${to}`);
    const reason = String(b.reason || "").trim();
    if (["correction", "reject"].includes(b.decision) && !reason) throw bad("A reason is required. The applicant will see it.");
    if (to === "approved") {
      // Claim unique identity, licence and vehicle so nobody is approved twice.
      const claims = [idxKey("ghanacard", a.data.identity.ghanaCard), idxKey("licence", a.data.licence.number), idxKey("vehicle", a.data.vehicle.registration)];
      const made = [];
      for (const k of claims) {
        if (await s.createIfAbsent(k, { appId: a.id })) made.push(k);
        else if ((await s.getJSON(k))?.appId !== a.id) { for (const m of made) await s.del(m); throw conflict("Another approved driver already uses this Ghana Card, licence or vehicle registration. Check for a duplicate."); }
      }
      const user = await s.getJSON(`user/${a.userId}`);
      const driverId = a.driverId || await issueDriverId(a.userId);
      const driver = { driverId, userId: a.userId, appId: a.id, name: a.data.personal.fullName, phone: user.phone, email: a.data.personal.email || null, vehicleType: a.data.vehicle.type, status: "active", createdAt: nowIso(), activatedAt: nowIso(), lastOnlineAt: null };
      await s.setJSON(`driver/${driverId}`, driver);
      user.roles = [...new Set([...user.roles, "driver"])]; user.driverId = driverId; await s.setJSON(`user/${user.id}`, user);
      a.driverId = driverId;
    }
    if (to === "needs_correction") a.correction = { reason, at: nowIso() };
    if (to === "rejected") { a.rejection = { reason, at: nowIso() }; a.canResubmit = b.canResubmit !== false; }
    a.status = to; a.updatedAt = nowIso();
    a.history.push({ at: nowIso(), status: to, by: actor(c), reason: reason || undefined });
    await s.setJSON(`app/${a.id}`, a);
    await audit(actor(c), `application.${b.decision}`, a.id, { reason, driverId: a.driverId });
    const msgs = { approved: `You are approved. Your permanent Driver ID is ${a.driverId}.`, rejected: `Your application was not approved. Reason: ${reason}`, needs_correction: `We need a correction: ${reason}`, under_review: "Your application is now under review." };
    await notify(a.userId, "Application update", msgs[to]);
    return json({ application: { id: a.id, status: a.status, driverId: a.driverId || null } });
  }],
  ["POST", "/admin/drivers/:driverId/deactivate", async ({ req, params }) => {
    const c = await staff(req, "inactivity.manage"); const s = await store(); const b = await readJson(req);
    const d = await s.getJSON(`driver/${params.driverId}`); if (!d) throw notFound();
    await deactivate(d, str(b.reason, "Reason", { max: 300 }), actor(c)); return json({ ok: true });
  }],
  ["POST", "/admin/drivers/:driverId/reactivate", async ({ req, params }) => {   // after a verified manual payment (for example mobile money outside Paystack)
    const c = await staff(req, "reactivation.verify"); const s = await store(); const b = await readJson(req);
    const d = await s.getJSON(`driver/${params.driverId}`); if (!d) throw notFound(); if (d.status !== "inactive") throw conflict("Driver is not deactivated");
    const ref = str(b.paymentReference, "Payment reference", { max: 80 });
    d.status = "active"; d.activatedAt = nowIso(); d.lastOnlineAt = nowIso(); d.reactivatedAt = nowIso(); await s.setJSON(`driver/${d.driverId}`, d);
    await audit(actor(c), "driver.reactivate.manual", d.driverId, { paymentReference: ref });
    await notify(d.userId, "Account reactivated", "Your account is active again."); return json({ ok: true });
  }],

  // --- temporary breaks ---
  ["GET", "/admin/breaks", async ({ req }) => {
    await staff(req, "breaks.read");
    const l = await allBreaks();
    return json({ breaks: l.map(b => ({ ...b, noticeDays: daysBetween(b.requestedOn, b.start), tooShortNotice: daysBetween(b.requestedOn, b.start) < BREAK_NOTICE_DAYS, tooLong: b.days > BREAK_MAX_DAYS })) });
  }],
  ["POST", "/admin/breaks/:id/decision", async ({ req, params }) => {
    const c = await staff(req, "breaks.decide"); const s = await store(); const b = await readJson(req);
    const br = await s.getJSON(`break/${params.id}`); if (!br) throw notFound();
    if (br.status !== "pending") throw conflict(`This request is already ${br.status}`);
    const reason = String(b.reason || "").trim();
    if (b.decision === "approve") {
      if (br.days > BREAK_MAX_DAYS) throw bad(`A break cannot exceed ${BREAK_MAX_DAYS} days`);
      if (daysBetween(br.requestedOn, br.start) < BREAK_NOTICE_DAYS) throw bad(`Less than ${BREAK_NOTICE_DAYS} days notice was given`);
      if (br.start < todayStr()) throw bad("This break was meant to start in the past");
      br.status = "approved";
    } else if (b.decision === "reject") {
      if (!reason) throw bad("A rejection must include an explanation");
      br.status = "rejected";
    } else throw bad("Decision must be approve or reject");
    br.decidedBy = actor(c); br.decidedAt = nowIso(); br.decisionReason = reason || null;
    await s.setJSON(`break/${br.id}`, br);
    await audit(actor(c), `break.${b.decision}`, br.id, { reason, driverId: br.driverId });
    await notify(br.userId, "Break request", br.status === "approved" ? `Your break from ${br.start} to ${br.end} is approved. The inactivity count is paused until it ends.` : `Your break request was not approved. Reason: ${reason}`);
    return json({ break: br });
  }],

  // --- inactivity ---
  ["GET", "/admin/inactivity", async ({ req }) => {
    await staff(req, "inactivity.manage");
    const breaks = await allBreaks(); const drivers = (await allDrivers()).filter(d => d.status === "active");
    return json({ enforcement: cfg("INACTIVITY_ENFORCE", "false") === "true", drivers: drivers.map(d => ({ driverId: d.driverId, name: d.name, lastOnlineAt: d.lastOnlineAt, ...inactivityStatus(d, breaks) })) });
  }],
  ["POST", "/admin/inactivity/run", async ({ req }) => {
    const c = await staff(req, "inactivity.manage"); const b = await readJson(req);
    const out = await runMaintenance({ enforce: b.enforce === true, actor: actor(c) });
    await audit(actor(c), "inactivity.run", "all", { enforce: b.enforce === true, ...out }); return json(out);
  }],

  // --- trips, commission, reports, alerts, audit ---
  ["GET", "/admin/trips", async ({ req }) => { await staff(req, "trips.read"); return json({ trips: await listJSON("trip/", { limit: 100 }) }); }],
  // support: a sender lost the delivery code, or the driver is locked out after wrong tries. A new code is made, the sender is notified, and the staff member sees it too.
  ["POST", "/admin/trips/:id/delivery-code", async ({ req, params }) => {
    const c = await staff(req, "reports.manage"); const s = await store();
    return withLock(`trip:${params.id}`, async () => {
      const t = await s.getJSON(`trip/${params.id}`); if (!t || !t.parcel) throw notFound();
      if (!["assigned", "arrived", "started"].includes(t.status)) throw conflict("Only an active delivery can get a new code");
      t.parcel.code = String(crypto.randomInt(1000, 10000)); t.parcel.codeTries = 0; await s.setJSON(`trip/${t.id}`, t);
      await notify(t.passengerId, "New delivery code", `Your new delivery code is ${t.parcel.code}. Give it to ${t.parcel.receiverName}.`);
      await audit(actor(c), "trip.delivery_code.reissue", t.id); return json({ code: t.parcel.code });
    });
  }],
  // a full copy of the operational data for backup or accounting. No documents, photos or password hashes.
  ["GET", "/admin/export", async ({ req }) => {
    const c = await staff(req, "staff.manage");
    const strip = ({ password, docs, face, totp, ...x }) => x;
    const data = { exportedAt: nowIso(), exportedBy: c.email, drivers: (await allDrivers()).map(({ face, password, passwordHash, ...x }) => x), trips: await listJSON("trip/", { limit: 5000 }), commissions: await listJSON("commission/", { limit: 5000 }),
      promos: await listJSON("promo/", { limit: 500 }), reports: await listJSON("report/", { limit: 2000 }), staff: (await listJSON("staff/", { limit: 200 })).map(strip) };
    await audit(actor(c), "data.export", "export", { trips: data.trips.length, drivers: data.drivers.length });
    const res = json(data); res.headers.set("content-disposition", `attachment; filename="best-ride-export-${todayStr()}.json"`); return res;
  }],
  ["GET", "/admin/commissions", async ({ req }) => { await staff(req, "commission.read"); return json({ rate: await commissionRate(), commissions: await listJSON("commission/", { limit: 200 }) }); }],
  ["POST", "/admin/commissions/:tripId/paid", async ({ req, params }) => {
    const c = await staff(req, "commission.manage"); const s = await store(); const b = await readJson(req);
    const cm = await s.getJSON(`commission/${params.tripId}`); if (!cm) throw notFound(); if (cm.status === "paid") throw conflict("Already marked as paid");
    if (cm.status === "pending_confirmation") throw conflict("The driver has reported a payment for this trip. Confirm or reject it under Collections.");
    cm.status = "paid"; cm.paidAt = nowIso(); cm.reference = str(b.reference, "Payment reference", { max: 80 }); cm.recordedBy = actor(c);
    await s.setJSON(`commission/${cm.tripId}`, cm); await audit(actor(c), "commission.paid", cm.tripId, { reference: cm.reference }); return json({ commission: cm });
  }],
  ["POST", "/admin/trips/:id/bonus", async ({ req, params }) => {     // bonus on a completed trip, counted in the driver's earnings
    const c = await staff(req, "commission.manage"); const s = await store(); const b = await readJson(req);
    const t = await s.getJSON(`trip/${params.id}`); if (!t || t.status !== "completed") throw notFound("Completed trip not found");
    const amt = Number(b.amount); if (!(amt >= 0 && amt < 10000)) throw bad("Enter a bonus amount in GHS");
    t.bonus = Math.round(amt * 100) / 100; await s.setJSON(`trip/${t.id}`, t);
    await audit(actor(c), "trip.bonus", t.id, { amount: t.bonus, note: String(b.note || "").slice(0, 200) }); return json({ trip: t });
  }],
  ["GET", "/admin/face-reviews", async ({ req }) => {
    await staff(req, "drivers.read");
    const l = (await allDrivers()).filter(d => d.face?.status === "manual_review");
    return json({ reviews: l.map(d => ({ driverId: d.driverId, name: d.name, at: d.face.at, attempts: d.faceFails || 0, method: d.face.method })) });
  }],
  ["GET", "/admin/drivers/:driverId/face-image", async ({ req, params, url }) => {
    const c = await staff(req, "documents.read"); const s = await store();
    const d = await s.getJSON(`driver/${params.driverId}`); if (!d) throw notFound();
    let key, mime = "image/jpeg";
    if (url.searchParams.get("which") === "reference") { const a = await s.getJSON(`app/${d.appId}`); const f = a?.docs?.selfie?.[0]; key = f?.key; mime = f?.mime || mime; }
    else key = d.face?.key;
    const enc = key && await s.getBytes(key); if (!enc) throw notFound();
    await audit(actor(c), "face.image.view", d.driverId);
    return new Response(decrypt(enc), { headers: { "content-type": mime, "cache-control": "no-store", "x-content-type-options": "nosniff" } });
  }],
  ["POST", "/admin/drivers/:driverId/face-review", async ({ req, params }) => {
    const c = await staff(req, "drivers.decide"); const s = await store(); const b = await readJson(req);
    const d = await s.getJSON(`driver/${params.driverId}`); if (!d || d.face?.status !== "manual_review") throw conflict("No face check is waiting for review");
    const reason = String(b.reason || "").trim();
    if (b.decision === "approve") { d.face.status = "verified"; d.face.used = false; d.face.at = nowIso(); d.faceFails = 0; d.faceBlocked = false; if (d.online) { d.onlineMs = 0; d.face.used = true; } }
    else if (b.decision === "reject") { if (!reason) throw bad("A reason is required"); d.face.status = "failed"; d.faceFails = 0; }
    else throw bad("Decision must be approve or reject");
    d.face.reviewedBy = actor(c); await s.setJSON(`driver/${d.driverId}`, d);
    await audit(actor(c), `face.review.${b.decision}`, d.driverId, { reason });
    await notify(d.userId, "Face check", b.decision === "approve" ? "Your face check was approved. You can go online." : `Your face check was not approved: ${reason}. Please try again.`);
    return json({ ok: true });
  }],
  ["POST", "/admin/commissions/:tripId/exception", async ({ req, params }) => {
    const c = await staff(req, "commission.manage"); const s = await store(); const b = await readJson(req);
    const cm = await s.getJSON(`commission/${params.tripId}`); if (!cm || cm.status !== "due") throw conflict("Nothing due for this trip");
    cm.status = "exception"; cm.exceptionReason = str(b.reason, "Reason", { max: 300 }); cm.recordedBy = actor(c); cm.paidAt = nowIso();
    await s.setJSON(`commission/${cm.tripId}`, cm); await audit(actor(c), "commission.exception", cm.tripId, { reason: cm.exceptionReason }); return json({ commission: cm });
  }],
  ["GET", "/admin/reports", async ({ req }) => { await staff(req, "reports.manage"); return json({ reports: await listJSON("report/", { limit: 200 }) }); }],
  ["POST", "/admin/reports/:id", async ({ req, params }) => {
    const c = await staff(req, "reports.manage"); const s = await store(); const b = await readJson(req);
    const r = await s.getJSON(`report/${params.id}`); if (!r) throw notFound();
    if (["open", "in_progress", "resolved"].includes(b.status)) r.status = b.status;
    if (b.note) r.notes.push({ at: nowIso(), by: actor(c), text: str(b.note, "Note", { max: 1000 }) });
    await s.setJSON(`report/${r.id}`, r); await audit(actor(c), "report.update", r.id, { status: r.status }); return json({ report: r });
  }],
  // fare rules: set by staff, used for estimates and for the final fare on every trip
  ["GET", "/admin/settings/pricing", async ({ req }) => {
    await staff(req, "pricing.manage"); const st = await store(); const saved = await st.getJSON("settings/pricing");
    return json({ rules: saved?.rules || null, updatedAt: saved?.updatedAt || null, updatedBy: saved?.updatedBy || null, fallbackFromEnv: !saved && !!(await pricing()) });
  }],
  // commission rate: one percentage taken from every completed trip. New rate applies to trips completed from now on; past trips keep the rate they were charged at.
  ["GET", "/admin/settings/commission", async ({ req }) => {
    await staff(req, "commission.read"); const saved = await (await store()).getJSON("settings/commission");
    return json({ rate: await commissionRate(), updatedAt: saved?.updatedAt || null, updatedBy: saved?.updatedBy || null, fromSettings: !!saved });
  }],
  ["PUT", "/admin/settings/commission", async ({ req }) => {
    const c = await staff(req, "pricing.manage"); const st = await store(); const b = await readJson(req);
    const pct = Number(b.percent);
    if (!Number.isFinite(pct) || pct < 0 || pct > 50) throw bad("Commission must be a percentage from 0 to 50");
    const prev = await commissionRate();
    const rec = { rate: Math.round(pct * 100) / 10000, updatedAt: nowIso(), updatedBy: c.email };
    await st.setJSON("settings/commission", rec); await audit(actor(c), "settings.commission", "commission", { from: prev, to: rec.rate });
    return json(rec);
  }],
  ["PUT", "/admin/settings/pricing", async ({ req }) => {
    const c = await staff(req, "pricing.manage"); const st = await store(); const b = await readJson(req); const rules = {};
    for (const type of ["Car", "Okada", "Moto"]) {
      const r = b.rules?.[type]; if (!r) continue;
      const v = { base: Number(r.base), perKm: Number(r.perKm), min: Number(r.min) };
      if (Object.values(v).some(x => !Number.isFinite(x) || x < 0 || x > 10000)) throw bad(`${type}: base fare, price per km and minimum fare must be numbers from 0 to 10000`);
      rules[type] = { base: Math.round(v.base * 100) / 100, perKm: Math.round(v.perKm * 100) / 100, min: Math.round(v.min * 100) / 100 };
    }
    if (!Object.keys(rules).length) throw bad("Set the fare for at least one vehicle type");
    const rec = { rules, updatedAt: nowIso(), updatedBy: c.email };
    await st.setJSON("settings/pricing", rec); await audit(actor(c), "settings.pricing", "pricing", rules);
    return json(rec);
  }],
  ["GET", "/admin/live", async ({ req }) => {          // who is online and which trips are running right now
    await staff(req, "drivers.read");
    const drivers = (await listJSON("driver/", { limit: 1000 })).filter(d => d.online).map(d => ({ driverId: d.driverId, name: d.name, vehicleType: d.vehicleType, location: d.location || null, faceBlocked: !!d.faceBlocked }));
    const trips = (await listJSON("trip/", { limit: 300 })).filter(t => ["requested", "assigned", "arrived", "started"].includes(t.status))
      .map(t => ({ id: t.id, status: t.status, type: t.type, pickup: t.pickup, destination: t.destination, pickupCoords: t.pickupCoords || null, destCoords: t.destCoords || null, driverId: t.driverId || null, createdAt: t.createdAt }));
    return json({ drivers, trips, at: nowIso() });
  }],
  ["GET", "/admin/alerts", async ({ req }) => {
    await staff(req, "alerts.read");
    const emergencies = (await listJSON("report/", { limit: 200 })).filter(r => r.type === "Emergency" && r.status !== "resolved").map(r => ({ kind: "emergency", reportId: r.id, tripId: r.tripId, driverId: r.driverId, contact: r.contact, message: r.message, at: r.createdAt, location: r.location }));
    return json({ alerts: [...emergencies, ...(await connectivityAlerts())] });
  }],
  ["GET", "/admin/audit", async ({ req }) => { await staff(req, "audit.read"); return json({ audit: await listJSON("audit/", { limit: 200 }) }); }],
  ["POST", "/admin/maintenance", async ({ req }) => {          // can also be triggered by the scheduled function
    const c = await staff(req, "inactivity.manage"); return json(await runMaintenance({ enforce: false, actor: actor(c) }));
  }],
];

// A driver on an active trip who has been silent for CONNECTIVITY_TIMEOUT_SECONDS (default 120).
async function connectivityAlerts() {
  const limit = Number(cfg("CONNECTIVITY_TIMEOUT_SECONDS", 120)) * 1000;
  const trips = await listJSON("trip/", { limit: 200 });
  return trips.filter(t => ["assigned", "arrived", "started"].includes(t.status) && t.lastHeartbeat && Date.now() - Date.parse(t.lastHeartbeat.at) > limit)
    .map(t => ({ kind: "connectivity", tripId: t.id, driverId: t.driverId, lastConnectedAt: t.lastHeartbeat.at, lastLocation: { lat: t.lastHeartbeat.lat, lng: t.lastHeartbeat.lng } }));
}
