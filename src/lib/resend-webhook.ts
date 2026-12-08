import { createHmac, timingSafeEqual } from "node:crypto";

/**
 * Resend signs webhooks with Svix: HMAC-SHA256 of "<svix-id>.<svix-timestamp>.<raw body>",
 * base64, keyed with the base64 secret after "whsec_". The signature header may list several
 * space-separated "v1,<signature>" entries (during secret rotation); any match is enough.
 */
const TOLERANCE_SECONDS = 5 * 60;

export function verifySvixSignature(
  secret: string,
  id: string,
  timestamp: string,
  signatures: string,
  body: string,
  now = Date.now(),
): boolean {
  if (!secret || !id || !timestamp || !signatures) return false;
  const sent = Number(timestamp);
  if (!Number.isFinite(sent) || Math.abs(now / 1000 - sent) > TOLERANCE_SECONDS) return false;
  const key = Buffer.from(secret.replace(/^whsec_/, ""), "base64");
  if (key.length === 0) return false;
  const expected = createHmac("sha256", key).update(`${id}.${timestamp}.${body}`).digest();
  return signatures.split(" ").some((entry) => {
    const [version, value] = entry.split(",");
    if (version !== "v1" || !value) return false;
    const given = Buffer.from(value, "base64");
    return given.length === expected.length && timingSafeEqual(given, expected);
  });
}
