import { createHash } from "node:crypto";
import type { ChatLeadConfirmation } from "@/lib/chat-lead";
import {
  chatLeadAlertEmail,
  chatLeadDeliveryAlertEmail,
  chatLeadEmail,
  type LeadForEmail,
} from "@/lib/chat-leads/email";
import { cleanTranscript, type ChatTurn } from "@/lib/chat-leads/details";
import { chatLeadMailSettings, chatLeadsEmailMode, chatLeadsHandoffSecret, deploymentEnvironment } from "@/lib/forms/config";
import { sendEmail } from "@/lib/forms/email";
import { callRpc, storeEnabled } from "@/lib/forms/store";
import { HANDOFF_ENV_HEADER, HANDOFF_HEADER } from "@/lib/chat-leads/handoff-header";

/**
 * AI chat lead notifications through Supabase and Resend (Kosick only; the staging WordPress
 * plugin still saves every lead). Each lead the plugin confirms is recorded in `chat_leads`
 * (supabase/migrations/20261208120000_chat_leads.sql) and emailed to the team:
 *
 *   - once when it is first confirmed (a conversation or the chatbot form), and
 *   - once more each time the visitor's details change afterwards (the form after a conversation).
 *
 * One email per lead, not two (live mode). The chat routes send the handoff secret with each
 * request; the Kosick Chat Lead Handoff plugin (wordpress/kosick-chat-lead-handoff/) checks it,
 * stands the AI Chat Assistant's own email down for that request and answers "accepted". The
 * website emails only leads WordPress handed over: if WordPress did not accept (plugin missing,
 * wrong secret), its own email stands and the website sends nothing.
 *
 * No duplicates within the website: one row per plugin lead id; an email is owed only when the
 * details change; a row is claimed (with a lease) before sending, with Resend's idempotency key per
 * lead and version.
 *
 * No lost leads: failed sends are retried by /api/forms/retry/ with backoff, then FORMS_ALERT_TO
 * is alerted. If the database cannot be reached, the lead is emailed directly and WordPress is told
 * so; the retry job then reads WordPress's list of handed-over leads and records any the website
 * missed (chat_lead_reconcile), emailing those not yet emailed. Delivery outcomes arrive at
 * /api/resend/webhook/; a bounce, or no "delivered" event within two hours, alerts FORMS_ALERT_TO.
 *
 * Off unless CHAT_LEADS_EMAIL is test or live and that mode's requirements are set
 * (chatLeadsReadiness in src/lib/forms/config.ts).
 */

export const MAX_ATTEMPTS = 6;

export type ChatLeadInput = {
  confirmation: ChatLeadConfirmation;
  name: string;
  email: string;
  phone: string;
  businessName: string;
  message: string;
  pageUrl: string;
  sessionId: string;
  transcript: ChatTurn[];
  ipHash: string | null;
};

type LeadRow = LeadForEmail & {
  details_version: number;
  notification_attempts: number;
  last_error: string | null;
  delivery_status: string | null;
  notification_id: string | null;
};

export type ChatLeadRetrySummary = {
  recovered: number;
  sent: number;
  failed: number;
  alerts: number;
  deliveryAlerts: number;
  reconcile: "ok" | "skipped" | "failed";
};

export function chatLeadNotificationsEnabled(): boolean {
  return chatLeadsEmailMode() !== "off";
}

/**
 * This deployment's environment, stored on every row and passed to every function that sends,
 * alerts or recovers, so Production and Preview never act on each other's leads in the shared
 * database. Live mode requires production or preview (chatLeadsReadiness).
 */
function environment(): string {
  return deploymentEnvironment() ?? "development";
}

/** Headers for the chat relay: the handoff secret and this environment, in live mode only. */
export function chatLeadRelayHeaders(): Record<string, string> {
  return chatLeadsEmailMode() === "live"
    ? { [HANDOFF_HEADER]: chatLeadsHandoffSecret(), [HANDOFF_ENV_HEADER]: environment() }
    : {};
}

/**
 * Whether the website emails this confirmed lead. In test mode it always does (to FORMS_TEST_TO
 * only, while WordPress keeps emailing the team). In live mode only when WordPress answered
 * "accepted": the lead was handed over, so WordPress sent nothing. "wordpress" means WordPress
 * emailed this lead itself (it came in before the handoff); no answer means the handoff plugin is
 * missing or has another secret, so WordPress emailed it. Either way the website sends nothing,
 * and the team never gets a lead from both.
 */
export function websiteOwnsLeadEmail(handoff: string | null, confirmation: ChatLeadConfirmation): boolean {
  const mode = chatLeadsEmailMode();
  if (mode === "test") return true;
  if (mode !== "live") return false;
  if (handoff === "accepted") return true;
  if (handoff !== "wordpress") {
    console.error(
      `[chat-leads] WordPress did not accept the email handoff for ${confirmation.leadId}: its own email stands and the website sends none. Check the Kosick Chat Lead Handoff plugin and its secret.`,
    );
  }
  return false;
}

