import crypto from "node:crypto";
import { secret, unauthorized, forbidden, HttpError, cfg } from "./util.mjs";

// ---- passwords (scrypt) ----
export function hashPassword(pw) {
  const salt = crypto.randomBytes(16);
  const h = crypto.scryptSync(pw, salt, 64, { N: 16384, r: 8, p: 1 });
  return `scrypt$${salt.toString("hex")}$${h.toString("hex")}`;
}
export function verifyPassword(pw, stored) {
  const [alg, saltHex, hashHex] = String(stored || "").split("$");
  if (alg !== "scrypt") return false;
  const h = crypto.scryptSync(pw, Buffer.from(saltHex, "hex"), 64, { N: 16384, r: 8, p: 1 });
  const expected = Buffer.from(hashHex, "hex");
  return h.length === expected.length && crypto.timingSafeEqual(h, expected);
}

// ---- JWT (HS256) ----
const b64 = b => Buffer.from(b).toString("base64url");
export function signToken(claims, ttlSeconds) {
  const now = Math.floor(Date.now() / 1000);
  const head = b64(JSON.stringify({ alg: "HS256", typ: "JWT" }));
  const body = b64(JSON.stringify({ ...claims, iat: now, exp: now + ttlSeconds }));
  const sig = crypto.createHmac("sha256", secret()).update(`${head}.${body}`).digest("base64url");
  return `${head}.${body}.${sig}`;
}
export function verifyToken(token) {
  const parts = String(token || "").split(".");
  if (parts.length !== 3) return null;
  const sig = crypto.createHmac("sha256", secret()).update(`${parts[0]}.${parts[1]}`).digest();
  const given = Buffer.from(parts[2], "base64url");
  if (sig.length !== given.length || !crypto.timingSafeEqual(sig, given)) return null;
  try {
    const c = JSON.parse(Buffer.from(parts[1], "base64url").toString());
    return c.exp > Math.floor(Date.now() / 1000) ? c : null;
  } catch { return null; }
}

// ---- sessions: HttpOnly cookie for the website, Bearer token for the mobile apps ----
export const COOKIE = { admin: "br_admin", user: "br_user" };
export const TTL = { admin: 8 * 3600, user: 7 * 86400 };

export function cookieHeader(kind, token) {
  const maxAge = token ? TTL[kind] : 0;
  return `${COOKIE[kind]}=${token || ""}; HttpOnly; Secure; SameSite=Strict; Path=/api; Max-Age=${maxAge}`;
}
function readCookie(req, name) {
  const m = (req.headers.get("cookie") || "").split(/;\s*/).find(c => c.startsWith(name + "="));
  return m ? m.slice(name.length + 1) : null;
}
export function session(req, kind) {
  const bearer = (req.headers.get("authorization") || "").replace(/^Bearer\s+/i, "");
  const token = bearer || readCookie(req, COOKIE[kind]);
  const c = token && verifyToken(token);
  if (!c || c.kind !== kind) throw unauthorized();
  return c;
}

// CSRF defence for cookie sessions: SameSite=Strict plus an Origin check on writes.
export function checkOrigin(req) {
  if (["GET", "HEAD", "OPTIONS"].includes(req.method)) return;
  if ((req.headers.get("authorization") || "").startsWith("Bearer ")) return;
  const origin = req.headers.get("origin");
  if (!origin) return;
  const host = new URL(req.url).host;
  const allowed = cfg("ALLOWED_ORIGINS", "").split(",").filter(Boolean);
  if (new URL(origin).host !== host && !allowed.includes(origin)) throw new HttpError(403, "Origin not allowed");
}

// ---- staff roles and permissions (confirm with the product owner: spec section 11) ----
export const PERMISSIONS = {
  superadmin: ["*"],
  verifier: ["overview.read", "drivers.read", "documents.read", "drivers.decide"],
  operations: ["overview.read", "drivers.read", "trips.read", "breaks.read", "breaks.decide", "reports.manage", "alerts.read", "inactivity.manage", "audit.read"],
  finance: ["overview.read", "drivers.read", "commission.read", "commission.manage", "reactivation.verify", "pricing.manage"],
  support: ["overview.read", "trips.read", "reports.manage", "alerts.read"],
};
export function can(staffRole, perm) {
  const p = PERMISSIONS[staffRole] || [];
  return p.includes("*") || p.includes(perm);
}
export function requirePerm(claims, perm) {
  if (!can(claims.staffRole, perm)) throw forbidden();
}
