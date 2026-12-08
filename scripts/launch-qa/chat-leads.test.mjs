/**
 * AI chat lead notifications (src/lib/chat-leads/) against the real chat_leads migration running in
 * PGlite, a mock of Resend that honours idempotency keys as Resend does, and a mock of the Kosick
 * Chat Lead Handoff plugin's recovery routes. No network: every request is answered in this
 * process, so no database, inbox or WordPress is touched.
 *
 *   npm install   (PGlite is a devDependency)
 *   npm run test:chat-leads
 */
import assert from "node:assert/strict";
import { register } from "node:module";
import path from "node:path";
import { after, before, beforeEach, describe, it } from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import { createDatabase } from "./lib/pglite-rest.mjs";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
// The app imports "@/…" without extensions; map them to src/ and add ".ts" as the tracking tests do
register(
  "data:text/javascript," +
    encodeURIComponent(`
const SRC = ${JSON.stringify(pathToFileURL(path.join(root, "src")).href)};
export async function resolve(specifier, context, nextResolve) {
  if (specifier.startsWith("@/")) specifier = SRC + "/" + specifier.slice(2);
  try { return await nextResolve(specifier, context); }
  catch (error) {
    if ((/^\\.{1,2}\\//.test(specifier) || specifier.startsWith("file:")) && !/\\.[a-z]+$/i.test(specifier)) return nextResolve(specifier + ".ts", context);
    throw error;
  }
}`),
  import.meta.url,
);

const notify = await import("../../src/lib/chat-leads/notify.ts");
const details = await import("../../src/lib/chat-leads/details.ts");
const { chatLeadEmail } = await import("../../src/lib/chat-leads/email.ts");
const { sendEmail } = await import("../../src/lib/forms/email.ts");
const { verifySvixSignature } = await import("../../src/lib/resend-webhook.ts");
const { readLeadConfirmation } = await import("../../src/lib/chat-lead.ts");

/* ------------------------------------------------------------------------------- mock services */

let db;
let state;
const realFetch = globalThis.fetch;

function reset() {
  state = { emails: [], keys: new Map(), resend: "ok", supabase: "ok", rpcCalls: [], wpLeads: [], wpNotified: [], wordpress: "ok", wpListedEnv: [] };
}

async function mockFetch(input, init = {}) {
  const url = new URL(typeof input === "string" ? input : input.url);
  const body = typeof init.body === "string" ? init.body : "";
  const json = (status, data) => new Response(data === undefined ? null : JSON.stringify(data), { status, headers: { "content-type": "application/json" } });

  if (url.host === "supabase.test") {
    state.rpcCalls.push(url.pathname.split("/").pop());
    if (state.supabase === "down") return json(503, { message: "down" });
    const [status, data] = await db.handle(init.method || "GET", url.pathname, body, init.headers?.apikey, "test-secret");
    return json(status, data);
  }
  if (url.host === "resend.test" && url.pathname === "/emails") {
    if (init.headers?.Authorization !== "Bearer test-resend") return json(401, { message: "bad key" });
    const email = JSON.parse(body);
    const isAlert = email.subject.includes("delivery failed") || email.subject.includes("not delivered");
    if (state.resend === "fail" || (state.resend === "fail-except-alerts" && !isAlert)) return json(500, { message: "mock failure" });
    const key = init.headers["Idempotency-Key"];
    if (state.keys.has(key)) return json(200, { id: state.keys.get(key) });
    const id = `em_${state.emails.length + 1}`;
    state.keys.set(key, id);
    state.emails.push({ ...email, id, key });
    return json(200, { id });
  }
  if (url.host === "staging.kosick.com" && url.pathname.startsWith("/wp-json/kc-lead-handoff/v1/")) {
    if (init.headers?.["X-Kosick-Lead-Handoff"] !== ENV.CHAT_LEADS_WP_HANDOFF_SECRET) return json(401, { code: "rest_forbidden" });
    if (state.wordpress === "down") return json(503, { message: "down" });
    if (url.pathname.endsWith("/leads")) {
      state.wpListedEnv.push(url.searchParams.get("env"));
      return json(200, { leads: state.wpLeads.filter((l) => (l.env ?? "production") === url.searchParams.get("env")) });
    }
    if (url.pathname.endsWith("/notified")) {
      const note = JSON.parse(body);
      state.wpNotified.push(note);
      const lead = state.wpLeads.find((l) => l.lead_id === note.lead_id);
      if (lead) lead.website_email_id = note.email_id;
      return json(200, { ok: true });
    }
  }
  throw new Error(`unexpected request to ${url.href}`);
}

