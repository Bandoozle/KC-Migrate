import { createHmac } from "node:crypto";
import { ipHashSecret } from "@/lib/forms/config";

/**
 * One line per rejected submission, for Vercel's logs. It carries no address, name, message, IP
 * or token: `client` is a short keyed hash that only groups requests from the same source.
 */
export function logRejection(
  reason: string,
  details: { status: number; ip: string; form?: string; fields?: string[]; codes?: string[] },
): void {
  const { ip, ...rest } = details;
  const secret = ipHashSecret();
  const client = ip && secret ? createHmac("sha256", secret).update(ip).digest("hex").slice(0, 12) : undefined;
  console.warn(`[forms] rejected ${JSON.stringify({ reason, ...rest, client })}`);
}
