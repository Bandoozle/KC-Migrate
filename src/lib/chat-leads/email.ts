import { visibleText, type ChatTurn } from "@/lib/chat-leads/details";
import type { Email } from "@/lib/forms/email";

/**
 * The team's AI chat lead email: the visitor's details, then the whole conversation.
 * Plain-text and HTML parts carry the same content; every visitor value is escaped.
 * The subject keeps the WordPress plugin's "New chat lead: <name>" wording, so existing
 * inbox searches and filters still find it.
 */
export type LeadForEmail = {
  id: string;
  lead_key: string;
  wp_post_id: number | null;
  first_mode: "conversation" | "form";
  recorded_by: "website" | "reconciled";
  created_at: string;
  name: string | null;
  email: string | null;
  phone: string | null;
  business_name: string | null;
  message: string | null;
  page_url: string | null;
  transcript: ChatTurn[];
  notified_version: number;
  changed_fields: string[];
};

const LABELS: Record<string, string> = {
  name: "Name",
  email: "Email",
  phone: "Phone",
  business_name: "Business",
  message: "Message",
};

function escapeHtml(value: string): string {
  return value
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

const htmlLines = (text: string) => escapeHtml(text).replace(/\r?\n/g, "<br>");

/** A single line for a header: no line breaks, capped. */
const oneLine = (value: string, max = 120) => value.replace(/\s+/g, " ").trim().slice(0, max);

function isEmail(value: string | null): value is string {
  return !!value && /^[^\s@,;<>]+@[^\s@,;<>]+\.[^\s@,;<>]+$/.test(value);
}

function received(iso: string): string {
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return iso;
  return `${date.toLocaleString("en-CA", { timeZone: "America/Vancouver", dateStyle: "medium", timeStyle: "short" })} Pacific`;
}

export function chatLeadEmail(lead: LeadForEmail, recipients: { to: string[]; bcc: string[] }, wordpressUrl: string): Email {
  const updated = lead.notified_version > 0;
  const name = oneLine(lead.name || "") || "Name not given";
  // In the form's order, whatever order the database returns them in
  const changed = updated ? Object.keys(LABELS).filter((field) => lead.changed_fields.includes(field)) : [];

  const subject = `[Kosick Communications] ${updated ? "Updated chat lead" : "New chat lead"}: ${name}`;
  const intro = updated
    ? `The visitor updated their details after the AI chat conversation${changed.length ? ` (changed: ${changed.map((f) => LABELS[f]).join(", ")})` : ""}.`
    : lead.first_mode === "form"
      ? "A new lead came in through the AI chat's contact form."
      : "A new lead came in through the AI chat conversation.";

  const rows: [string, string][] = [
    ["Name", lead.name || ""],
    ["Email", lead.email || ""],
    ["Phone", lead.phone || ""],
    ["Business", lead.business_name || ""],
    ["Message", lead.message || ""],
    ["Page", lead.page_url || ""],
    ["Received", received(lead.created_at)],
    ["Lead ID", lead.lead_key],
  ];
  const wordpressLink = lead.wp_post_id
    ? `${wordpressUrl.replace(/\/+$/, "")}/wp-admin/post.php?post=${lead.wp_post_id}&action=edit`
    : `${wordpressUrl.replace(/\/+$/, "")}/wp-admin/edit.php?post_type=aca_lead`;
  const notes = [
    lead.recorded_by === "reconciled"
      ? "Recovered from WordPress: the website did not record this lead when it arrived, so these are the details WordPress saved."
      : "",
    lead.first_mode === "conversation" && !updated && lead.recorded_by === "website"
      ? "Details were read from the visitor's messages; WordPress may show a different name. Check the conversation below."
      : "",
  ].filter(Boolean);

  const turns = lead.transcript
    .map((turn) => ({ who: turn.role === "user" ? "Visitor" : "Assistant", text: visibleText(turn.content) }))
    .filter((turn) => turn.text);

  const text = [
    intro,
    "",
    ...rows.map(([label, value]) => `${label}: ${value}`),
    "",
    `View in WordPress: ${wordpressLink}`,
    ...notes.flatMap((note) => ["", note]),
    "",
    "Chat conversation",
    "",
    ...(turns.length ? turns.flatMap((turn) => [`${turn.who}: ${turn.text}`, ""]) : ["(No conversation was recorded with this lead.)"]),
  ].join("\n");

  const changedSet = new Set(changed.map((field) => LABELS[field]));
  const html = [
    `<p>${escapeHtml(intro)}</p>`,
    `<table cellpadding="6" cellspacing="0" style="border-collapse:collapse">`,
    ...rows.map(
      ([label, value]) =>
        `<tr><th align="left" valign="top" style="padding-right:16px">${escapeHtml(label)}${changedSet.has(label) ? " (changed)" : ""}</th><td>${htmlLines(value)}</td></tr>`,
    ),
    `</table>`,
    `<p><a href="${escapeHtml(wordpressLink)}">View in WordPress</a></p>`,
    ...notes.map((note) => `<p><em>${escapeHtml(note)}</em></p>`),
    `<h3>Chat conversation</h3>`,
    ...(turns.length
      ? turns.map((turn) => `<p><strong>${turn.who}:</strong> ${htmlLines(turn.text)}</p>`)
      : [`<p>(No conversation was recorded with this lead.)</p>`]),
  ].join("\n");

  return {
    to: recipients.to,
    bcc: recipients.bcc.length ? recipients.bcc : undefined,
    replyTo: isEmail(lead.email) ? lead.email : undefined,
    subject,
    html,
    text,
  };
}

/** Sent to the alert address once a lead's email has failed every attempt. */
export function chatLeadAlertEmail(lead: LeadForEmail, alertTo: string, attempts: number, lastError: string | null, wordpressUrl: string): Email {
  const base = chatLeadEmail(lead, { to: [alertTo], bcc: [] }, wordpressUrl);
  const header = `The AI chat lead below could not be emailed after ${attempts} attempts (last error: ${lastError || "unknown"}). It is stored in Supabase table chat_leads, id ${lead.id}, and in WordPress.`;
  return {
    ...base,
    subject: `Website chat lead delivery failed: ${oneLine(lead.name || "") || "Name not given"}`,
    text: `${header}\n\n${base.text}`,
    html: `<p><strong>${escapeHtml(header)}</strong></p>\n${base.html}`,
  };
}

const DELIVERY_PROBLEMS: Record<string, string> = {
  bounced: "bounced: the receiving mail server refused it",
  complained: "was marked as spam by a recipient",
  delayed: "is still delayed, two hours after it was sent",
};

/**
 * Sent to the alert address when a lead email Resend accepted bounced, was marked as spam, or has
 * no delivery confirmation two hours later (the Resend webhook may be down).
 */
export function chatLeadDeliveryAlertEmail(
  lead: LeadForEmail & { notification_id?: string | null },
  alertTo: string,
  status: string | null,
  wordpressUrl: string,
): Email {
  const base = chatLeadEmail({ ...lead, notified_version: 0 }, { to: [alertTo], bcc: [] }, wordpressUrl);
  const problem =
    DELIVERY_PROBLEMS[status ?? ""] ??
    "has no delivery confirmation two hours after it was sent. Check Resend → Emails, and that the Resend webhook to /api/resend/webhook/ is enabled";
  const header = `The notification email for the AI chat lead below (Resend id ${lead.notification_id ?? "unknown"}) ${problem}. The lead is stored in Supabase table chat_leads, id ${lead.id}, and in WordPress.`;
  return {
    ...base,
    subject: `Website chat lead email not delivered: ${oneLine(lead.name || "") || "Name not given"}`,
    text: `${header}

${base.text}`,
    html: `<p><strong>${escapeHtml(header)}</strong></p>
${base.html}`,
  };
}