const ENV = {
  CHAT_LEADS_EMAIL: "live",
  FORMS_EMAIL: "off",
  RESEND_API_KEY: "test-resend",
  FORMS_RESEND_API_URL: "https://resend.test",
  SUPABASE_URL: "https://supabase.test",
  SUPABASE_SECRET_KEY: "test-secret",
  FORMS_FROM: "Kosick Communications Ltd. <info@kosick.com>",
  FORMS_NOTIFY_TO: "info@kosick.com",
  FORMS_TEST_TO: "qa@kosick.test",
  FORMS_ALERT_TO: "alerts@kosick.test",
  WORDPRESS_URL: "https://staging.kosick.com",
  CRON_SECRET: "test-cron",
  RESEND_WEBHOOK_SECRET: "whsec_dGVzdA==",
  CHAT_LEADS_WP_HANDOFF_SECRET: "handoff-secret-0123456789abcdef-0123456789",
  VERCEL_ENV: "production",
};
const ENV_KEYS = [...Object.keys(ENV), "CHAT_LEADS_NOTIFY_TO", "CHAT_LEADS_NOTIFY_BCC", "CHAT_LEADS_ALERT_TO", "FORMS_NOTIFY_BCC"];
const counts = ({ sent, failed, alerts }) => ({ sent, failed, alerts });

before(async () => {
  db = await createDatabase();
  globalThis.fetch = mockFetch;
});
after(async () => {
  globalThis.fetch = realFetch;
  await db.close();
});
beforeEach(async () => {
  reset();
  for (const key of ENV_KEYS) delete process.env[key];
  Object.assign(process.env, ENV);
  await db.query("delete from public.chat_leads");
});

/* ------------------------------------------------------------------------------------ helpers */

const hex = (n) => n.toString(16).padStart(32, "0");
const confirmation = (n, mode = "conversation", aliases = []) => ({ confirmed: true, leadId: `lead_${hex(n)}`, mode, aliases });
const transcript = [
  { role: "assistant", content: "Hi! How can we help? [CTA:form]" },
  { role: "user", content: "I'd like a quote for a website." },
  { role: "assistant", content: "Happy to help. May I have your name, phone and email?" },
  { role: "user", content: "My name is jane, 604-555-0100, jane@example.com" },
  { role: "assistant", content: "Thanks Jane, the team will be in touch." },
];
function conversationLead(n, overrides = {}) {
  return {
    confirmation: confirmation(n),
    ...details.extractContact(transcript),
    businessName: "",
    message: "My name is jane, 604-555-0100, jane@example.com",
    pageUrl: "https://www.kosick.com/contact/",
    sessionId: "session-0001",
    transcript,
    ipHash: "abc",
    ...overrides,
  };
}
const row = async (n) => (await db.query("select * from public.chat_leads where lead_key = $1", [`lead_${hex(n)}`]))[0];
/** The handoff plugin's listing of a lead (GET /wp-json/kc-lead-handoff/v1/leads). */
const wpLead = (n, overrides = {}) => ({
  lead_id: `lead_${hex(n)}`, wp_post_id: 13000 + n, mode: "conversation", created_gmt: new Date(Date.now() - 600_000).toISOString(),
  name: "Jane", email: "jane@example.com", phone: "604-555-0100", message: "My name is jane, 604-555-0100, jane@example.com",
  page_url: "https://www.kosick.com/contact/", session_id: "session-0001", transcript, website_email_id: "", ...overrides,
});
const makeDue = (n) => db.query("update public.chat_leads set next_attempt_at = now() - interval '1 second' where lead_key = $1", [`lead_${hex(n)}`]);

/* --------------------------------------------------------------------------------------- tests */

describe("switch and isolation", () => {
  it("does nothing at all while CHAT_LEADS_EMAIL is off (the default)", async () => {
    delete process.env.CHAT_LEADS_EMAIL;
    assert.equal(notify.chatLeadNotificationsEnabled(), false);
    await notify.recordChatLead(conversationLead(1));
    assert.deepEqual(counts(await notify.retryChatLeadNotifications()), { sent: 0, failed: 0, alerts: 0 });
    assert.equal(state.rpcCalls.length, 0, "no database call");
    assert.equal(state.emails.length, 0, "no email");
  });

  it("the contact form keeps its own switch: CHAT_LEADS_EMAIL=live does not turn FORMS_EMAIL on", async () => {
    const result = await sendEmail({ to: ["info@kosick.com"], subject: "x", html: "x", text: "x" }, "k1");
    assert.equal(result.ok, false);
    assert.equal(state.emails.length, 0);
  });

  it("test mode sends only to FORMS_TEST_TO and marks the subject", async () => {
    process.env.CHAT_LEADS_EMAIL = "test";
    await notify.recordChatLead(conversationLead(2));
    assert.equal(state.emails.length, 1);
    assert.deepEqual(state.emails[0].to, ["qa@kosick.test"]);
    assert.equal(state.emails[0].bcc, undefined);
    assert.match(state.emails[0].subject, /^\[TEST to info@kosick\.com\] \[Kosick Communications\] New chat lead: Jane$/);
  });
});