/** Same value as getWordPressUrl() in src/lib/wordpress.ts, without importing the content modules. */
function wordpressUrl(): string {
  return (process.env.WORDPRESS_URL?.trim() || "https://staging.kosick.com").replace(/\/+$/, "");
}

/** The row key for a confirmed lead: the plugin's lead_ id, else its WordPress post id. */
export function leadKey(confirmation: ChatLeadConfirmation): { key: string; wpPostId: number | null } {
  const numeric = [confirmation.leadId, ...confirmation.aliases].find((id) => /^[1-9]\d{0,8}$/.test(id));
  const wpPostId = numeric ? Number(numeric) : null;
  if (confirmation.leadId.startsWith("lead_")) return { key: confirmation.leadId, wpPostId };
  return { key: `wp-${confirmation.leadId}`, wpPostId };
}

const nullable = (value: string) => (value.trim() ? value.trim() : null);
const pause = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

/** Waits before the 2nd and 3rd attempt to record: a brief database blip should not mean a fallback. */
const RECORD_RETRY_MS = [300, 1_200];

/**
 * Records a lead the plugin confirmed and emails it if an email is owed. Never throws: the
 * visitor already has their answer (this runs in after()), and a failure is retried or logged.
 */
export async function recordChatLead(input: ChatLeadInput): Promise<void> {
  if (!chatLeadNotificationsEnabled()) return;
  try {
    const { key, wpPostId } = leadKey(input.confirmation);
    if (!storeEnabled()) {
      // Test mode only: live mode requires the database (chatLeadsReadiness)
      await sendWithoutRecord(input, key, wpPostId);
      return;
    }

    const args = {
      p_lead_key: key,
      p_wp_post_id: wpPostId,
      p_mode: input.confirmation.mode,
      p_name: input.name.slice(0, 200),
      p_email: input.email.slice(0, 254),
      p_phone: input.phone.slice(0, 50),
      p_business_name: input.businessName.slice(0, 200),
      p_message: input.message.slice(0, 5000),
      p_page_url: input.pageUrl.slice(0, 500),
      p_session_id: input.sessionId.slice(0, 64),
      p_transcript: input.transcript,
      p_ip_hash: input.ipHash,
      p_environment: environment(),
    };
    let row: { id: string; notify: boolean } | null = null;
    for (let attempt = 0; attempt <= RECORD_RETRY_MS.length && !row; attempt += 1) {
      if (attempt > 0) await pause(RECORD_RETRY_MS[attempt - 1]);
      const recorded = await callRpc<{ id: string; notify: boolean }[]>("chat_lead_record", args);
      row = Array.isArray(recorded) ? (recorded[0] ?? null) : null;
    }
    if (!row) {
      console.error(`[chat-leads] ${key} could not be recorded after ${RECORD_RETRY_MS.length + 1} attempts; emailing it directly`);
      await sendWithoutRecord(input, key, wpPostId);
      return;
    }
    if (row.notify) await deliverDue(row.id);
  } catch (error) {
    console.error(`[chat-leads] recording failed: ${error instanceof Error ? error.message : "unknown"}`);
  }
}

/** Claims due rows (one, or a batch for the retry job), sends each, and records the outcome. */
async function deliverDue(id: string | null, limit = 25): Promise<{ sent: number; failed: number }> {
  const result = { sent: 0, failed: 0 };
  const claimed = await callRpc<LeadRow[]>("chat_lead_claim", {
    p_id: id,
    p_limit: limit,
    p_max_attempts: MAX_ATTEMPTS,
    p_environment: environment(),
  });
  for (const row of Array.isArray(claimed) ? claimed : []) {
    const sent = await sendEmail(
      chatLeadEmail(row, chatLeadMailSettings(), wordpressUrl()),
      `chat_leads:${row.id}:v${row.details_version}`,
      chatLeadsEmailMode(),
    );
    const finished = await callRpc("chat_lead_finish", {
      p_id: row.id,
      p_version: row.details_version,
      p_ok: sent.ok,
      p_email_id: sent.ok ? sent.id : null,
      p_error: sent.ok ? null : sent.error,
    });
    // If the outcome could not be stored, the lease expires and the retry job sends again with the
    // same idempotency key, which Resend answers with the first message instead of a second email
    if (!finished) console.error(`[chat-leads] ${row.id} outcome not stored (${sent.ok ? "sent" : "failed"})`);
    if (sent.ok) result.sent += 1;
    else {
      result.failed += 1;
      console.error(`[chat-leads] ${row.id} email attempt ${row.notification_attempts} failed: ${sent.error}`);
    }
  }
  return result;
}

