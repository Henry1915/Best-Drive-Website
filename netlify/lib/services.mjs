import crypto from "node:crypto";
import { store, listJSON } from "./store.mjs";
import { cfg, HttpError, sortableId, nowIso, hmac } from "./util.mjs";

// ---- audit log: who did what, when ----
export async function audit(actor, action, target, detail = {}) {
  const s = await store();
  const id = sortableId("AUD");
  await s.setJSON(`audit/${id}`, { id, at: nowIso(), actor, action, target, detail });
}

// ---- SMS (OTP and notifications). Providers: arkesel, console (dev only) ----
export async function sendSms(phone, message) {
  const provider = cfg("SMS_PROVIDER", "");
  if (provider === "arkesel") {
    const r = await fetch("https://sms.arkesel.com/api/v2/sms/send", {
      method: "POST",
      headers: { "api-key": process.env.SMS_API_KEY || "", "content-type": "application/json" },
      body: JSON.stringify({ sender: cfg("SMS_SENDER", "BestRide"), message, recipients: [phone.replace("+", "")] }),
    });
    if (!r.ok) throw new HttpError(502, "Could not send the text message. Try again shortly.");
    return;
  }
  if (provider === "console") { console.log(`[sms:dev] to ${phone}: ${message}`); return; }
  throw new HttpError(503, "Text messages are not set up yet. Set SMS_PROVIDER and SMS_API_KEY.");
}
import { pushToDriver } from "./push.mjs";
export async function notify(userId, subject, message) {
  const s = await store();
  const id = sortableId("NTF");
  await s.setJSON(`notification/${userId}/${id}`, { id, userId, subject, message, at: nowIso(), read: false });
  const u = await s.getJSON(`user/${userId}`);
  if (u?.driverId) await pushToDriver(u.driverId, { title: subject, body: message, tag: "note-" + id, url: "./" }, { urgency: "normal", ttl: 3600 });
  if (u?.phone && cfg("SMS_PROVIDER", "")) { try { await sendSms(u.phone, `Best Ride: ${message}`); } catch {} }
}

// ---- OTP ----
export async function requestOtp(phone, purpose) {
  const s = await store();
  const key = `otp/${phone}`;
  const cur = await s.getJSON(key);
  const now = Date.now();
  if (cur && cur.sentCount >= 5 && now - cur.windowStart < 3600_000) throw new HttpError(429, "Too many codes requested. Try again in an hour.");
  if (cur && now - cur.lastSent < 30_000) throw new HttpError(429, "Wait 30 seconds before asking for another code.");
  const code = String(crypto.randomInt(0, 1_000_000)).padStart(6, "0");
  const fresh = !cur || now - cur.windowStart >= 3600_000;
  await s.setJSON(key, {
    hash: hmac(phone + ":" + code), exp: now + 10 * 60_000, tries: 0, purpose,
    lastSent: now, windowStart: fresh ? now : cur.windowStart, sentCount: fresh ? 1 : cur.sentCount + 1,
  });
  if (cfg("OTP_DEV_ECHO", "") === "true") return code; // never enable in production
  await sendSms(phone, `Your Best Ride code is ${code}. It expires in 10 minutes. Do not share it.`);
  return null;
}
export async function verifyOtp(phone, code) {
  const s = await store();
  const key = `otp/${phone}`;
  const o = await s.getJSON(key);
  if (!o || o.exp < Date.now()) throw new HttpError(400, "That code has expired. Ask for a new one.");
  if (o.tries >= 5) throw new HttpError(429, "Too many wrong codes. Ask for a new one.");
  const ok = crypto.timingSafeEqual(Buffer.from(o.hash), Buffer.from(hmac(phone + ":" + String(code || "").trim())));
  if (!ok) { o.tries++; await s.setJSON(key, o); throw new HttpError(400, "That code does not match."); }
  await s.del(key);
  return o.purpose;
}

// ---- permanent Driver IDs. Uniqueness comes from claiming a key atomically. ----
export async function issueDriverId(userId) {
  const s = await store();
  const prefix = cfg("DRIVER_ID_PREFIX", "BR-");
  for (let n = (await s.list("driverid/")).length + 1; n < 10_000_000; n++) {
    const id = prefix + String(n).padStart(6, "0");
    if (await s.createIfAbsent(`driverid/${id}`, { userId, at: nowIso() })) return id;
  }
  throw new HttpError(500, "Could not issue a Driver ID");
}

// ---- duplicate guard: one identity number / licence / vehicle per approved driver ----
export const idxKey = (kind, value) => `idx/${kind}/${hmac(String(value).toUpperCase().replace(/[\s-]/g, ""))}`;

