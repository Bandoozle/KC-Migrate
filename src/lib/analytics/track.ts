"use client";

import {
  FORM_NAMES,
  AI_CHAT_LEAD_EVENT,
  GENERATE_LEAD_EVENT,
  getGa4Id,
  isAnalyticsEnabled,
} from "./config";
import { isValidLeadId, type ChatLeadMode } from "../chat-lead";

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
 * AI chat: see trackAiChatLead. gtag `ai_chat_submission` and `generate_lead`, both
 * with lead_type "ai_chat", sent only after the backend confirms the lead and
 * once per backend lead_id, so reports classify the lead and see generate_lead as a repeat.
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

  // Any other form is the chat's lead form. Its lead is tracked by trackAiChatLead, after the backend's confirmation
  if (formName === FORM_NAMES.chatLead) {
    trackAiChatLead({ leadId: details.transactionId ?? "", mode: "form" });
    return;
  }

  const id = leadId(details.transactionId);
  if (!firstSend(id)) return;
  gtag("event", GENERATE_LEAD_EVENT, { send_to: getGa4Id(), form_name: formName, lead_id: id });
}

const STORE_KEY_LEADS = "kc_ai_chat_leads_v3";
const STORE_KEY_LEADS_OLD = ["kc_ai_chat_leads_v2"];
const STORE_KEY_ENGAGED = "kc_ai_chat_engaged_v1";
const LEAD_LOCK = "kc-ai-chat-lead";
/** How long a counted lead id is remembered, and the most ids kept. Old entries expire; the oldest go first. */
export const LEAD_MEMORY_TTL_MS = 14 * 24 * 60 * 60 * 1000;
export const LEAD_MEMORY_MAX = 50;
const sentChatKeys = new Set<string>();

type StoreKind = "local" | "session";

function storageOf(kind: StoreKind): Storage | null {
  try {
    return kind === "local" ? window.localStorage : window.sessionStorage;
  } catch {
    return null;
  }
}

function readSeen(kind: StoreKind, storageKey: string): string[] {
  try {
    const parsed = JSON.parse(storageOf(kind)?.getItem(storageKey) || "[]") as unknown;
    return Array.isArray(parsed) ? parsed.filter((value): value is string => typeof value === "string") : [];
  } catch {
    return [];
  }
}

function writeSeen(kind: StoreKind, storageKey: string, keys: string[]) {
  try {
    storageOf(kind)?.setItem(storageKey, JSON.stringify(keys.slice(-200)));
  } catch {
    /* blocked or full: the in-memory set still applies */
  }
}

/** True the first time a key is seen in this tab's session, across remounts and reloads. Storage may be blocked. */
function firstInSession(storageKey: string, key: string): boolean {
  const memoryKey = `${storageKey}:${key}`;
  if (sentChatKeys.has(memoryKey)) return false;
  sentChatKeys.add(memoryKey);
  const seen = readSeen("session", storageKey);
  if (seen.includes(key)) return false;
  writeSeen("session", storageKey, [...seen, key]);
  return true;
}

type SeenLead = [id: string, at: number];

function readSeenLeads(kind: StoreKind, now: number): SeenLead[] {
  try {
    const parsed = JSON.parse(storageOf(kind)?.getItem(STORE_KEY_LEADS) || "[]") as unknown;
    if (!Array.isArray(parsed)) return [];
    return parsed.filter(
      (entry): entry is SeenLead =>
        Array.isArray(entry) &&
        typeof entry[0] === "string" &&
        typeof entry[1] === "number" &&
        now - entry[1] < LEAD_MEMORY_TTL_MS &&
        entry[1] <= now + 60_000,
    );
  } catch {
    return [];
  }
}

/**
 * True when none of a lead's ids has been counted yet, and records them all.
 * A lead can be known by two ids (the plugin's post id and, after its upgrade,
 * the opaque lead_id), so seeing either one means it was already counted.
 * Remembered in memory and in this browser: localStorage, so a second tab or a
 * later visit is covered, for LEAD_MEMORY_TTL_MS and at most LEAD_MEMORY_MAX ids.
 * Only opaque ids are stored, never details. Must run inside the lead lock so a
 * read and its write are one step across tabs.
 */
