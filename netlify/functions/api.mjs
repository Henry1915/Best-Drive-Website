// Single entry point for every /api/* request on Netlify.
import { json, HttpError } from "../lib/util.mjs";
import { checkOrigin } from "../lib/auth.mjs";
import { routes as publicRoutes } from "../lib/routes-public.mjs";
import { routes as adminRoutes } from "../lib/routes-admin.mjs";
import { routes as driverRoutes } from "../lib/routes-driver.mjs";
import { routes as passengerRoutes } from "../lib/routes-passenger.mjs";
import { routes as moneyRoutes } from "../lib/routes-money.mjs";
import { routes as chatRoutes } from "../lib/routes-chat.mjs";

export const config = { path: "/api/*" };

const table = [...moneyRoutes, ...chatRoutes, ...publicRoutes, ...driverRoutes, ...passengerRoutes, ...adminRoutes].map(([method, path, handler]) => ({
  method, handler,
  re: new RegExp("^" + path.replace(/:(\w+)/g, "(?<$1>[^/]+)") + "/?$"),
}));

export default async function handler(req, context) {
  try {
    const url = new URL(req.url);
    const p = url.pathname.replace(/^\/(\.netlify\/functions\/api|api)/, "") || "/";
    checkOrigin(req);
    let methodMatched = false;
    for (const r of table) {
      const m = r.re.exec(p);
      if (!m) continue;
      if (r.method !== req.method) { methodMatched = true; continue; }
      return await r.handler({ req, url, params: m.groups || {}, ip: context?.ip || req.headers.get("x-nf-client-connection-ip") || "" });
    }
    return json({ error: methodMatched ? "Method not allowed" : "Not found" }, methodMatched ? 405 : 404);
  } catch (e) {
    if (e instanceof HttpError) return json({ error: e.message, ...(e.extra || {}) }, e.status);
    console.error(e);
    return json({ error: "Something went wrong on our side. Try again." }, 500);
  }
}