// ---- Paystack (reactivation fee) ----
export async function paystackInit({ email, amountGhs, reference, callbackUrl, metadata }) {
  const sk = process.env.PAYSTACK_SECRET_KEY;
  if (!sk) throw new HttpError(503, "Payments are not set up yet. Set PAYSTACK_SECRET_KEY.");
  const r = await fetch("https://api.paystack.co/transaction/initialize", {
    method: "POST",
    headers: { Authorization: `Bearer ${sk}`, "content-type": "application/json" },
    body: JSON.stringify({ email, amount: Math.round(amountGhs * 100), currency: "GHS", reference, callback_url: callbackUrl, metadata }),
  });
  const j = await r.json().catch(() => ({}));
  if (!r.ok || !j.status) throw new HttpError(502, "The payment provider could not start the payment.");
  return j.data; // { authorization_url, access_code, reference }
}
export function paystackSignatureOk(rawBody, signature) {
  const sk = process.env.PAYSTACK_SECRET_KEY;
  if (!sk || !signature) return false;
  const expected = crypto.createHmac("sha512", sk).update(rawBody).digest("hex");
  const a = Buffer.from(expected), b = Buffer.from(signature);
  return a.length === b.length && crypto.timingSafeEqual(a, b);
}

// ---- file checks ----
export function sniffMime(buf) {
  if (buf.length > 3 && buf[0] === 0xff && buf[1] === 0xd8) return "image/jpeg";
  if (buf.length > 8 && buf.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))) return "image/png";
  if (buf.length > 12 && buf.subarray(0, 4).toString() === "RIFF" && buf.subarray(8, 12).toString() === "WEBP") return "image/webp";
  if (buf.length > 4 && buf.subarray(0, 4).toString() === "%PDF") return "application/pdf";
  return null;
}

// ---- face comparison. Provider is chosen by the business (not decided yet). ----
// If FACE_VERIFY_URL is set, the selfie and the approved registration photo are posted as base64 to that service,
// which must answer {"match": true|false, "score": number}. Without it, the check only captures the photo ("capture-only").
// AWS Signature Version 4 (used for Rekognition). Written out here so no AWS SDK has to be installed.
export function sigV4({ method, host, path = "/", query = "", headers = {}, body = "", region, service, accessKey, secretKey, amzDate }) {
  const h = (k, d) => crypto.createHmac("sha256", k).update(d).digest();
  const sha = d => crypto.createHash("sha256").update(d).digest("hex");
  const date = amzDate.slice(0, 8), all = { host, "x-amz-date": amzDate, ...headers };
  const names = Object.keys(all).map(x => x.toLowerCase()).sort();
  const canonH = names.map(n => `${n}:${String(Object.entries(all).find(([k]) => k.toLowerCase() === n)[1]).trim()}\n`).join("");
  const canon = [method, path, query, canonH, names.join(";"), sha(body)].join("\n");
  const scope = `${date}/${region}/${service}/aws4_request`;
  const sts = ["AWS4-HMAC-SHA256", amzDate, scope, sha(canon)].join("\n");
  const key = h(h(h(h("AWS4" + secretKey, date), region), service), "aws4_request");
  const signature = crypto.createHmac("sha256", key).update(sts).digest("hex");
  return { signature, authorization: `AWS4-HMAC-SHA256 Credential=${accessKey}/${scope}, SignedHeaders=${names.join(";")}, Signature=${signature}` };
}

// Face matching. Providers, in order of preference:
//   1. AWS Rekognition CompareFaces (REKOGNITION_ACCESS_KEY_ID / REKOGNITION_SECRET_ACCESS_KEY / REKOGNITION_REGION)
//   2. a service of your own at FACE_VERIFY_URL that answers {match, score}
//   3. nothing: the selfie is only captured and staff review it (never silently passes in production: see FACE_ALLOW_CAPTURE_ONLY)
export async function faceCompare(selfie, reference) {
  const rk = process.env.REKOGNITION_ACCESS_KEY_ID, rs = process.env.REKOGNITION_SECRET_ACCESS_KEY;
  if (rk && rs) {
    const region = process.env.REKOGNITION_REGION || "eu-west-1", host = `rekognition.${region}.amazonaws.com`, threshold = Number(process.env.FACE_THRESHOLD || 90);
    const body = JSON.stringify({ SourceImage: { Bytes: reference.toString("base64") }, TargetImage: { Bytes: selfie.toString("base64") }, SimilarityThreshold: threshold, QualityFilter: "AUTO" });
    const amzDate = new Date().toISOString().replace(/[:-]|\.\d{3}/g, "");
    const hdr = { "content-type": "application/x-amz-json-1.1", "x-amz-target": "RekognitionService.CompareFaces" };
    const { authorization } = sigV4({ method: "POST", host, headers: hdr, body, region, service: "rekognition", accessKey: rk, secretKey: rs, amzDate });
    let r; try { r = await fetch(`https://${host}/`, { method: "POST", headers: { ...hdr, "x-amz-date": amzDate, authorization }, body, signal: AbortSignal.timeout(15000) }); }
    catch { throw new HttpError(503, "Face verification is unavailable right now. Try again shortly."); }
    const j = await r.json().catch(() => ({}));
    if (r.ok) { const best = (j.FaceMatches || [])[0]; return { match: !!best, score: best ? Math.round(best.Similarity * 10) / 10 : null, method: "rekognition" }; }
    const t = String(j.__type || j.message || "");
    if (r.status === 400 && /InvalidParameter|InvalidImage|ImageTooLarge/i.test(t)) return { match: false, score: null, method: "rekognition", reason: "no_face" };   // no clear face in the photo: the driver retries
    throw new HttpError(503, "Face verification is unavailable right now. Try again shortly.");
  }
  const url = process.env.FACE_VERIFY_URL;
  if (!url) {
    const allow = process.env.FACE_ALLOW_CAPTURE_ONLY;   // unset: allowed while developing, refused on a live Netlify site (CONTEXT=production)
    if (allow === "false" || (allow !== "true" && process.env.CONTEXT === "production")) throw new HttpError(503, "Going online is paused: face verification is not set up yet. Please contact Best Ride support.", { code: "face_not_configured" });
    return { match: true, method: "capture-only" };
  }
  try {
    const r = await fetch(url, { method: "POST", headers: { "content-type": "application/json", authorization: `Bearer ${process.env.FACE_VERIFY_KEY || ""}` },
      body: JSON.stringify({ selfie: selfie.toString("base64"), reference: reference.toString("base64") }), signal: AbortSignal.timeout(15000) });
    const j = await r.json();
    return { match: j.match === true, score: j.score ?? null, method: "provider" };
  } catch { throw new HttpError(503, "Face verification is unavailable right now. Try again shortly."); }
}