describe("conversation leads", () => {
  it("one email with the visitor's details and the whole conversation, to the contact form's recipient", async () => {
    await notify.recordChatLead(conversationLead(3));
    assert.equal(state.emails.length, 1);
    const email = state.emails[0];
    assert.deepEqual(email.to, ["info@kosick.com"]);
    assert.equal(email.from, "Kosick Communications Ltd. <info@kosick.com>");
    assert.equal(email.reply_to, "jane@example.com");
    assert.equal(email.subject, "[Kosick Communications] New chat lead: Jane");
    for (const text of ["Name: Jane", "Email: jane@example.com", "Phone: 604-555-0100", "Page: https://www.kosick.com/contact/", `Lead ID: lead_${hex(3)}`]) {
      assert.ok(email.text.includes(text), `text has "${text}"`);
    }
    assert.ok(email.text.includes("Visitor: I'd like a quote for a website."));
    assert.ok(email.text.includes("Assistant: Thanks Jane, the team will be in touch."));
    assert.ok(!email.text.includes("[CTA:"), "CTA markers are stripped");
    assert.ok(email.html.includes("<strong>Visitor:</strong> My name is jane"));
    const stored = await row(3);
    assert.equal(stored.notification_status, "sent");
    assert.equal(stored.notification_id, "em_1");
    assert.equal(stored.transcript.length, 5);
  });

  it("later replies that repeat the lead id refresh the transcript without another email", async () => {
    await notify.recordChatLead(conversationLead(4));
    const longer = [...transcript, { role: "user", content: "What are your hours?" }, { role: "assistant", content: "9 to 5." }];
    await notify.recordChatLead(conversationLead(4, { message: "", transcript: longer }));
    await notify.recordChatLead(conversationLead(4, { message: "" }));
    assert.equal(state.emails.length, 1);
    assert.equal((await row(4)).transcript.length, 7, "the longer transcript is kept, a shorter one never replaces it");
  });

  it("five simultaneous confirmations of the same new lead send one email", async () => {
    await Promise.all(Array.from({ length: 5 }, () => notify.recordChatLead(conversationLead(5))));
    assert.equal(state.emails.length, 1);
    assert.equal((await db.query("select count(*)::int as n from public.chat_leads")).at(0).n, 1);
  });
});

describe("form leads and form updates after a conversation", () => {
  it("a chatbot form lead is emailed with business and message", async () => {
    await notify.recordChatLead({
      confirmation: confirmation(6, "form", ["13361"]),
      name: "Sam Lee", email: "sam@example.com", phone: "778-555-0101", businessName: "Lee Dental",
      message: "Please call me about ads.", pageUrl: "https://www.kosick.com/services/", sessionId: "s-2",
      transcript: [{ role: "user", content: "hello" }], ipHash: null,
    });
    assert.equal(state.emails.length, 1);
    const email = state.emails[0];
    assert.equal(email.subject, "[Kosick Communications] New chat lead: Sam Lee");
    assert.ok(email.text.includes("Business: Lee Dental"));
    assert.ok(email.text.includes("Message: Please call me about ads."));
    assert.ok(email.text.includes("A new lead came in through the AI chat's contact form."));
    assert.ok(email.text.includes("https://staging.kosick.com/wp-admin/post.php?post=13361&action=edit"));
  });

  it("the form after a conversation sends one 'updated' email naming what changed; resubmitting the same details sends nothing", async () => {
    await notify.recordChatLead(conversationLead(7));
    const form = {
      confirmation: confirmation(7, "form", ["13370"]),
      name: "Jane", email: "jane@example.com", phone: "604-555-0199", businessName: "Jane's Bakery",
      message: "Looking for a new website.", pageUrl: "https://www.kosick.com/contact/", sessionId: "session-0001",
      transcript, ipHash: "abc",
    };
    await notify.recordChatLead(form);
    await notify.recordChatLead(form);
    assert.equal(state.emails.length, 2);
    const updated = state.emails[1];
    assert.equal(updated.subject, "[Kosick Communications] Updated chat lead: Jane");
    assert.match(updated.text, /changed: Phone, Business, Message/);
    assert.ok(updated.text.includes("Phone: 604-555-0199"));
    assert.ok(updated.html.includes("Phone (changed)"));
    assert.notEqual(updated.key, state.emails[0].key, "each version has its own idempotency key");
    const stored = await row(7);
    assert.equal(stored.wp_post_id, 13370, "the WordPress post id is learnt from the form answer");
    assert.equal(stored.details_version, 2);
    assert.deepEqual(stored.changed_fields, []);
  });

  it("empty form fields never erase details the conversation gave", async () => {
    await notify.recordChatLead(conversationLead(8));
    await notify.recordChatLead({ ...conversationLead(8), confirmation: confirmation(8, "form"), email: "", phone: "", message: "" });
    const stored = await row(8);
    assert.equal(stored.email, "jane@example.com");
    assert.equal(stored.phone, "604-555-0100");
    assert.equal(state.emails.length, 1);
  });

  it("an email address differing only in letter case is not a change", async () => {
    await notify.recordChatLead(conversationLead(9));
    await notify.recordChatLead({ ...conversationLead(9), email: "JANE@example.com", message: "" });
    assert.equal(state.emails.length, 1);
  });

  it("details that change while the first email is being sent are sent next, not lost", async () => {
    await notify.recordChatLead(conversationLead(10, { message: "" }));
    // Simulate the race at the database: a sender holds version 1 when the form changes the phone
    await db.query("update public.chat_leads set notification_status = 'pending', notified_version = 0 where lead_key = $1", [`lead_${hex(10)}`]);
    const [claimed] = await db.rpc("chat_lead_claim", { p_id: (await row(10)).id, p_limit: 1, p_max_attempts: 6, p_environment: "production" });
    await db.rpc("chat_lead_record", {
      p_lead_key: `lead_${hex(10)}`, p_wp_post_id: null, p_mode: "form", p_name: "", p_email: "", p_phone: "250-555-0000",
      p_business_name: "", p_message: "", p_page_url: "", p_session_id: "", p_transcript: [], p_ip_hash: null, p_environment: "production",
    });
    const finished = await db.rpc("chat_lead_finish", { p_id: claimed.id, p_version: claimed.details_version, p_ok: true, p_email_id: "em_x", p_error: null });
    assert.equal(finished.notification_status, "pending", "the newer version is owed");
    assert.deepEqual(finished.changed_fields, ["phone"]);
    const before = state.emails.length;
    await notify.retryChatLeadNotifications();
    assert.equal(state.emails.length, before + 1);
    assert.match(state.emails.at(-1).subject, /Updated chat lead/);
    assert.equal((await row(10)).notification_status, "sent");
  });
});

