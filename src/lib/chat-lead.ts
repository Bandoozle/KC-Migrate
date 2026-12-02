/**
 * The AI Chat Assistant's lead confirmation, as the website consumes it.
 *
 * Proposed backend contract (pending the plugin upgrade and its verification):
 *   `lead_id: "lead_" + 32 lowercase hexadecimal characters`, with `lead_captured: true`
 * on the chat reply (a lead captured in conversation) and on the structured
 * lead form's answer. A lead_id exists only for a stored lead, so the website
 * also accepts it WITHOUT lead_captured: the backend may return the existing
 * lead_id on a later response so a lost response can be recovered (the plugin
 * returns a bare lead_id only for a persisted lead with verified ownership).
 * An explicit `lead_captured` must be the boolean true: false, or any other
 * value, always prevents tracking, even beside a lead_id. Counting each lead
 * once however often it is confirmed is the website's job.
 *
 * Before the upgrade the plugin answers with its existing fields: the chat
 * endpoint `reply`, `cta`, `leadSaved`; the lead endpoint `success`, `leadId`,
 * where leadId is the raw WordPress post id, a JSON integer. They stay backward
 * compatible, so a legacy confirmation (`leadSaved` or `success` true, plus a
 * `leadId`) is accepted too. A numeric string is tolerated as well.
 * When an answer carries both ids they are the same lead: the legacy id travels
 * as an alias so the lead is counted once, whichever id was seen first. A legacy
 * answer with no id cannot be told apart from a repeat, so it is not tracked.
 *
 * The website only trusts a confirmation. An HTTP 200 alone is not a lead,
 * and the only thing sent on to analytics is the validated lead id: it must
 * look like an opaque id, so a name, email or phone number cannot travel as one.
 */

export type ChatLeadMode = "conversation" | "form";

/** What the website's routes hand the browser once the backend has confirmed a lead. */
export type ChatLeadConfirmation = {
  confirmed: true;
  leadId: string;
  mode: ChatLeadMode;
  /** The same lead's other known ids (the legacy post id), so it is counted once. */
  aliases: string[];
};

/** The proposed id: `lead_` and 32 lowercase hexadecimal characters. */
const LEAD_ID = /^lead_[0-9a-f]{32}$/;
/** The plugin's existing leadId, a WordPress post id: 1 to 9 digits, no leading zero. A phone number is longer. */
const LEGACY_LEAD_ID = /^[1-9]\d{0,8}$/;

export function isValidLeadId(value: unknown): value is string {
  return typeof value === "string" && (LEAD_ID.test(value) || LEGACY_LEAD_ID.test(value));
}

/** The legacy post id as a string, from a JSON integer or a numeric string. */
function legacyLeadId(value: unknown): string | null {
  const text = typeof value === "number" && Number.isSafeInteger(value) ? String(value) : value;
  return typeof text === "string" && LEGACY_LEAD_ID.test(text) ? text : null;
}

/**
 * One definition of a usable session id, so the chat, the lead form and the outcome calls all send the same
 * value. The plugin requires 8 to 64 letters, digits or hyphens.
 */
export function cleanSessionId(value: unknown): string | undefined {
  return typeof value === "string" && /^[A-Za-z0-9-]{8,64}$/.test(value) ? value : undefined;
}

/** The confirmation in a backend answer, or null when the answer does not confirm a stored lead. */
export function readLeadConfirmation(
  data: Record<string, unknown> | null | undefined,
  mode: ChatLeadMode,
): ChatLeadConfirmation | null {
  if (!data || typeof data !== "object" || Array.isArray(data)) return null;
  const legacyId = legacyLeadId(data.leadId);

  // An explicit lead_captured must be the boolean true. false (or anything else) is final: never a lead, whatever else is present
  if ("lead_captured" in data && data.lead_captured !== true) return null;

  // The contract: a well-formed lead_id is a stored lead. A bare lead_id (no lead_captured) is recovery of an existing lead
  if (typeof data.lead_id === "string" && LEAD_ID.test(data.lead_id)) {
    return { confirmed: true, leadId: data.lead_id, mode, aliases: legacyId ? [legacyId] : [] };
  }
  // lead_captured true without a usable id, or a malformed lead_id: not enough to count a lead
  if ("lead_captured" in data || "lead_id" in data) return null;

  // The plugin's existing fields, until the upgrade
  const legacyConfirmed = mode === "form" ? data.success === true : data.leadSaved === true;
  return legacyConfirmed && legacyId ? { confirmed: true, leadId: legacyId, mode, aliases: [] } : null;
}
