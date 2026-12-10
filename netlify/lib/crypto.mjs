// AES-256-GCM encryption for identity documents at rest. Key: DOC_ENCRYPTION_KEY (base64, 32 bytes).
import crypto from "node:crypto";
import { HttpError } from "./util.mjs";

function key() {
  const k = process.env.DOC_ENCRYPTION_KEY;
  const buf = k ? Buffer.from(k, "base64") : null;
  if (!buf || buf.length !== 32) throw new HttpError(500, "Server is not configured: DOC_ENCRYPTION_KEY must be 32 bytes, base64 encoded");
  return buf;
}
export function encrypt(buf) {
  const iv = crypto.randomBytes(12);
  const c = crypto.createCipheriv("aes-256-gcm", key(), iv);
  const enc = Buffer.concat([c.update(buf), c.final()]);
  return Buffer.concat([iv, c.getAuthTag(), enc]);
}
export function decrypt(buf) {
  const d = crypto.createDecipheriv("aes-256-gcm", key(), buf.subarray(0, 12));
  d.setAuthTag(buf.subarray(12, 28));
  return Buffer.concat([d.update(buf.subarray(28)), d.final()]);
}