describe("retries, alerts and delivery status", () => {
  it("a failed send is retried with backoff and succeeds once Resend is back", async () => {
    state.resend = "fail";
    await notify.recordChatLead(conversationLead(11));
    let stored = await row(11);
    assert.equal(stored.notification_status, "failed");
    assert.equal(stored.notification_attempts, 1);
    assert.match(stored.last_error, /Resend 500/);
    const wait = (Date.parse(stored.next_attempt_at) - Date.now()) / 60_000;
    assert.ok(wait > 1.5 && wait <= 2, `first retry about 2 minutes later (${wait.toFixed(2)})`);

    state.resend = "ok";
    assert.deepEqual(counts(await notify.retryChatLeadNotifications()), { sent: 0, failed: 0, alerts: 0 }, "not before it is due");
    await makeDue(11);
    assert.deepEqual(counts(await notify.retryChatLeadNotifications()), { sent: 1, failed: 0, alerts: 0 });
    stored = await row(11);
    assert.equal(stored.notification_status, "sent");
    assert.equal(stored.last_error, null);
    assert.equal(state.emails.length, 1);
  });

  it("after six failed attempts one alert goes to FORMS_ALERT_TO, with the lead and its conversation", async () => {
    state.resend = "fail-except-alerts";
    await notify.recordChatLead(conversationLead(12));
    for (let i = 0; i < 7; i += 1) {
      await makeDue(12);
      await notify.retryChatLeadNotifications();
    }
    const stored = await row(12);
    assert.equal(stored.notification_attempts, 6, "stops at the limit");
    assert.equal(state.emails.length, 1, "exactly one alert");
    const alert = state.emails[0];
    assert.deepEqual(alert.to, ["alerts@kosick.test"]);
    assert.match(alert.subject, /^Website chat lead delivery failed: Jane$/);
    assert.ok(alert.text.includes("could not be emailed after 6 attempts"));
    assert.ok(alert.text.includes("Visitor: I'd like a quote"));
    assert.ok(stored.alerted_at);
  });

  it("a sender that died mid-send is taken over after its lease, and Resend's idempotency key prevents a second email", async () => {
    await notify.recordChatLead(conversationLead(13, { message: "" }));
    await db.query("update public.chat_leads set notification_status = 'pending', notified_version = 0 where lead_key = $1", [`lead_${hex(13)}`]);
    // A sender claims, sends, then dies before recording the outcome
    const [claimed] = await db.rpc("chat_lead_claim", { p_id: (await row(13)).id, p_limit: 1, p_max_attempts: 6, p_environment: "production" });
    const email = chatLeadEmail(claimed, { to: ["info@kosick.com"], bcc: [] }, "https://staging.kosick.com");
    await sendEmail(email, `chat_leads:${claimed.id}:v${claimed.details_version}`, "live");
    assert.deepEqual(counts(await notify.retryChatLeadNotifications()), { sent: 0, failed: 0, alerts: 0 }, "the lease is respected");
    await db.query("update public.chat_leads set claimed_until = now() - interval '1 second' where lead_key = $1", [`lead_${hex(13)}`]);
    await notify.retryChatLeadNotifications();
    assert.equal(new Set(state.emails.map((e) => e.key)).size, state.emails.length, "no key was emailed twice");
    assert.equal((await row(13)).notification_status, "sent");
  });

  it("records Resend delivery events; a late 'delayed' never overwrites 'delivered'", async () => {
    await notify.recordChatLead(conversationLead(14));
    const id = (await row(14)).notification_id;
    assert.equal(await notify.recordDeliveryEvent("email.delivered", id), "updated");
    assert.equal(await notify.recordDeliveryEvent("email.delivery_delayed", id), "unknown");
    assert.equal((await row(14)).delivery_status, "delivered");
    assert.equal(await notify.recordDeliveryEvent("email.opened", id), "ignored");
    assert.equal(await notify.recordDeliveryEvent("email.bounced", "em_unknown"), "unknown");
  });
});

