/**
 * Request header carrying the shared secret to the Kosick Chat Lead Handoff WordPress plugin
 * (wordpress/kosick-chat-lead-handoff/), and the response header it answers with ("accepted")
 * when it stood the AI Chat Assistant's own lead email down for that request.
 */
export const HANDOFF_HEADER = "X-Kosick-Lead-Handoff";

/** The environment (production or preview) handing a lead over; the plugin stores it on the lead. */
export const HANDOFF_ENV_HEADER = "X-Kosick-Lead-Handoff-Env";