function firstOfLead(ids: string[], now = Date.now()): boolean {
  const seenInMemory = ids.some((id) => sentChatKeys.has(`lead:${id}`));
  ids.forEach((id) => sentChatKeys.add(`lead:${id}`));
  const kind: StoreKind = storageOf("local") ? "local" : "session";
  for (const old of STORE_KEY_LEADS_OLD) {
    try {
      storageOf(kind)?.removeItem(old);
    } catch {
      /* ignore */
    }
  }
  const stored = readSeenLeads(kind, now);
  const seen = seenInMemory || ids.some((id) => stored.some(([storedId]) => storedId === id));
  const next = [...stored.filter(([storedId]) => !ids.includes(storedId)), ...ids.map((id): SeenLead => [id, now])];
  try {
    storageOf(kind)?.setItem(STORE_KEY_LEADS, JSON.stringify(next.slice(-LEAD_MEMORY_MAX)));
  } catch {
    /* blocked or full: the in-memory set still applies */
  }
  return !seen;
}

/** Runs `task` with an exclusive, cross-tab lock when the browser has Web Locks (all current ones, on https). */
function withLeadLock(task: () => void): Promise<void> | void {
  const locks = typeof window !== "undefined" ? (window.navigator as Navigator | undefined)?.locks : undefined;
  if (!locks || typeof locks.request !== "function") {
    task();
    return;
  }
  let ran = false;
  return Promise.resolve(
    locks.request(LEAD_LOCK, () => {
      ran = true;
      task();
    }),
  ).catch(() => {
    if (!ran) task();
  });
}

/**
 * An AI chat lead, sent only once the backend has confirmed the lead is stored,
 * and only once per lead: a repeated confirmation (a later chat reply carrying
 * the same lead, a lost-response recovery, a remounted widget, a reload, another
 * tab, even two tabs confirming at the same moment) never counts again. The
 * check and the sending happen inside one cross-tab lock. `aliases` are the
 * lead's other known ids, so a lead first counted by its legacy post id is not
 * counted again when a response brings its new opaque lead_id.
 * `ai_chat_submission` and `generate_lead` carry lead_type "ai_chat" and the
 * lead_id. Nothing personal is ever a parameter: the id is checked for the
 * shape of an opaque id, so a name, email or phone number cannot be sent as one.
 * `mode` says whether the lead came from the conversation or the lead form.
 */
export function trackAiChatLead(details: { leadId: string; mode: ChatLeadMode; aliases?: string[] }): Promise<void> | void {
  if (!isAnalyticsEnabled()) return;
  if (!isValidLeadId(details.leadId)) return;
  const ids = [...new Set([details.leadId, ...(details.aliases ?? []).filter(isValidLeadId)])];
  return withLeadLock(() => {
    if (!firstOfLead(ids)) return;
    const params = {
      send_to: getGa4Id(),
      form_name: FORM_NAMES.chatLead,
      lead_type: "ai_chat",
      lead_mode: details.mode,
      lead_id: details.leadId,
    };
    gtag("event", AI_CHAT_LEAD_EVENT, params);
    gtag("event", GENERATE_LEAD_EVENT, params);
  });
}

/**
 * Engagement, not leads: `ai_chat_open` when a visitor opens the chat and
 * `ai_chat_start` when they send their first message. Each fires once per chat
 * session id (a new chat is a new session). No parameters beyond the GA4 id:
 * the session id and the messages stay out of analytics.
 */
export function trackAiChatEngagement(event: "ai_chat_open" | "ai_chat_start", sessionId: string) {
  if (!isAnalyticsEnabled() || !sessionId) return;
  if (!firstInSession(STORE_KEY_ENGAGED, `${event}:${sessionId}`)) return;
  gtag("event", event, { send_to: getGa4Id() });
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