describe("live mode requirements", () => {
  for (const missing of ["SUPABASE_URL", "CRON_SECRET", "RESEND_WEBHOOK_SECRET", "CHAT_LEADS_WP_HANDOFF_SECRET", "RESEND_API_KEY", "VERCEL_ENV"]) {
    it(`stays off without ${missing}, so WordPress keeps emailing`, async () => {
      delete process.env[missing];
      assert.equal(notify.chatLeadNotificationsEnabled(), false);
      assert.deepEqual(notify.chatLeadRelayHeaders(), {}, "no handoff is asked for");
      await notify.recordChatLead(conversationLead(40));
      assert.equal(state.emails.length + state.rpcCalls.length, 0);
    });
  }

  it("stays off when VERCEL_ENV is development or unknown", () => {
    for (const value of ["development", "staging"]) {
      process.env.VERCEL_ENV = value;
      assert.equal(notify.chatLeadNotificationsEnabled(), false, value);
    }
  });

  it("stays off with a handoff secret under 32 characters", () => {
    process.env.CHAT_LEADS_WP_HANDOFF_SECRET = "short";
    assert.equal(notify.chatLeadNotificationsEnabled(), false);
  });

  it("test mode needs only Resend and FORMS_TEST_TO, and never asks WordPress to stand down", () => {
    process.env.CHAT_LEADS_EMAIL = "test";
    for (const key of ["CRON_SECRET", "RESEND_WEBHOOK_SECRET", "CHAT_LEADS_WP_HANDOFF_SECRET"]) delete process.env[key];
    assert.equal(notify.chatLeadNotificationsEnabled(), true);
    assert.deepEqual(notify.chatLeadRelayHeaders(), {});
    delete process.env.FORMS_TEST_TO;
    assert.equal(notify.chatLeadNotificationsEnabled(), false);
  });
});

describe("one email per lead between WordPress and the website", () => {
  it("live mode sends the handoff secret and this environment to WordPress", () => {
    assert.deepEqual(notify.chatLeadRelayHeaders(), { "X-Kosick-Lead-Handoff": ENV.CHAT_LEADS_WP_HANDOFF_SECRET, "X-Kosick-Lead-Handoff-Env": "production" });
    process.env.VERCEL_ENV = "preview";
    assert.equal(notify.chatLeadRelayHeaders()["X-Kosick-Lead-Handoff-Env"], "preview");
  });

  it("emails a lead only when WordPress answered 'accepted'", () => {
    const lead = confirmation(41);
    assert.equal(notify.websiteOwnsLeadEmail("accepted", lead), true);
    assert.equal(notify.websiteOwnsLeadEmail("wordpress", lead), false, "WordPress emailed it before the switch");
    assert.equal(notify.websiteOwnsLeadEmail(null, lead), false, "plugin missing or another secret: WordPress emailed it");
    assert.equal(notify.websiteOwnsLeadEmail("bogus", lead), false);
  });

  it("test mode always emails (to FORMS_TEST_TO), whatever WordPress answered", () => {
    process.env.CHAT_LEADS_EMAIL = "test";
    assert.equal(notify.websiteOwnsLeadEmail(null, confirmation(42)), true);
  });
});

