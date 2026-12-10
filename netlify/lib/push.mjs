// Web Push (RFC 8030 delivery, RFC 8291 message encryption, RFC 8292 VAPID), written with node:crypto only.
// Set VAPID_PUBLIC_KEY, VAPID_PRIVATE_KEY and VAPID_SUBJECT (a mailto: or https: contact). `node scripts/make-vapid-keys.mjs` creates a pair.
// Without keys nothing is sent and the Driver App falls back to its on-screen alert while it is open.
import crypto from "node:crypto";
import { store } from "./store.mjs";
import { cfg } from "./util.mjs";

const b64u = b => Buffer.from(b).toString("base64url"), unb64u = s => Buffer.from(String(s), "base64url");
export const pushEnabled = () => !!(cfg("VAPID_PUBLIC_KEY", "") && cfg("VAPID_PRIVATE_KEY", ""));
export const vapidPublicKey = () => cfg("VAPID_PUBLIC_KEY", null);

export function makeVapidKeys() {
  const { privateKey, publicKey } = crypto.generateKeyPairSync("ec", { namedCurve: "prime256v1" });
  const jwk = privateKey.export({ format: "jwk" });
  const pub = Buffer.concat([Buffer.from([4]), unb64u(jwk.x), unb64u(jwk.y)]);
  return { publicKey: b64u(pub), privateKey: jwk.d };
}
function vapidJwt(audience) {
  const pub = unb64u(cfg("VAPID_PUBLIC_KEY", "")), d = cfg("VAPID_PRIVATE_KEY", "");
  const key = crypto.createPrivateKey({ format: "jwk", key: { kty: "EC", crv: "P-256", d, x: b64u(pub.subarray(1, 33)), y: b64u(pub.subarray(33, 65)) } });
  const head = b64u(JSON.stringify({ typ: "JWT", alg: "ES256" })), body = b64u(JSON.stringify({ aud: audience, exp: Math.floor(Date.now() / 1000) + 12 * 3600, sub: cfg("VAPID_SUBJECT", "mailto:support@bestride.example") }));
  const sig = crypto.sign("sha256", Buffer.from(`${head}.${body}`), { key, dsaEncoding: "ieee-p1363" });
  return `${head}.${body}.${b64u(sig)}`;
}
const hkdf = (ikm, salt, info, len) => Buffer.from(crypto.hkdfSync("sha256", ikm, salt, info, len));
// aes128gcm body for one subscriber: salt(16) | record size(4) | key id length(1) | sender public key(65) | ciphertext
export function encryptPayload(sub, payload) {
  const uaPub = unb64u(sub.keys.p256dh), auth = unb64u(sub.keys.auth);
  const ecdh = crypto.createECDH("prime256v1"); ecdh.generateKeys(); const asPub = ecdh.getPublicKey();
  const secret = ecdh.computeSecret(uaPub);
  const ikm = hkdf(secret, auth, Buffer.concat([Buffer.from("WebPush: info\0"), uaPub, asPub]), 32);
  const salt = crypto.randomBytes(16);
  const cek = hkdf(ikm, salt, Buffer.from("Content-Encoding: aes128gcm\0"), 16), nonce = hkdf(ikm, salt, Buffer.from("Content-Encoding: nonce\0"), 12);
  const c = crypto.createCipheriv("aes-128-gcm", cek, nonce);
  const ct = Buffer.concat([c.update(Buffer.concat([Buffer.from(JSON.stringify(payload)), Buffer.from([2])])), c.final(), c.getAuthTag()]);
  const rs = Buffer.alloc(4); rs.writeUInt32BE(4096);
  return Buffer.concat([salt, rs, Buffer.from([asPub.length]), asPub, ct]);
}
export async function sendPush(sub, payload, { ttl = 60, urgency = "high" } = {}) {
  const url = new URL(sub.endpoint);
  const r = await fetch(sub.endpoint, { method: "POST", signal: AbortSignal.timeout(8000), body: encryptPayload(sub, payload), headers: {
    authorization: `vapid t=${vapidJwt(url.origin)}, k=${cfg("VAPID_PUBLIC_KEY", "")}`, "content-encoding": "aes128gcm", "content-type": "application/octet-stream", ttl: String(ttl), urgency } });
  return r.status;
}
const subKey = (driverId, endpoint) => `push/${driverId}/${crypto.createHash("sha256").update(endpoint).digest("hex").slice(0, 32)}`;
export async function saveSubscription(driverId, sub) {
  if (!sub || typeof sub.endpoint !== "string" || !/^https:\/\//.test(sub.endpoint) || !sub.keys?.p256dh || !sub.keys?.auth) return false;
  if (unb64u(sub.keys.p256dh).length !== 65 || unb64u(sub.keys.auth).length < 8) return false;
  await (await store()).setJSON(subKey(driverId, sub.endpoint), { endpoint: sub.endpoint, keys: { p256dh: sub.keys.p256dh, auth: sub.keys.auth }, at: new Date().toISOString() });
  return true;
}
export async function removeSubscription(driverId, endpoint) { await (await store()).del(subKey(driverId, endpoint)); }
// Never throws: a failed alert must not fail a booking. Dead subscriptions (404/410) are removed.
export async function pushToDriver(driverId, payload, opts) {
  if (!pushEnabled() || !driverId) return 0;
  const s = await store(); let sent = 0;
  for (const k of await s.list(`push/${driverId}/`)) {
    const sub = await s.getJSON(k); if (!sub) continue;
    try { const st = await sendPush(sub, payload, opts); if (st === 404 || st === 410) await s.del(k); else if (st < 300) sent++; } catch {}
  }
  return sent;
}