// ---- maps: address search and route distance (OpenStreetMap services by default; replace before heavy use) ----
export async function geocode(q) {
  if (cfg("GEOCODER", "nominatim") === "off") throw new HttpError(501, "Address search is not set up yet.");
  const base = cfg("GEOCODER_URL", "https://nominatim.openstreetmap.org");
  const r = await fetch(`${base}/search?format=jsonv2&countrycodes=gh&limit=6&q=${encodeURIComponent(q)}`, { headers: { "user-agent": cfg("GEOCODER_USER_AGENT", "BestRide/1.0"), "accept-language": "en" }, signal: AbortSignal.timeout(6000) }).catch(() => null);
  if (!r?.ok) throw new HttpError(502, "Address search is not available right now.");
  return (await r.json()).map(x => ({ label: x.display_name, lat: Number(x.lat), lng: Number(x.lon) }));
}
export async function reverseGeocode(lat, lng) {
  if (cfg("GEOCODER", "nominatim") === "off") return null;
  const base = cfg("GEOCODER_URL", "https://nominatim.openstreetmap.org");
  const r = await fetch(`${base}/reverse?format=jsonv2&lat=${lat}&lon=${lng}`, { headers: { "user-agent": cfg("GEOCODER_USER_AGENT", "BestRide/1.0"), "accept-language": "en" }, signal: AbortSignal.timeout(6000) }).catch(() => null);
  if (!r?.ok) return null;
  const j = await r.json(); return j.display_name || null;
}
// Road distance from an OSRM-compatible service when ROUTING_URL is set; otherwise a straight-line estimate.
export async function routeDistance(a, b, c, d, fallbackKm) {
  const base = process.env.ROUTING_URL;
  if (base) {
    try {
      const r = await fetch(`${base}/route/v1/driving/${b},${a};${d},${c}?overview=false`, { signal: AbortSignal.timeout(4000) });
      const j = await r.json();
      if (j.routes?.[0]) return { distanceKm: Math.round(j.routes[0].distance / 100) / 10, durationMin: Math.round(j.routes[0].duration / 60), method: "route" };
    } catch {}
  }
  return { distanceKm: fallbackKm, durationMin: null, method: "straight-line" };
}

// Emergency button, shared by passenger and driver. A repeat press within two minutes returns the same report instead of flooding the control centre.
export async function raiseEmergency({ by, role, contact, trip, driverId, message, location }) {
  const s = await store();
  const recent = (await listJSON("report/", { limit: 60 })).find(r => r.type === "Emergency" && r.raisedBy === by && r.status !== "resolved" && Date.now() - Date.parse(r.createdAt) < 120_000);
  if (recent) { if (location && !recent.location) { recent.location = location; await s.setJSON(`report/${recent.id}`, recent); } return recent; }
  const r = { id: sortableId("REP"), type: "Emergency", raisedBy: by, raisedByRole: role, tripId: trip?.id || null, contact, status: "open", createdAt: nowIso(), notes: [],
    message: String(message || `${role === "driver" ? "Driver" : "Passenger"} pressed the emergency button.`).slice(0, 1000), location: location || null, driverId: driverId || trip?.driverId || null };
  await s.setJSON(`report/${r.id}`, r); await audit(by, "emergency.raised", trip?.id || r.id, { role });
  return r;
}