describe("when Supabase is unavailable", () => {
  it("retries the record briefly, then emails directly, once, and tells WordPress", async () => {
    state.supabase = "down";
    state.wpLeads = [wpLead(15)];
    await notify.recordChatLead(conversationLead(15));
    await notify.recordChatLead(conversationLead(15));
    assert.equal(state.rpcCalls.filter((n) => n === "chat_lead_record").length, 6, "three attempts per confirmation");
    assert.equal(state.emails.length, 1, "the repeat hits the same idempotency key");
    assert.match(state.emails[0].key, /^chat_leads:direct:lead_/);
    assert.ok(state.emails[0].text.includes("Phone: 604-555-0100"));
    assert.deepEqual(state.wpNotified[0], { lead_id: `lead_${hex(15)}`, wp_post_id: null, email_id: "em_1" });
  });

  it("once Supabase is back, reconciliation records that lead as already emailed: no second email", async () => {
    state.supabase = "down";
    state.wpLeads = [wpLead(16)];
    await notify.recordChatLead(conversationLead(16));
    state.supabase = "ok";
    const summary = await notify.retryChatLeadNotifications();
    assert.equal(summary.reconcile, "ok");
    assert.equal(summary.recovered, 1);
    assert.equal(state.emails.length, 1);
    const stored = await row(16);
    assert.equal(stored.recorded_by, "reconciled");
    assert.equal(stored.notification_status, "sent");
    assert.equal(stored.notification_id, "em_1");
    assert.equal(stored.wp_post_id, 13016);
  });

  it("if the direct email failed too, reconciliation records the lead and emails it then", async () => {
    state.supabase = "down";
    state.resend = "fail";
    state.wpLeads = [wpLead(17)];
    await notify.recordChatLead(conversationLead(17));
    assert.equal(state.emails.length, 0);
    assert.equal(state.wpNotified.length, 0);
    state.supabase = "ok";
    state.resend = "ok";
    const summary = await notify.retryChatLeadNotifications();
    assert.equal(summary.recovered, 1);
    assert.equal(summary.sent, 1);
    assert.equal(state.emails.length, 1);
    assert.match(state.emails[0].text, /Recovered from WordPress/);
    assert.ok(state.emails[0].text.includes("Visitor: I'd like a quote for a website."), "with the conversation WordPress saved");
  });

  it("a record that was stored although its answer was lost is marked sent, not emailed again", async () => {
    // The row exists (the database committed) but the website saw a failure and emailed directly
    await db.rpc("chat_lead_record", {
      p_lead_key: `lead_${hex(18)}`, p_wp_post_id: null, p_mode: "conversation", p_name: "Jane", p_email: "jane@example.com",
      p_phone: "", p_business_name: "", p_message: "", p_page_url: "", p_session_id: "", p_transcript: [], p_ip_hash: null, p_environment: "production",
    });
    state.wpLeads = [wpLead(18, { website_email_id: "em_direct" })];
    await db.query("update public.chat_leads set next_attempt_at = now() + interval '1 hour' where lead_key = $1", [`lead_${hex(18)}`]);
    await notify.retryChatLeadNotifications();
    await makeDue(18);
    await notify.retryChatLeadNotifications();
    assert.equal(state.emails.length, 0);
    const stored = await row(18);
    assert.equal(stored.notification_status, "sent");
    assert.equal(stored.notification_id, "em_direct");
  });

  it("reconciliation never changes or re-emails a lead the website recorded", async () => {
    await notify.recordChatLead(conversationLead(19));
    state.wpLeads = [wpLead(19, { name: "At", phone: "000" })];
    await notify.retryChatLeadNotifications();
    assert.equal(state.emails.length, 1);
    const stored = await row(19);
    assert.equal(stored.name, "Jane");
    assert.equal(stored.phone, "604-555-0100");
    assert.equal(stored.recorded_by, "website");
  });

  it("a WordPress outage only skips reconciliation; owed emails are still sent", async () => {
    state.wordpress = "down";
    state.resend = "fail";
    await notify.recordChatLead(conversationLead(20));
    state.resend = "ok";
    await makeDue(20);
    const summary = await notify.retryChatLeadNotifications();
    assert.equal(summary.reconcile, "failed");
    assert.equal(summary.sent, 1);
  });

  it("test mode never reconciles or writes to WordPress", async () => {
    process.env.CHAT_LEADS_EMAIL = "test";
    state.supabase = "down";
    state.wpLeads = [wpLead(21)];
    await notify.recordChatLead(conversationLead(21));
    assert.equal(state.emails.length, 1);
    assert.deepEqual(state.emails[0].to, ["qa@kosick.test"]);
    assert.equal(state.wpNotified.length, 0);
    state.supabase = "ok";
    assert.equal((await notify.retryChatLeadNotifications()).reconcile, "skipped");
  });
});

describe("Production and Preview share the database", () => {
  const as = (environment) => { process.env.VERCEL_ENV = environment; };

  it("each environment retries only its own failed leads", async () => {
    state.resend = "fail";
    as("preview");
    await notify.recordChatLead(conversationLead(50));
    as("production");
    await notify.recordChatLead(conversationLead(51));
    state.resend = "ok";
    await makeDue(50);
    await makeDue(51);
    as("production");
    assert.equal((await notify.retryChatLeadNotifications()).sent, 1);
    assert.equal((await row(50)).notification_status, "failed", "production left the preview lead alone");
    assert.equal((await row(51)).notification_status, "sent");
    as("preview");
    assert.equal((await notify.retryChatLeadNotifications()).sent, 1);
    assert.equal((await row(50)).notification_status, "sent");
    assert.equal((await row(50)).environment, "preview");
  });

  it("production never alerts about a preview lead, for failures or delivery", async () => {
    as("preview");
    state.resend = "fail-except-alerts";
    await notify.recordChatLead(conversationLead(52));
    state.resend = "ok";
    await notify.recordChatLead(conversationLead(53));
    await db.query("update public.chat_leads set notification_status = 'failed', notification_attempts = 6 where lead_key = $1", [`lead_${hex(52)}`]);
    await db.query("update public.chat_leads set notified_at = now() - interval '5 hours' where lead_key = $1", [`lead_${hex(53)}`]);
    const before = state.emails.length;
    as("production");
    const summary = await notify.retryChatLeadNotifications();
    assert.equal(summary.alerts + summary.deliveryAlerts, 0);
    assert.equal(state.emails.length, before);
    as("preview");
    const preview = await notify.retryChatLeadNotifications();
    assert.equal(preview.alerts, 1);
    assert.equal(preview.deliveryAlerts, 1);
  });

  it("recovery asks WordPress only for its own environment's handed-over leads", async () => {
    state.wpLeads = [wpLead(54, { env: "preview" }), wpLead(55)];
    as("production");
    const prod = await notify.retryChatLeadNotifications();
    assert.equal(prod.recovered, 1);
    assert.equal(await row(54), undefined, "production did not recover (or email) the preview test lead");
    assert.equal((await row(55)).environment, "production");
    as("preview");
    const preview = await notify.retryChatLeadNotifications();
    assert.equal(preview.recovered, 1);
    assert.equal((await row(54)).environment, "preview");
    assert.deepEqual(state.wpListedEnv, ["production", "preview"]);
  });
});

