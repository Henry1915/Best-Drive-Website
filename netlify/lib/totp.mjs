// Time-based one-time passwords (RFC 6238, SHA-1, 6 digits, 30 s) with node:crypto only. Works with Google Authenticator, Microsoft Authenticator, Authy, 1Password.
import crypto from "node:crypto";
const A = "ABCDEFGHIJKLMNOPQRSTUVWXYZ234567";
export function newSecret() {
  const b = crypto.randomBytes(20); let bits = "", out = "";
  for (const x of b) bits += x.toString(2).padStart(8, "0");
  for (let i = 0; i < bits.length; i += 5) out += A[parseInt(bits.slice(i, i + 5), 2)];
  return out;
}
function unb32(s) {
  let bits = ""; for (const ch of String(s).replace(/=+$/, "").toUpperCase()) { const v = A.indexOf(ch); if (v < 0) throw new Error("bad secret"); bits += v.toString(2).padStart(5, "0"); }
  const out = []; for (let i = 0; i + 8 <= bits.length; i += 8) out.push(parseInt(bits.slice(i, i + 8), 2));
  return Buffer.from(out);
}
export function codeAt(secret, ms = Date.now()) {
  const c = Buffer.alloc(8); c.writeBigUInt64BE(BigInt(Math.floor(ms / 30000)));
  const h = crypto.createHmac("sha1", unb32(secret)).update(c).digest(), o = h[19] & 15;
  return String(((h[o] & 127) << 24 | h[o + 1] << 16 | h[o + 2] << 8 | h[o + 3]) % 1_000_000).padStart(6, "0");
}
// accepts the current code and one step either side (clock drift); returns the matched step or null so a code cannot be reused
export function verifyCode(secret, code, ms = Date.now()) {
  const c = String(code || "").replace(/\s/g, ""); if (!/^\d{6}$/.test(c)) return null;
  const step = Math.floor(ms / 30000);
  for (const d of [0, -1, 1]) { const want = codeAt(secret, (step + d) * 30000), a = Buffer.from(want), b = Buffer.from(c); if (a.length === b.length && crypto.timingSafeEqual(a, b)) return step + d; }
  return null;
}
export const otpauthUri = (secret, email) => `otpauth://totp/Best%20Ride:${encodeURIComponent(email)}?secret=${secret}&issuer=Best%20Ride&algorithm=SHA1&digits=6&period=30`;
export const newBackupCodes = () => Array.from({ length: 8 }, () => crypto.randomBytes(5).toString("hex"));