/**
 * The database could not be reached: email the lead now, then tell WordPress it was emailed. The
 * retry job's reconciliation reads that note, so when the database is back the lead is recorded as
 * already emailed instead of being emailed again. If this email fails too, the lead stays on
 * WordPress's handoff list unemailed, and reconciliation records it and emails it then.
 */
async function sendWithoutRecord(input: ChatLeadInput, key: string, wpPostId: number | null): Promise<void> {
  const details = [input.name, input.email, input.phone, input.businessName, input.message].join("\u0000");
  const digest = createHash("sha256").update(details).digest("hex").slice(0, 32);
  const lead: LeadForEmail = {
    id: "(not stored)",
    lead_key: key,
    wp_post_id: wpPostId,
    first_mode: input.confirmation.mode,
    recorded_by: "website",
    created_at: new Date().toISOString(),
    name: nullable(input.name),
    email: nullable(input.email),
    phone: nullable(input.phone),
    business_name: nullable(input.businessName),
    message: nullable(input.message),
    page_url: nullable(input.pageUrl),
    transcript: input.transcript,
    notified_version: 0,
    changed_fields: [],
  };
  const sent = await sendEmail(
    chatLeadEmail(lead, chatLeadMailSettings(), wordpressUrl()),
    `chat_leads:direct:${key}:${digest}`,
    chatLeadsEmailMode(),
  );
  if (!sent.ok) {
    console.error(`[chat-leads] ${key} was not recorded and its email failed (${sent.error}); reconciliation will retry it from WordPress`);
    return;
  }
  if (chatLeadsEmailMode() !== "live") return;
  const marked = await handoffRequest("POST", "notified", { lead_id: key, wp_post_id: wpPostId, email_id: sent.id });
  if (!marked) {
    console.error(`[chat-leads] ${key} was emailed (${sent.id}) without a record, and WordPress could not be told: it may be emailed again once the database is back`);
  }
}

// ---------------------------------------------------------------------------------------------
// The Kosick Chat Lead Handoff plugin's own REST routes (secret-authenticated)
// ---------------------------------------------------------------------------------------------

const HANDOFF_TIMEOUT_MS = 8_000;

async function handoffRequest(method: "GET" | "POST", path: string, body?: unknown): Promise<unknown | null> {
  const secret = chatLeadsHandoffSecret();
  if (!secret) return null;
  try {
    const response = await fetch(`${wordpressUrl()}/wp-json/kc-lead-handoff/v1/${path}`, {
      method,
      headers: { [HANDOFF_HEADER]: secret, Accept: "application/json", ...(body ? { "Content-Type": "application/json" } : {}) },
      body: body ? JSON.stringify(body) : undefined,
      cache: "no-store",
      signal: AbortSignal.timeout(HANDOFF_TIMEOUT_MS),
    });
    if (!response.ok || !(response.headers.get("content-type") ?? "").includes("json")) {
      await response.body?.cancel().catch(() => {});
      console.error(`[chat-leads] WordPress handoff ${path} HTTP ${response.status}`);
      return null;
    }
    return await response.json();
  } catch (error) {
    console.error(`[chat-leads] WordPress handoff ${path} failed: ${error instanceof Error ? error.name : "unknown"}`);
    return null;
  }
}

type HandedOverLead = {
  lead_id?: unknown;
  wp_post_id?: unknown;
  mode?: unknown;
  created_gmt?: unknown;
  name?: unknown;
  email?: unknown;
  phone?: unknown;
  message?: unknown;
  page_url?: unknown;
  session_id?: unknown;
  transcript?: unknown;
  website_email_id?: unknown;
};

const text = (value: unknown, max: number) => (typeof value === "string" ? value.trim().slice(0, max) : "");

/**
 * Records leads WordPress handed over that the website never recorded (a request that died, a
 * database outage). Insert-only: a lead the website recorded is never changed. Live mode only.
 */