describe("delivery confirmation", () => {
  const sentHoursAgo = (n, hours) =>
    db.query(`update public.chat_leads set notified_at = now() - ($2 || ' hours')::interval where lead_key = $1`, [`lead_${hex(n)}`, String(hours)]);

  it("alerts once when an email has no 'delivered' event two hours after sending", async () => {
    await notify.recordChatLead(conversationLead(22));
    await sentHoursAgo(22, 1);
    assert.equal((await notify.retryChatLeadNotifications()).deliveryAlerts, 0, "not before two hours");
    await sentHoursAgo(22, 3);
    assert.equal((await notify.retryChatLeadNotifications()).deliveryAlerts, 1);
    assert.equal((await notify.retryChatLeadNotifications()).deliveryAlerts, 0, "only once");
    const alert = state.emails.at(-1);
    assert.deepEqual(alert.to, ["alerts@kosick.test"]);
    assert.equal(alert.subject, "Website chat lead email not delivered: Jane");
    assert.match(alert.text, /no delivery confirmation two hours after it was sent/);
    assert.match(alert.text, /Resend webhook/);
  });

  it("a delivered email is not alerted; a bounce is alerted at once", async () => {
    await notify.recordChatLead(conversationLead(23));
    await notify.recordChatLead(conversationLead(24));
    await notify.recordDeliveryEvent("email.delivered", (await row(23)).notification_id);
    await notify.recordDeliveryEvent("email.bounced", (await row(24)).notification_id);
    await sentHoursAgo(23, 5);
    const summary = await notify.retryChatLeadNotifications();
    assert.equal(summary.deliveryAlerts, 1);
    assert.match(state.emails.at(-1).text, /bounced/);
    assert.match(state.emails.at(-1).subject, /not delivered: Jane/);
  });

  it("a new version's email starts a fresh confirmation wait", async () => {
    await notify.recordChatLead(conversationLead(25));
    await sentHoursAgo(25, 3);
    await notify.retryChatLeadNotifications();
    await notify.recordChatLead({ ...conversationLead(25), confirmation: confirmation(25, "form"), phone: "250-555-0101", message: "" });
    const stored = await row(25);
    assert.equal(stored.delivery_alerted_at, null);
    assert.equal(stored.delivery_status, null);
  });
});

describe("recipients", () => {
  it("defaults to the contact form's FORMS_NOTIFY_TO and FORMS_NOTIFY_BCC; CHAT_LEADS_NOTIFY_TO overrides with a list", async () => {
    process.env.FORMS_NOTIFY_BCC = "monitor@kosick.test";
    await notify.recordChatLead(conversationLead(16));
    assert.deepEqual(state.emails[0].to, ["info@kosick.com"]);
    assert.deepEqual(state.emails[0].bcc, ["monitor@kosick.test"]);
    process.env.CHAT_LEADS_NOTIFY_TO = "info@kosick.com, bretton@kosick.test";
    await notify.recordChatLead(conversationLead(17));
    assert.deepEqual(state.emails[1].to, ["info@kosick.com", "bretton@kosick.test"]);
  });

  it("a controlled test can reach only the tester: CHAT_LEADS_NOTIFY_BCC=none and CHAT_LEADS_ALERT_TO", async () => {
    process.env.FORMS_NOTIFY_BCC = "monitor@kosick.test";
    process.env.CHAT_LEADS_NOTIFY_TO = "tester@kosick.test";
    process.env.CHAT_LEADS_NOTIFY_BCC = "none";
    process.env.CHAT_LEADS_ALERT_TO = "tester@kosick.test";
    state.resend = "fail-except-alerts";
    await notify.recordChatLead(conversationLead(30));
    for (let i = 0; i < 6; i += 1) {
      await makeDue(30);
      await notify.retryChatLeadNotifications();
    }
    state.resend = "ok";
    await notify.recordChatLead(conversationLead(31));
    const recipients = state.emails.flatMap((e) => [...e.to, ...(e.bcc ?? [])]);
    assert.ok(state.emails.length === 2, "one alert and one lead email");
    assert.deepEqual([...new Set(recipients)], ["tester@kosick.test"]);
  });
});

