"use client";

import {
  FORM_NAMES,
  AI_CHAT_LEAD_EVENT,
  GENERATE_LEAD_EVENT,
  getGa4Id,
  isAnalyticsEnabled,
} from "./config";

type DataLayerEvent = Record<string, unknown>;

declare global {
  interface Window {
    dataLayer?: unknown[];
    gtag?: (...args: unknown[]) => void;
  }
}

function pushDataLayer(payload: DataLayerEvent) {
  if (typeof window === "undefined") return;
  window.dataLayer = window.dataLayer || [];
  window.dataLayer.push(payload);
}

/**
 * Google's standard gtag stub: queue the command's own arguments object on the
 * dataLayer, where the Google tag loaded through GTM reads it. A plain object
 * such as `{ event: "gtag_event" }` is not a gtag command and never reaches GA4.
 */
function gtag(...args: unknown[]) {
  if (typeof window === "undefined") return;
  if (typeof window.gtag === "function") {
    window.gtag(...args);
    return;
  }
  (queueGtagCommand as (...command: unknown[]) => void)(...args);
}

function queueGtagCommand() {
  // eslint-disable-next-line prefer-rest-params
  pushDataLayer(arguments as unknown as DataLayerEvent);
}

/** SPA / App Router page view for GTM (avoids duplicate gtag config page_view). */
export function trackPageView(path: string, title?: string) {
  if (!isAnalyticsEnabled()) return;
  pushDataLayer({
    event: "page_view",
    page_path: path,
    page_title: title || (typeof document !== "undefined" ? document.title : ""),
    page_location: typeof window !== "undefined" ? window.location.href : path,
  });
}

export type FormLeadDetails = {
  email?: string;
  phone?: string;
  formId?: string;
  /** The form's submission id: one per real lead, so a Tag Manager conversion can use it as its Transaction ID. */
  transactionId?: string;
};

function normalizeLeadEmail(value: string | undefined): string | undefined {
  const email = value?.trim().toLowerCase();
  return email || undefined;
}

/** Match the GTM contact listener: 10-digit numbers become +1, 11-digit 1… become +. */
function normalizeLeadPhone(value: string | undefined): string | undefined {
  const digits = (value || "").replace(/\D/g, "");
  if (digits.length === 10) return `+1${digits}`;
  if (digits.length === 11 && digits.startsWith("1")) return `+${digits}`;
  return undefined;
}

const sentLeadIds = new Set<string>();

/** A lead id is sent for lookups, never registered in GA4 (every value is different). */
function leadId(transactionId?: string): string {
  if (transactionId) return transactionId;
  if (typeof crypto !== "undefined" && typeof crypto.randomUUID === "function") {
    return crypto.randomUUID();
  }
  return `lead-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`;
}

/** True the first time an id is seen, so a repeated success handler can't send a second lead. */
function firstSend(id: string): boolean {
  if (sentLeadIds.has(id)) return false;
  sentLeadIds.add(id);
  return true;
}

/**
 * One successful submission produces one event, and it is sent only after the
 * server has confirmed the submission (never on click, validation or form_start).
 * Contact: dataLayer `kosick_contact_lead` carries lead_type "form" and lead_id.
 * The GTM container listens for it and its GA4 tags send form_submission and
 * generate_lead (both with lead_type "form") to G-XPYR1CEF3E, plus the Ads
 * conversion. A second gtag or dataLayer `generate_lead` would count again.
 * AI chat: gtag `ai_chat_submission` and `generate_lead`, both with lead_type
 * "ai_chat", so reports classify the lead and see generate_lead as a repeat.
 * The newsletter sends `kosick_newsletter_signup`, the event the container's
 * Kadence listener pushes on WordPress; a signup is not a lead.
 * Other forms have no GTM lead trigger, so they send one gtag event only.
 */
export function trackFormSuccess(
  formName: (typeof FORM_NAMES)[keyof typeof FORM_NAMES] | string,
  details: FormLeadDetails = {},
) {
  if (!isAnalyticsEnabled()) return;

  if (formName === FORM_NAMES.contact) {
    const id = leadId(details.transactionId);
    if (!firstSend(id)) return;
    pushDataLayer({
      event: "kosick_contact_lead",
      kb_form_id: details.formId || "kb-adv-form-11283-cpt-id",
      lead_email: normalizeLeadEmail(details.email),
      lead_phone: normalizeLeadPhone(details.phone),
      form_name: formName,
      lead_type: "form",
      lead_id: id,
      ...(details.transactionId ? { transaction_id: details.transactionId } : {}),
    });
    return;
  }

  if (formName === FORM_NAMES.newsletter) {
    pushDataLayer({
      event: "kosick_newsletter_signup",
      kb_form_id: details.formId || "kb-adv-form-11281-cpt-id",
      lead_email: normalizeLeadEmail(details.email),
    });
    return;
  }

  const id = leadId(details.transactionId);
  if (!firstSend(id)) return;
  const params = {
    send_to: getGa4Id(),
    form_name: formName,
    lead_type: "ai_chat",
    lead_id: id,
  };
  gtag("event", AI_CHAT_LEAD_EVENT, params);
  gtag("event", GENERATE_LEAD_EVENT, params);
}

/**
 * GTM's own tel: link-click trigger sends GA4 phone_click and the Ads call
 * conversion. This dataLayer event is informational: no container tag listens
 * for it, and there is no gtag event, so a click is never counted twice.
 */
export function trackPhoneClick(href: string) {
  if (!isAnalyticsEnabled()) return;
  pushDataLayer({
    event: "phone_click",
    link_url: href,
    link_text: "phone",
  });
}

/** Email clicks: GTM's mailto: link-click trigger does the counting, as for phone clicks. */
export function trackEmailClick(href: string) {
  if (!isAnalyticsEnabled()) return;
  pushDataLayer({
    event: "email_click",
    link_url: href,
    link_text: "email",
  });
}

export { AI_CHAT_LEAD_EVENT, FORM_NAMES, GENERATE_LEAD_EVENT };