async function reconcileFromWordPress(): Promise<{ recovered: number; status: "ok" | "skipped" | "failed" }> {
  if (chatLeadsEmailMode() !== "live") return { recovered: 0, status: "skipped" };
  // Only the leads this environment handed over: a Preview test's leads are never production's
  const listed = (await handoffRequest("GET", `leads?older_than=180&days=7&env=${environment()}`)) as { leads?: HandedOverLead[] } | null;
  if (!listed || !Array.isArray(listed.leads)) return { recovered: 0, status: "failed" };

  let recovered = 0;
  for (const lead of listed.leads) {
    const leadId = text(lead.lead_id, 40);
    const wpPostId = typeof lead.wp_post_id === "number" && Number.isInteger(lead.wp_post_id) && lead.wp_post_id > 0 ? lead.wp_post_id : null;
    const key = /^lead_[0-9a-f]{32}$/.test(leadId) ? leadId : wpPostId ? `wp-${wpPostId}` : "";
    if (!key) continue;
    const created = text(lead.created_gmt, 40);
    const result = await callRpc<{ id: string | null; action: string }[]>("chat_lead_reconcile", {
      p_lead_key: key,
      p_wp_post_id: wpPostId,
      p_mode: lead.mode === "form" ? "form" : "conversation",
      p_created_at: created && !Number.isNaN(Date.parse(created)) ? new Date(created).toISOString() : null,
      p_name: text(lead.name, 200),
      p_email: text(lead.email, 254),
      p_phone: text(lead.phone, 50),
      p_business_name: "",
      p_message: text(lead.message, 5000),
      p_page_url: text(lead.page_url, 500),
      p_session_id: text(lead.session_id, 64),
      p_transcript: cleanTranscript(lead.transcript),
      p_notified_email_id: text(lead.website_email_id, 100) || null,
      p_environment: environment(),
    });
    const action = Array.isArray(result) ? result[0]?.action : null;
    if (action === "inserted" || action === "inserted_notified") {
      recovered += 1;
      console.error(`[chat-leads] recovered ${key} from WordPress (${action === "inserted" ? "emailing now" : "already emailed by the fallback"})`);
    } else if (action === "marked") {
      console.error(`[chat-leads] ${key} was already emailed by the fallback; recorded as sent`);
    }
  }
  return { recovered, status: "ok" };
}

/**
 * Called by /api/forms/retry/: recovers leads from WordPress, sends what is due, alerts on leads
 * that used every attempt, then on emails whose delivery is in doubt.
 */
export async function retryChatLeadNotifications(): Promise<ChatLeadRetrySummary> {
  const summary: ChatLeadRetrySummary = { recovered: 0, sent: 0, failed: 0, alerts: 0, deliveryAlerts: 0, reconcile: "skipped" };
  if (!chatLeadNotificationsEnabled() || !storeEnabled()) return summary;

  const reconciled = await reconcileFromWordPress();
  summary.recovered = reconciled.recovered;
  summary.reconcile = reconciled.status;

  const delivered = await deliverDue(null, 25);
  summary.sent = delivered.sent;
  summary.failed = delivered.failed;

  const { alertTo } = chatLeadMailSettings();
  const exhausted = await callRpc<LeadRow[]>("chat_lead_take_alerts", { p_max_attempts: MAX_ATTEMPTS, p_environment: environment() });
  for (const row of Array.isArray(exhausted) ? exhausted : []) {
    const sent = await sendEmail(
      chatLeadAlertEmail(row, alertTo, row.notification_attempts, row.last_error, wordpressUrl()),
      `chat_leads:${row.id}:alert:v${row.details_version}`,
      chatLeadsEmailMode(),
    );
    console.error(`[chat-leads] gave up on ${row.id} after ${row.notification_attempts} attempts; alert ${sent.ok ? "sent" : "not sent"}`);
    if (sent.ok) summary.alerts += 1;
    else await callRpc("chat_lead_alert_failed", { p_id: row.id, p_kind: "notification" });
  }

  const doubtful = await callRpc<LeadRow[]>("chat_lead_take_delivery_alerts", { p_after: "2 hours", p_environment: environment() });
  for (const row of Array.isArray(doubtful) ? doubtful : []) {
    const sent = await sendEmail(
      chatLeadDeliveryAlertEmail(row, alertTo, row.delivery_status, wordpressUrl()),
      `chat_leads:${row.id}:delivery:${row.notification_id}`,
      chatLeadsEmailMode(),
    );
    console.error(`[chat-leads] ${row.id} email ${row.notification_id} not confirmed delivered (${row.delivery_status ?? "no event"}); alert ${sent.ok ? "sent" : "not sent"}`);
    if (sent.ok) summary.deliveryAlerts += 1;
    else await callRpc("chat_lead_alert_failed", { p_id: row.id, p_kind: "delivery" });
  }
  return summary;
}

const DELIVERY_EVENTS: Record<string, "delivered" | "delayed" | "bounced" | "complained"> = {
  "email.delivered": "delivered",
  "email.delivery_delayed": "delayed",
  "email.bounced": "bounced",
  "email.complained": "complained",
};

/** Applies a Resend webhook event to the lead whose last email it concerns. Other events are ignored. */
export async function recordDeliveryEvent(type: string, emailId: string): Promise<"ignored" | "unknown" | "updated" | "error"> {
  const status = DELIVERY_EVENTS[type];
  if (!status || !emailId) return "ignored";
  const updated = await callRpc<number>("chat_lead_delivery", { p_email_id: emailId, p_status: status });
  if (updated === null) return "error";
  if (updated > 0 && (status === "bounced" || status === "complained")) {
    console.error(`[chat-leads] lead notification ${emailId} ${status}`);
  }
  return updated > 0 ? "updated" : "unknown";
}
