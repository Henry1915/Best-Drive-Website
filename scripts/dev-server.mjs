// Local server: serves ./public and routes /api/* to the same handler Netlify runs. Usage: npm run local
import http from "node:http";
import { readFile } from "node:fs/promises";
import path from "node:path";
import crypto from "node:crypto";
process.env.JWT_SECRET ||= "local-dev-secret-local-dev-secret-0000";
process.env.DOC_ENCRYPTION_KEY ||= crypto.createHash("sha256").update("local-dev").digest("base64");
process.env.OTP_DEV_ECHO ||= "true";
process.env.ADMIN_BOOTSTRAP_EMAIL ||= "admin@bestride.local";
process.env.ADMIN_BOOTSTRAP_PASSWORD ||= "local-admin-password";
const { default: api } = await import("../netlify/functions/api.mjs");
const types = { ".html": "text/html", ".css": "text/css", ".js": "text/javascript" };
const port = Number(process.env.PORT || 8888);
http.createServer(async (req, res) => {
  try {
    const url = new URL(req.url, `http://${req.headers.host}`);
    if (url.pathname.startsWith("/api/")) {
      const chunks = []; for await (const c of req) chunks.push(c);
      const r = await api(new Request(url, { method: req.method, headers: req.headers, body: ["GET", "HEAD"].includes(req.method) ? undefined : Buffer.concat(chunks), duplex: "half" }), { ip: req.socket.remoteAddress });
      const headers = {}; r.headers.forEach((v, k) => { if (k !== "set-cookie") headers[k] = v; });
      // local http: drop the Secure flag so the browser keeps the cookie
      headers["set-cookie"] = r.headers.getSetCookie().map(c => c.replace("; Secure", ""));
      res.writeHead(r.status, headers); return res.end(Buffer.from(await r.arrayBuffer()));
    }
    let f = url.pathname.endsWith("/") ? url.pathname + "index.html" : url.pathname;
    const data = await readFile(path.join("public", path.normalize(f).replace(/^(\.\.[/\\])+/, "")));
    res.writeHead(200, { "content-type": types[path.extname(f)] || "application/octet-stream" }); res.end(data);
  } catch (e) { res.writeHead(404); res.end("Not found"); }
}).listen(port, () => console.log(`Best Ride on http://localhost:${port}  (admin: ${process.env.ADMIN_BOOTSTRAP_EMAIL} / ${process.env.ADMIN_BOOTSTRAP_PASSWORD})`));