describe("details and email content", () => {
  it("extracts the email and phone as the plugin's Direct mode does", () => {
    const turns = (text) => [{ role: "user", content: text }];
    assert.deepEqual(details.extractContact(turns("Hi, I'm bob and my email is Bob.Smith@Example.org")), { name: "Bob", email: "Bob.Smith@Example.org", phone: "" });
    // The plugin takes the word before a phone number as a name ("at" → "At"); this does not
    assert.deepEqual(details.extractContact(turns("call me at +1 (604) 555-0147 please")), { name: "", email: "", phone: "+1 (604) 555-0147" });
    assert.equal(details.extractContact(turns("please, 604-555-0147")).name, "", "stop words are skipped");
    assert.equal(details.extractContact([{ role: "assistant", content: "My name is Kosick, 604-925-5800" }]).phone, "", "assistant text is ignored");
  });

  it("reads names carefully: no common words, whole names, the visitor's own capitals", () => {
    const name = (...messages) => details.extractContact(messages.map((content) => ({ role: "user", content }))).name;
    const cases = [
      ["I am interested in a video", ""],
      ["i'm wondering about prices", ""],
      ["This is great!", ""],
      ["Am I able to book?", ""],
      ["Interested, call 604 555 0100", ""],
      ["first, call me 6045550100", ""],
      ["you can email me at sarah@example.com", ""],
      ["I'm looking for SEO help. My name is Sarah Lee", "Sarah Lee"],
      ["my name is john smith and I run a bakery", "John Smith"],
      ["Hi, I'm Sarah from Acme", "Sarah"],
      ["hi i'm sarah.", "Sarah"],
      ["This is Marco Kosick, 604-555-0100", "Marco Kosick"],
      ["Sarah Lee 604-555-0100", "Sarah Lee"],
      ["Name: José Álvarez", "José Álvarez"],
      ["my name is McDonald", "McDonald"],
      ["First name John", "John"],
      ["I am Mary-Ann O'Neil", "Mary-Ann O'Neil"],
      ["I AM DAVE", "Dave"],
      ["Thanks! Bretton, bretton@kosick.com", "Bretton"],
    ];
    for (const [text, expected] of cases) assert.equal(name(text), expected, text);
    assert.equal(name("I need a website", "Priya"), "", "a bare word in its own message is not taken as a name");
    assert.equal(name("hello", "my name is priya"), "Priya", "found in a later message");
  });

  it("escapes everything the visitor typed in the HTML, and keeps headers on one line", () => {
    const email = chatLeadEmail(
      {
        id: "x", lead_key: `lead_${hex(1)}`, wp_post_id: null, first_mode: "form", recorded_by: "website", created_at: new Date().toISOString(),
        name: "<b>Eve</b>\nBcc: x@y.z", email: "not an email", phone: null, business_name: null,
        message: "<script>alert(1)</script>", page_url: null, transcript: [{ role: "user", content: "<img src=x onerror=1>" }],
        notified_version: 0, changed_fields: [],
      },
      { to: ["info@kosick.com"], bcc: [] },
      "https://staging.kosick.com",
    );
    assert.ok(!email.html.includes("<script>") && !email.html.includes("<img") && !email.html.includes("<b>Eve"));
    assert.ok(email.html.includes("&lt;script&gt;"));
    assert.ok(!email.subject.includes("\n"));
    assert.equal(email.replyTo, undefined, "an invalid address is not used as Reply-To");
  });

  it("cleans transcripts: only visitor and assistant turns, capped at 40", () => {
    const many = Array.from({ length: 50 }, (_, i) => ({ role: i % 2 ? "assistant" : "user", content: `m${i}` }));
    const clean = details.cleanTranscript([{ role: "system", content: "secret" }, ...many, { role: "user", content: 7 }]);
    assert.equal(clean.length, 40);
    assert.equal(clean[0].content, "m10");
    assert.ok(clean.every((t) => t.role === "user" || t.role === "assistant"));
  });

  it("accepts only http(s) page URLs and drops credentials", () => {
    assert.equal(details.cleanPageUrl("https://u:p@www.kosick.com/contact/"), "https://www.kosick.com/contact/");
    assert.equal(details.cleanPageUrl("javascript:alert(1)"), "");
    assert.equal(details.cleanPageUrl(42), "");
  });
});

describe("lead keys", () => {
  it("uses the plugin's lead_ id and learns the WordPress post id from an alias; a legacy answer uses wp-<id>", () => {
    assert.deepEqual(notify.leadKey(readLeadConfirmation({ success: true, leadId: 13361, lead_id: `lead_${hex(1)}` }, "form")), { key: `lead_${hex(1)}`, wpPostId: 13361 });
    assert.deepEqual(notify.leadKey(readLeadConfirmation({ success: true, leadId: 88 }, "form")), { key: "wp-88", wpPostId: 88 });
    assert.deepEqual(notify.leadKey(readLeadConfirmation({ reply: "x", lead_id: `lead_${hex(2)}` }, "conversation")), { key: `lead_${hex(2)}`, wpPostId: null });
  });
});

describe("Resend webhook signature", () => {
  const secret = `whsec_${Buffer.from("0123456789abcdef0123456789abcdef").toString("base64")}`;
  const sign = async (id, ts, body) => {
    const { createHmac } = await import("node:crypto");
    return `v1,${createHmac("sha256", Buffer.from(secret.slice(6), "base64")).update(`${id}.${ts}.${body}`).digest("base64")}`;
  };
  it("accepts a valid signature, rejects a tampered body, a wrong key and an old timestamp", async () => {
    const ts = String(Math.floor(Date.now() / 1000));
    const body = '{"type":"email.delivered","data":{"email_id":"em_1"}}';
    const signature = await sign("msg_1", ts, body);
    assert.equal(verifySvixSignature(secret, "msg_1", ts, `v1,bogus ${signature}`, body), true);
    assert.equal(verifySvixSignature(secret, "msg_1", ts, signature, body.replace("em_1", "em_2")), false);
    assert.equal(verifySvixSignature(`whsec_${Buffer.from("another-key-entirely").toString("base64")}`, "msg_1", ts, signature, body), false);
    const old = String(Math.floor(Date.now() / 1000) - 600);
    assert.equal(verifySvixSignature(secret, "msg_1", old, await sign("msg_1", old, body), body), false);
  });
});
