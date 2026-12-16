import { createHmac } from "node:crypto";
import { deploymentEnvironment, ipHashSecret, supabaseConfig } from "@/lib/forms/config";
import { callRpc } from "@/lib/forms/store";

/**
 * Fixed-window counters shared by every server instance, in Supabase
 * (supabase/migrations/20261216120000_form_rate_limits.sql). While the database or the function
 * is unavailable each instance counts in its own memory, so a limit is weakened, never skipped.
 * Only keyed hashes are stored: never an address, an IP or a token.
 */
export type LimitRule = { scope: string; limit: number; windowSeconds: number };

export const FORM_LIMITS = {
  /** Every POST from one client, accepted or not */
  attemptsPerIp: { scope: "attempt-ip", limit: 10, windowSeconds: 10 * 60 },
  /** Verified submissions naming one mailbox */
  submissionsPerEmail: { scope: "submit-email", limit: 10, windowSeconds: 60 * 60 },
  /** A second newsletter signup by the same mailbox is stored but not announced */
  newsletterSignup: { scope: "newsletter-email", limit: 1, windowSeconds: 24 * 60 * 60 },
  autoresponsesPerEmail: { scope: "autoresponse-email", limit: 2, windowSeconds: 24 * 60 * 60 },
  /** All confirmation emails from this environment: the ceiling on what an attacker can make us send */
  autoresponsesTotal: { scope: "autoresponse-total", limit: 30, windowSeconds: 24 * 60 * 60 },
  /** A Turnstile token works once, even when two requests race Cloudflare's own check */
  turnstileToken: { scope: "turnstile-token", limit: 1, windowSeconds: 10 * 60 },
} as const satisfies Record<string, LimitRule>;

/** A visitor is waiting on these checks: give up early and use the in-memory count. */
const LIMIT_TIMEOUT_MS = 2_500;

const memory = new Map<string, { start: number; hits: number }>();

function localHit(key: string, windowSeconds: number): number {
  const now = Date.now();
  const current = memory.get(key);
  if (!current || now - current.start >= windowSeconds * 1000) {
    if (memory.size >= 10_000) memory.clear();
    memory.set(key, { start: now, hits: 1 });
    return 1;
  }
  current.hits += 1;
  return current.hits;
}

/** Counts one use of `value` under the rule; false once it is over the limit. */
export async function withinLimit(rule: LimitRule, value: string): Promise<boolean> {
  const secret = ipHashSecret() || supabaseConfig()?.key || "kosick-forms";
  const digest = createHmac("sha256", secret).update(`${rule.scope}:${value}`).digest("hex");
  // Production and Preview share one database and must not use up each other's limits
  const key = `${deploymentEnvironment() ?? "unknown"}:${rule.scope}:${digest}`;
  const local = localHit(key, rule.windowSeconds);
  const shared = supabaseConfig()
    ? await callRpc<number>("form_rate_limit_hit", { p_key: key, p_window_seconds: rule.windowSeconds }, LIMIT_TIMEOUT_MS)
    : null;
  return Math.max(local, typeof shared === "number" ? shared : 0) <= rule.limit;
}
