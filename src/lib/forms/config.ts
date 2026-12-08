/**
 * Server-only (imported by API routes): contact and newsletter delivery settings. With none of these set, the forms
 * behave as before: each submission is relayed to the WordPress form, which
 * stores it and sends the emails.
 *
 * Phase 3a: set SUPABASE_URL + SUPABASE_SECRET_KEY to also store submissions.
 * Phase 3b: set FORMS_EMAIL=test (then live) with RESEND_API_KEY to send the
 * emails directly; set FORMS_WORDPRESS_RELAY=off once that path is proven.
 */
export type EmailMode = "off" | "test" | "live";

function env(name: string): string {
  return process.env[name]?.trim() || "";
}

export function emailMode(): EmailMode {
  const mode = env("FORMS_EMAIL").toLowerCase();
  return mode === "live" || mode === "test" ? mode : "off";
}

export function wordpressRelayEnabled(): boolean {
  return env("FORMS_WORDPRESS_RELAY").toLowerCase() !== "off";
}

export function supabaseConfig(): { url: string; key: string } | null {
  // Accepts the bare host (`<ref>.supabase.co`) as well as the full https URL
  const raw = env("SUPABASE_URL").replace(/\/+$/, "");
  const url = raw && !/^https?:\/\//i.test(raw) ? `https://${raw}` : raw;
  const key = env("SUPABASE_SECRET_KEY");
  return url && key ? { url, key } : null;
}

export function resendConfig(): { apiUrl: string; key: string } | null {
  const key = env("RESEND_API_KEY");
  if (!key) return null;
  // The override exists for the local mock test (scripts/launch-qa/forms-mock.mjs)
  return { apiUrl: env("FORMS_RESEND_API_URL") || "https://api.resend.com", key };
}

export function turnstileConfig(): { verifyUrl: string; secret: string } | null {
  const secret = env("TURNSTILE_SECRET_KEY");
  if (!secret) return null;
  return {
    verifyUrl:
      env("FORMS_TURNSTILE_VERIFY_URL") || "https://challenges.cloudflare.com/turnstile/v0/siteverify",
    secret,
  };
}

export function mailSettings() {
  return {
    from: env("FORMS_FROM") || "Kosick Communications Ltd. <info@kosick.com>",
    notifyTo: env("FORMS_NOTIFY_TO") || "info@kosick.com",
    notifyBcc: env("FORMS_NOTIFY_BCC"),
    testTo: env("FORMS_TEST_TO"),
    alertTo: env("FORMS_ALERT_TO") || env("FORMS_NOTIFY_TO") || "info@kosick.com",
  };
}

/**
 * AI chat lead notifications (src/lib/chat-leads/), separate from the forms so each can be
 * switched on, tested and rolled back alone. Off by default: the chat routes then do exactly
 * what they did before, and the staging WordPress plugin keeps sending its own email.
 *   test  every email goes only to FORMS_TEST_TO, subject marked with the intended recipient;
 *         WordPress keeps emailing the team as before
 *   live  to CHAT_LEADS_NOTIFY_TO (default: the contact form's FORMS_NOTIFY_TO), and WordPress is
 *         asked to hand its email over (the Kosick Chat Lead Handoff plugin)
 * A mode whose requirements are missing (chatLeadsReadiness) acts as off.
 */
function requestedChatLeadsMode(): EmailMode {
  const mode = env("CHAT_LEADS_EMAIL").toLowerCase();
  return mode === "live" || mode === "test" ? mode : "off";
}

export type ChatLeadsReadiness = { requested: EmailMode; mode: EmailMode; missing: string[] };

export type DeploymentEnvironment = "production" | "preview" | "development";

/**
 * The Vercel environment this deployment runs in (VERCEL_ENV, set by Vercel). Production and
 * Preview share one Supabase database, so chat lead rows are tagged with it and each environment
 * sends, alerts and recovers only its own. Null when it is not a known value.
 */
export function deploymentEnvironment(): DeploymentEnvironment | null {
  const value = env("VERCEL_ENV").toLowerCase();
  if (value === "production" || value === "preview" || value === "development") return value;
  return value ? null : "development";
}

const HANDOFF_SECRET_MIN = 32;

/**
 * What the requested mode needs. Live needs everything that makes it safe to replace the
 * WordPress email: the database (tracking, retries, recovery), the retry job, delivery events
 * from Resend, and the shared secret WordPress checks before it stands its own email down.
 */
export function chatLeadsReadiness(): ChatLeadsReadiness {
  const requested = requestedChatLeadsMode();
  const missing: string[] = [];
  if (requested === "off") return { requested, mode: "off", missing };
  if (!resendConfig()) missing.push("RESEND_API_KEY");
  if (requested === "test" && !env("FORMS_TEST_TO")) missing.push("FORMS_TEST_TO");
  if (requested === "live") {
    const environment = deploymentEnvironment();
    if (environment !== "production" && environment !== "preview") missing.push("VERCEL_ENV (production or preview)");
    if (!supabaseConfig()) missing.push("SUPABASE_URL and SUPABASE_SECRET_KEY");
    if (!cronSecret()) missing.push("CRON_SECRET");
    if (!resendWebhookSecret()) missing.push("RESEND_WEBHOOK_SECRET");
    if (chatLeadsHandoffSecret().length < HANDOFF_SECRET_MIN) {
      missing.push(`CHAT_LEADS_WP_HANDOFF_SECRET (${HANDOFF_SECRET_MIN}+ characters)`);
    }
  }
  return { requested, mode: missing.length > 0 ? "off" : requested, missing };
}

let reportedMissing = "";

/** The mode in effect: the requested one when its requirements are met, else off (logged once). */
export function chatLeadsEmailMode(): EmailMode {
  const readiness = chatLeadsReadiness();
  const report = readiness.missing.join(", ");
  if (report && report !== reportedMissing) {
    reportedMissing = report;
    console.error(
      `[chat-leads] CHAT_LEADS_EMAIL=${readiness.requested} is not active, missing: ${report}. WordPress keeps sending chat lead emails.`,
    );
  }
  return readiness.mode;
}

/** Shared with the Kosick Chat Lead Handoff WordPress plugin (Settings → Chat Lead Handoff). */
export function chatLeadsHandoffSecret(): string {
  return env("CHAT_LEADS_WP_HANDOFF_SECRET");
}

function addressList(value: string): string[] {
  return value
    .split(",")
    .map((part) => part.trim())
    .filter(Boolean);
}

/**
 * Recipients of chat lead emails. Each falls back to the contact form's setting, so live mode
 * reaches the same inbox; CHAT_LEADS_NOTIFY_BCC=none sends no BCC even when FORMS_NOTIFY_BCC is
 * set (for a test that must reach only the tester), and CHAT_LEADS_ALERT_TO redirects the alerts.
 */
export function chatLeadMailSettings() {
  const forms = mailSettings();
  const to = addressList(env("CHAT_LEADS_NOTIFY_TO"));
  const bccSetting = env("CHAT_LEADS_NOTIFY_BCC");
  const bcc = bccSetting.toLowerCase() === "none" ? [] : addressList(bccSetting || forms.notifyBcc);
  return {
    to: to.length > 0 ? to : [forms.notifyTo],
    bcc,
    alertTo: env("CHAT_LEADS_ALERT_TO") || forms.alertTo,
  };
}

export function resendWebhookSecret(): string {
  return env("RESEND_WEBHOOK_SECRET");
}

export function ipHashSecret(): string {
  return env("IP_HASH_SECRET");
}

export function cronSecret(): string {
  return env("CRON_SECRET");
}
