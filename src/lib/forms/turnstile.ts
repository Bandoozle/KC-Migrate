import { deploymentEnvironment, turnstileConfig } from "@/lib/forms/config";
import { FORM_LIMITS, withinLimit } from "@/lib/forms/limits";
import { isProductionHost, requestHostname } from "@/lib/site";

/**
 * Server-side Cloudflare Turnstile verification. In production it is mandatory: a missing or test
 * key rejects every submission rather than letting it through. Elsewhere it is skipped while
 * TURNSTILE_SECRET_KEY is unset.
 */
export type TurnstileResult =
  | { ok: true }
  | { ok: false; reason: string; status: 400 | 503; codes?: string[] };

/** Cloudflare's published dummy keys: they pass (or fail) every visitor. */
const TEST_KEY = /^[123]x0{8,}/;

type SiteVerify = { success?: boolean; hostname?: string; action?: string; "error-codes"?: string[] };

function refused(reason: string, status: 400 | 503 = 400, codes?: string[]): TurnstileResult {
  return { ok: false, reason, status, codes };
}

export async function verifyTurnstile(
  token: FormDataEntryValue | null,
  { ip, action, request }: { ip: string; action: string; request: Request },
): Promise<TurnstileResult> {
  const config = turnstileConfig();
  const production = deploymentEnvironment() === "production";
  if (production) {
    // Inlined at build time, so this also catches a key added without a redeploy
    const siteKey = process.env.NEXT_PUBLIC_TURNSTILE_SITE_KEY || "";
    if (!config || !siteKey || TEST_KEY.test(config.secret) || TEST_KEY.test(siteKey)) {
      console.error("[forms] Turnstile is not configured for production: every submission is being rejected");
      return refused("turnstile_misconfigured", 503);
    }
  } else if (!config) {
    return { ok: true };
  }

  if (typeof token !== "string" || !token) return refused("turnstile_missing");
  if (token.length > 2048) return refused("turnstile_invalid");

  let result: SiteVerify | null;
  try {
    const body = new URLSearchParams({ secret: config!.secret, response: token });
    if (ip) body.set("remoteip", ip);
    const response = await fetch(config!.verifyUrl, { method: "POST", body, signal: AbortSignal.timeout(8_000) });
    // An error page or a 5xx is an outage, not a verdict on the token
    result = response.status < 500 ? ((await response.json().catch(() => null)) as SiteVerify | null) : null;
  } catch {
    result = null;
  }
  if (!result || result["error-codes"]?.includes("internal-error")) return refused("turnstile_unavailable", 503);

  if (result.success !== true) {
    const codes = result["error-codes"] ?? [];
    if (codes.some((code) => code.endsWith("input-secret"))) {
      console.error("[forms] Cloudflare rejected TURNSTILE_SECRET_KEY");
      return refused("turnstile_misconfigured", 503, codes);
    }
    return refused(codes.includes("timeout-or-duplicate") ? "turnstile_expired_or_replayed" : "turnstile_invalid", 400, codes);
  }

  // Production accepts only the public domains; a Preview or local server only its own host
  const hostname = (result.hostname || "").toLowerCase();
  const own = requestHostname(request.headers.get("x-forwarded-host") || request.headers.get("host"));
  if (!(production ? isProductionHost(hostname) : hostname === own)) return refused("turnstile_hostname");
  if (result.action !== action) return refused("turnstile_action");

  if (!(await withinLimit(FORM_LIMITS.turnstileToken, token))) return refused("turnstile_expired_or_replayed");
  return { ok: true };
}
