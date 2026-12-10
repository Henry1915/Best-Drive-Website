// Helpers shared by the route files.
import { store, listJSON } from "./store.mjs";
import { unauthorized, forbidden, cfg, nowIso, HttpError } from "./util.mjs";
import { session } from "./auth.mjs";

export async function currentUser(req, roles) {
  const c = session(req, "user");
  const u = await (await store()).getJSON(`user/${c.sub}`);
  if (!u) throw unauthorized();
  if (roles && !roles.some(r => u.roles.includes(r))) throw forbidden();
  return u;
}
export async function currentDriver(req) {
  const u = await currentUser(req, ["driver"]);
  const d = await (await store()).getJSON(`driver/${u.driverId}`);
  if (!d) throw forbidden();
  return { u, d };
}
export const derivedStatus = (a, d) => d?.status === "inactive" ? "deactivated" : a.status;

// ---- geometry ----
export const km = (a, b, c, d) => {
  const r = x => x * Math.PI / 180, h = Math.sin(r(c - a) / 2) ** 2 + Math.cos(r(a)) * Math.cos(r(c)) * Math.sin(r(d - b) / 2) ** 2;
  return Math.round(12742 * Math.asin(Math.sqrt(h)) * 10) / 10;
};
export const num = v => (v === undefined || v === null || v === "" || isNaN(Number(v))) ? null : Number(v);
export const r2 = n => Math.round(n * 100) / 100;

// ---- pricing: set by staff in the dashboard (stored), falling back to PRICING_JSON, else not configured ----
// shape: {"Car":{"base":5,"perKm":2.5,"min":8},"Okada":{...},"Moto":{...}}
export async function pricing() {
  const st = await (await import("./store.mjs")).store();
  const saved = await st.getJSON("settings/pricing");
  if (saved?.rules && Object.keys(saved.rules).length) return saved.rules;
  try { return JSON.parse(cfg("PRICING_JSON", "null")); } catch { return null; }
}
export async function estimateFare(type, distanceKm, rules) {
  const p = (rules || await pricing())?.[type];
  if (!p || distanceKm == null) return null;
  return r2(Math.max(Number(p.min) || 0, (Number(p.base) || 0) + (Number(p.perKm) || 0) * distanceKm));
}
// The spec's worked example is 7% (GHS 500 fares -> 35 commission). It is an example, so it is configurable.
const envRate = () => { const v = Number(cfg("COMMISSION_RATE", 0.07)); return v >= 0 && v < 1 ? v : 0.07; };
// The commission rate staff set in the dashboard wins; the COMMISSION_RATE setting is only the starting value.
// Fees staff can set in the dashboard. Both default to 0, which means "no fee".
export async function fees() {
  const f = await (await import("./store.mjs")).store().then(s => s.getJSON("settings/fees"));
  const n = v => Number.isFinite(Number(v)) && Number(v) >= 0 ? Math.round(Number(v) * 100) / 100 : 0;
  return { cancelFeeGhs: n(f?.cancelFeeGhs), parcelSurchargeGhs: n(f?.parcelSurchargeGhs), updatedAt: f?.updatedAt || null, updatedBy: f?.updatedBy || null };
}
export async function commissionRate() {
  const saved = await (await import("./store.mjs")).store().then(s => s.getJSON("settings/commission"));
  const v = Number(saved?.rate);
  return saved && Number.isFinite(v) && v >= 0 && v <= 0.5 ? v : envRate();
}

// ---- face-check policy (Driver App spec section 4) ----
export const FACE_INTERVAL_MS = () => Number(cfg("FACE_INTERVAL_HOURS", 5)) * 3600_000;
export const faceRequired = () => cfg("FACE_REQUIRED", "true") === "true";
export const hasActiveTrip = async (driverId) =>
  (await listJSON("trip/", { limit: 200 })).some(t => t.driverId === driverId && ["assigned", "arrived", "started"].includes(t.status));
// Online time since the last face check, counting only time the driver was online.
export function onlineMs(d) { return d.onlineMs || 0; }
export function faceGate(d) {
  if (!faceRequired() || !d.online) return null;
  if (d.faceBlocked || onlineMs(d) >= FACE_INTERVAL_MS()) return "face_check_required";
  return null;
}
export const stale = (at, secs = 45) => !at || Date.now() - Date.parse(at) > secs * 1000;
