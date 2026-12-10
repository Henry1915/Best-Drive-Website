import crypto from "node:crypto";

export class HttpError extends Error {
  constructor(status, message, extra) { super(message); this.status = status; this.extra = extra; }
}
export const bad = (m, x) => new HttpError(400, m, x);
export const unauthorized = (m = "Sign in required") => new HttpError(401, m);
export const forbidden = (m = "You do not have permission to do this") => new HttpError(403, m);
export const notFound = (m = "Not found") => new HttpError(404, m);
export const conflict = (m, x) => new HttpError(409, m, x);

export function json(body, status = 200, headers = {}) {
  return new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json; charset=utf-8", "cache-control": "no-store", ...headers } });
}
export async function readJson(req, max = 100_000) {
  const text = await req.text();
  if (text.length > max) throw new HttpError(413, "Request too large");
  if (!text) return {};
  try { return JSON.parse(text); } catch { throw bad("Request body must be valid JSON"); }
}
export const nowIso = () => new Date().toISOString();
export const uuid = () => crypto.randomUUID();
// Time-sortable id: newest sorts last in lexicographic key order.
export function sortableId(prefix) {
  return `${prefix}-${Date.now().toString(36).padStart(9, "0").toUpperCase()}${crypto.randomBytes(3).toString("hex").toUpperCase()}`;
}
export function cfg(name, dflt) { const v = process.env[name]; return v === undefined || v === "" ? dflt : v; }
export function secret() {
  const s = process.env.JWT_SECRET;
  if (!s || s.length < 32) throw new HttpError(500, "Server is not configured: JWT_SECRET must be at least 32 characters");
  return s;
}
export function hmac(value) { return crypto.createHmac("sha256", secret()).update(String(value)).digest("hex"); }

// Ghana phone numbers -> +233XXXXXXXXX
export function normalizePhone(input) {
  let d = String(input || "").replace(/[\s\-().]/g, "");
  if (d.startsWith("+")) d = d.slice(1);
  if (d.startsWith("233")) d = d.slice(3);
  else if (d.startsWith("0")) d = d.slice(1);
  if (!/^[235]\d{8}$/.test(d)) throw bad("Enter a valid Ghana phone number, for example 024 000 0000");
  return "+233" + d;
}
export const str = (v, name, { min = 1, max = 200, optional = false } = {}) => {
  if (v === undefined || v === null || String(v).trim() === "") { if (optional) return ""; throw bad(`${name} is required`); }
  const s = String(v).trim();
  if (s.length < min || s.length > max) throw bad(`${name} must be between ${min} and ${max} characters`);
  return s;
};
export const isoDate = (v, name) => {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(String(v || "")) || isNaN(new Date(v + "T00:00:00Z"))) throw bad(`${name} must be a date (YYYY-MM-DD)`);
  return v;
};
export const todayStr = (now = new Date()) => now.toISOString().slice(0, 10);
export const daysBetween = (a, b) => Math.round((Date.parse(b + "T00:00:00Z") - Date.parse(a + "T00:00:00Z")) / 864e5);
export const addDays = (s, n) => new Date(Date.parse(s + "T00:00:00Z") + n * 864e5).toISOString().slice(0, 10);
