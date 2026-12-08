// The AI chat routes end to end against local mocks: the WordPress AI Chat Assistant plugin
// (aca/v1/chat and aca/v1/lead) with the Kosick Chat Lead Handoff plugin in front of it, Supabase
// (PostgREST over the real chat_leads migration in PGlite) and Resend. Nothing leaves this machine: WORDPRESS_URL, SUPABASE_URL and the Resend API URL all
// point at the mock, so no real lead, database or inbox is touched.
//
//   npm install   (PGlite is a devDependency)
//   npx next build && node scripts/launch-qa/chat-leads-mock.mjs
//
// Starts a production server per configuration on port 3111 (mock on 3197).
import { spawn } from "node:child_process";
import { createHmac } from "node:crypto";
import http from "node:http";
import path from "node:path";
import { createDatabase } from "./lib/pglite-rest.mjs";

const MOCK_PORT = 3197;
const APP_PORT = 3111;
const MOCK = `http://127.0.0.1:${MOCK_PORT}`;
const APP = `http://127.0.0.1:${APP_PORT}`;
const ROOT = path.resolve(import.meta.dirname, "../..");
const HANDOFF_SECRET = "local-handoff-secret-0123456789abcdef0123";
const WEBHOOK_SECRET = `whsec_${Buffer.from("local-test-webhook-key-000000000").toString("base64")}`;

const db = await createDatabase();
let state;
function reset() {
  // plugin: "handoff" (the handoff plugin is installed with HANDOFF_SECRET) or "absent"
  state = { emails: [], keys: new Map(), rpc: [], wp: [], resend: "ok", supabase: "ok", plugin: "handoff", wpEmails: 0, headersSeen: [], handedOver: [], notified: [], envSeen: [] };
}
reset();

const readBody = (req) =>
  new Promise((resolve) => {
    const chunks = [];
    req.on("data", (c) => chunks.push(c));
    req.on("end", () => resolve(Buffer.concat(chunks).toString()));
  });
const send = (res, status, data) => {
  res.writeHead(status, { "Content-Type": "application/json" });
  res.end(data === undefined ? "" : JSON.stringify(data));
};

// The plugin's answers, as AI Chat Assistant 2.0.16 gives them (Direct mode)
const LEAD = { a: `lead_${"a".repeat(32)}`, b: `lead_${"b".repeat(32)}`, c: `lead_${"c".repeat(32)}`, d: `lead_${"d".repeat(32)}` };
// LEAD.c came in before the handoff: WordPress emailed it, so the handoff plugin answers "wordpress"
const EMAILED_BY_WORDPRESS = new Set([LEAD.c]);
function pluginChat(body) {
  const last = body.messages.at(-1)?.content ?? "";
  if (/604-555-0100/.test(last)) return { reply: "Thanks Jane, the team will be in touch.", cta: null, leadSaved: true, lead_captured: true, lead_id: LEAD.a };
  if (body.sessionId === "session-aaaa") return { reply: "We are open 9 to 5.", cta: null, lead_id: LEAD.a };
  if (body.sessionId === "session-old") return { reply: "Welcome back.", cta: null, lead_id: LEAD.c };
  return { reply: "Happy to help. What is your name, phone and email?", cta: { type: "form", label: "Send a message" } };
}
function pluginLead(body) {
  if (body.sessionId === "session-aaaa") return { success: true, leadId: 900, lead_id: LEAD.a };
  return { success: true, leadId: 901, lead_id: LEAD.b, lead_captured: true };
}

const mock = http.createServer(async (req, res) => {
  const url = new URL(req.url, MOCK);
  const raw = await readBody(req);
  const given = req.headers["x-kosick-lead-handoff"];
  if (url.pathname === "/wp-json/aca/v1/chat" || url.pathname === "/wp-json/aca/v1/lead") {
    const route = url.pathname.endsWith("chat") ? "chat" : "lead";
    state.wp.push(route);
    state.headersSeen.push(given ?? null);
    state.envSeen.push(req.headers["x-kosick-lead-handoff-env"] ?? null);
    const answer = route === "chat" ? pluginChat(JSON.parse(raw)) : pluginLead(JSON.parse(raw));
    const handoff = state.plugin === "handoff" && given === HANDOFF_SECRET;
    // As the plugins do: a new lead is emailed by WordPress unless it was handed over
    if (answer.lead_captured) {
      if (handoff) state.handedOver.push(answer.lead_id);
      else state.wpEmails += 1;
    }
    const verdict = !handoff ? null : EMAILED_BY_WORDPRESS.has(answer.lead_id) ? "wordpress" : "accepted";
    res.writeHead(200, { "Content-Type": "application/json", ...(verdict ? { "X-Kosick-Lead-Handoff": verdict } : {}) });
    return res.end(JSON.stringify(answer));
  }
  if (url.pathname.startsWith("/wp-json/kc-lead-handoff/v1/")) {
    if (state.plugin !== "handoff" || given !== HANDOFF_SECRET) return send(res, 401, { code: "rest_forbidden" });
    if (url.pathname.endsWith("/leads")) {
      return send(res, 200, { leads: (state.wpListed ?? []).filter((l) => (l.env ?? "production") === url.searchParams.get("env")) });
    }
    if (url.pathname.endsWith("/notified")) {
      state.notified.push(JSON.parse(raw));
      return send(res, 200, { ok: true });
    }
  }
  if (url.pathname.startsWith("/rest/v1/")) {
    state.rpc.push(url.pathname.split("/").pop());
    if (state.supabase === "down") return send(res, 503, { message: "down" });
    const [status, data] = await db.handle(req.method, url.pathname, raw, req.headers.apikey, "test-secret");
    return send(res, status, data);
  }
  if (url.pathname === "/emails" && req.method === "POST") {
    if (req.headers.authorization !== "Bearer test-resend") return send(res, 401, { message: "bad key" });
    if (state.resend === "fail") return send(res, 500, { message: "mock failure" });
    const email = JSON.parse(raw);
    const key = req.headers["idempotency-key"];
    if (state.keys.has(key)) return send(res, 200, { id: state.keys.get(key) });
    const id = `em_${state.emails.length + 1}`;
    state.keys.set(key, id);
    state.emails.push({ ...email, id, key });
    return send(res, 200, { id });
  }
  send(res, 404, { message: `mock: no route ${url.pathname}` });
});
await new Promise((resolve) => mock.listen(MOCK_PORT, "127.0.0.1", resolve));

const BASE_ENV = {
  WORDPRESS_URL: MOCK,
  RESEND_API_KEY: "test-resend",
  FORMS_RESEND_API_URL: MOCK,
  SUPABASE_URL: MOCK,
  SUPABASE_SECRET_KEY: "test-secret",
  FORMS_EMAIL: "off",
  FORMS_NOTIFY_TO: "info@kosick.com",
  FORMS_TEST_TO: "qa@kosick.test",
  CRON_SECRET: "test-cron",
  IP_HASH_SECRET: "test-ip",
  VERCEL_ENV: "production",
};

let server;
async function start(extra) {
  const env = { ...process.env, ...BASE_ENV, ...extra, PORT: String(APP_PORT) };
  for (const key of ["CHAT_LEADS_EMAIL", "CHAT_LEADS_NOTIFY_TO", "RESEND_WEBHOOK_SECRET", "CHAT_LEADS_WP_HANDOFF_SECRET", "TURNSTILE_SECRET_KEY", "NEXT_PUBLIC_TURNSTILE_SITE_KEY", "FORMS_NOTIFY_BCC"]) {
    if (!(key in extra)) delete env[key];
  }
  server = spawn(process.execPath, [path.join(ROOT, "node_modules/next/dist/bin/next"), "start", "-p", String(APP_PORT)], { cwd: ROOT, env, stdio: ["ignore", "pipe", "pipe"] });
  server.stderr.on("data", (d) => process.env.VERBOSE && process.stderr.write(d));
  for (let i = 0; i < 100; i += 1) {
    try {
      if ((await fetch(`${APP}/`)).status) return;
    } catch {}
    await new Promise((r) => setTimeout(r, 200));
  }
  throw new Error("server did not start");
}
async function stop() {
  server.kill();
  await new Promise((r) => server.once("exit", r));
}

const post = async (route, body, headers = {}) => {
  const response = await fetch(`${APP}${route}`, { method: "POST", headers: { "content-type": "application/json", ...headers }, body: typeof body === "string" ? body : JSON.stringify(body) });
  return { status: response.status, body: await response.json().catch(() => null) };
};
/** after() runs once the response is sent: wait for its effect. */
async function waitFor(predicate, ms = 5000) {
  const until = Date.now() + ms;
  while (Date.now() < until) {
    if (await predicate()) return true;
    await new Promise((r) => setTimeout(r, 50));
  }
  return false;
}
const settle = () => new Promise((r) => setTimeout(r, 600));

const results = [];
function check(ok, label, detail = "") {
  results.push(ok);
  console.log(`${ok ? "PASS" : "FAIL"}  ${label}${!ok && detail ? `  (${detail})` : ""}`);
}

const greeting = { role: "assistant", content: "Hi! How can we help?" };
const ask = { role: "user", content: "I'd like a quote for a website." };
const details = { role: "user", content: "My name is jane, 604-555-0100, jane@example.com" };
const conversation = (extra = []) => ({ messages: [greeting, ask, { role: "assistant", content: "Happy to help." }, details, ...extra], sessionId: "session-aaaa", pageUrl: "https://www.kosick.com/contact/" });

try {
  /* ----- 1. CHAT_LEADS_EMAIL unset: the routes behave exactly as before ----- */
  await start({});
  {
    const chat = await post("/api/chat/", conversation());
    check(chat.status === 200 && chat.body.lead?.leadId === LEAD.a && chat.body.reply.startsWith("Thanks Jane"), "off: chat answers and confirms the lead as before");
    const lead = await post("/api/chat/lead/", { name: "Sam", email: "sam@example.com", phone: "778-555-0101", sessionId: "session-bbbb" });
    check(lead.status === 200 && lead.body.ok === true && lead.body.lead?.leadId === LEAD.b, "off: the chatbot form answers as before");
    await settle();
    check(state.rpc.length === 0 && state.emails.length === 0, "off: no database call and no email", `rpc ${state.rpc.length}, emails ${state.emails.length}`);
    check(state.headersSeen.every((h) => h === null) && state.wpEmails === 2, "off: no handoff is asked for, so WordPress emails both leads as today");
    const retry = await fetch(`${APP}/api/forms/retry/`, { headers: { authorization: "Bearer test-cron" } }).then((r) => r.json());
    check(retry.ok === true && "notificationsSent" in retry && "relaysSent" in retry && retry.chatLeads?.sent === 0, "off: the retry job still reports the forms, and does nothing for chat leads");
    const webhook = await post("/api/resend/webhook/", "{}");
    check(webhook.status === 503, "off: the webhook refuses until RESEND_WEBHOOK_SECRET is set");
  }
  await stop();

  /* ----- 2a. live without every requirement: acts as off ----- */
  reset();
  await start({ CHAT_LEADS_EMAIL: "live", CHAT_LEADS_WP_HANDOFF_SECRET: HANDOFF_SECRET });
  {
    await post("/api/chat/", conversation());
    await settle();
    check(state.headersSeen.every((h) => h === null) && state.emails.length === 0 && state.rpc.length === 0 && state.wpEmails === 1, "live without RESEND_WEBHOOK_SECRET: stays off, WordPress keeps emailing");
  }
  await stop();

  /* ----- 2. live: conversation lead, later replies, form update, form lead ----- */
  reset();
  await db.query("delete from public.chat_leads");
  await start({ CHAT_LEADS_EMAIL: "live", RESEND_WEBHOOK_SECRET: WEBHOOK_SECRET, CHAT_LEADS_WP_HANDOFF_SECRET: HANDOFF_SECRET });
  {
    const chat = await post("/api/chat/", conversation(), { "x-forwarded-for": "203.0.113.7" });
    check(chat.status === 200 && chat.body.lead?.leadId === LEAD.a, "live: the visitor's answer is unchanged");
    check(await waitFor(() => state.emails.length === 1), "live: the captured conversation lead is emailed once");
    check(state.headersSeen.at(-1) === HANDOFF_SECRET && state.wpEmails === 0 && state.handedOver.includes(LEAD.a), "live: WordPress was handed the email, so it sent none");
    check(state.envSeen.at(-1) === "production", "live: WordPress is told the lead came from production");
    const first = state.emails[0];
    check(first?.subject === "[Kosick Communications] New chat lead: Jane" && first.to.join() === "info@kosick.com" && first.reply_to === "jane@example.com", "live: subject, recipient and Reply-To", JSON.stringify(first && { s: first.subject, to: first.to, r: first.reply_to }));
    check(["Phone: 604-555-0100", "Email: jane@example.com", "Page: https://www.kosick.com/contact/", "Visitor: I'd like a quote for a website.", "Assistant: Thanks Jane, the team will be in touch."].every((t) => first?.text.includes(t)), "live: the email has the details and the whole conversation, including the reply");

    await post("/api/chat/", conversation([{ role: "assistant", content: "Thanks Jane." }, { role: "user", content: "What are your hours?" }]));
    await settle();
    check(state.emails.length === 1, "live: a later reply repeating the lead id sends nothing more");
    const [stored] = await db.query("select transcript, ip_hash from public.chat_leads where lead_key = $1", [LEAD.a]);
    check(stored?.transcript.length === 7, "live: the stored transcript grew with the later reply", String(stored?.transcript.length));
    check(typeof stored?.ip_hash === "string" && stored.ip_hash.length === 64 && !stored.ip_hash.includes("203.0.113.7"), "live: only a keyed hash of the visitor's IP is stored");

    const update = await post("/api/chat/lead/", { name: "Jane Doe", business_name: "Jane's Bakery", email: "jane@example.com", phone: "604-555-0199", message: "New website please.", transcript: conversation().messages, sessionId: "session-aaaa", pageUrl: "https://www.kosick.com/contact/" });
    check(update.status === 200 && update.body.lead?.leadId === LEAD.a, "live: the form after the conversation answers with the same lead");
    check(await waitFor(() => state.emails.length === 2), "live: one 'updated' email follows");
    const updated = state.emails[1];
    check(updated?.subject === "[Kosick Communications] Updated chat lead: Jane Doe" && /changed: Name, Phone, Business, Message/.test(updated.text) && updated.text.includes("post.php?post=900"), "live: it names what changed and links the WordPress lead", updated?.text.slice(0, 200));

    await post("/api/chat/lead/", { name: "Jane Doe", business_name: "Jane's Bakery", email: "jane@example.com", phone: "604-555-0199", message: "New website please.", sessionId: "session-aaaa" });
    await settle();
    check(state.emails.length === 2, "live: resubmitting the same details sends nothing");

    const form = await post("/api/chat/lead/", { name: "Sam Lee", business_name: "Lee Dental", email: "sam@example.com", phone: "778-555-0101", message: "Call me about ads.", transcript: [greeting, { role: "user", content: "hello" }], sessionId: "session-bbbb", pageUrl: "https://www.kosick.com/services/" });
    check(form.status === 200 && form.body.lead?.leadId === LEAD.b, "live: a chatbot form lead answers as before");
    check(await waitFor(() => state.emails.length === 3), "live: the form lead is emailed");
    check(state.emails[2]?.subject === "[Kosick Communications] New chat lead: Sam Lee" && state.emails[2].text.includes("Business: Lee Dental"), "live: form lead details in the email");

    const chatOnly = await post("/api/chat/", { messages: [greeting, ask], sessionId: "session-cccc" });
    await settle();
    check(chatOnly.status === 200 && !chatOnly.body.lead && state.emails.length === 3, "live: a chat without a confirmed lead records and sends nothing");

    // A lead WordPress emailed before the switch, continued after it
    await post("/api/chat/", { messages: [greeting, { role: "user", content: "Back again" }], sessionId: "session-old" });
    await settle();
    check(state.emails.length === 3 && (await db.query("select 1 from public.chat_leads where lead_key = $1", [LEAD.c])).length === 0, "live: a lead WordPress already emailed ('wordpress') is not emailed again");

    // The handoff plugin missing (deactivated, or another secret): WordPress emails, the website does not
    state.plugin = "absent";
    await db.query("delete from public.chat_leads where lead_key = $1", [LEAD.a]);
    const before = state.emails.length;
    const unhanded = await post("/api/chat/", conversation());
    await settle();
    check(unhanded.status === 200 && unhanded.body.lead?.leadId === LEAD.a, "plugin missing: the visitor's answer is unchanged");
    check(state.emails.length === before && state.wpEmails === 1, "plugin missing: WordPress emails the lead and the website sends nothing", `emails ${state.emails.length - before}, wp ${state.wpEmails}`);
    state.plugin = "handoff";

    // Delivery status through the signed webhook
    const event = JSON.stringify({ type: "email.delivered", data: { email_id: state.emails[2].id } });
    const id = "msg_local_1";
    const ts = String(Math.floor(Date.now() / 1000));
    const sig = `v1,${createHmac("sha256", Buffer.from(WEBHOOK_SECRET.slice(6), "base64")).update(`${id}.${ts}.${event}`).digest("base64")}`;
    const unsigned = await post("/api/resend/webhook/", event, { "svix-id": id, "svix-timestamp": ts, "svix-signature": "v1,AAAA" });
    check(unsigned.status === 401, "webhook: a bad signature is refused");
    const signed = await post("/api/resend/webhook/", event, { "svix-id": id, "svix-timestamp": ts, "svix-signature": sig });
    const [delivered] = await db.query("select delivery_status from public.chat_leads where lead_key = $1", [LEAD.b]);
    check(signed.status === 200 && signed.body.outcome === "updated" && delivered?.delivery_status === "delivered", "webhook: a signed 'delivered' event is recorded on the lead");
  }

  /* ----- 3. Resend down at capture time: retried by the existing cron endpoint ----- */
  {
    state.resend = "fail";
    await db.query("delete from public.chat_leads where lead_key = $1", [LEAD.b]);
    await post("/api/chat/lead/", { name: "Sam Lee", email: "sam@example.com", phone: "778-555-0101", sessionId: "session-bbbb" });
    await waitFor(async () => (await db.query("select notification_status from public.chat_leads where lead_key = $1", [LEAD.b]))[0]?.notification_status === "failed");
    const [failed] = await db.query("select notification_status, notification_attempts from public.chat_leads where lead_key = $1", [LEAD.b]);
    check(failed?.notification_status === "failed" && failed.notification_attempts === 1, "retry: a failed send is recorded as failed, attempt 1");
    state.resend = "ok";
    await db.query("update public.chat_leads set next_attempt_at = now() where lead_key = $1", [LEAD.b]);
    const unauthorised = await fetch(`${APP}/api/forms/retry/`);
    check(unauthorised.status === 401, "retry: the cron endpoint still requires CRON_SECRET");
    const retry = await fetch(`${APP}/api/forms/retry/`, { headers: { authorization: "Bearer test-cron" } }).then((r) => r.json());
    const [sent] = await db.query("select notification_status from public.chat_leads where lead_key = $1", [LEAD.b]);
    check(retry.chatLeads?.sent === 1 && sent?.notification_status === "sent", "retry: the cron endpoint sends it", JSON.stringify(retry));
  }

  /* ----- 3b. Recovery: a handed-over lead the website never recorded ----- */
  {
    const before = state.emails.length;
    state.wpListed = [{ lead_id: LEAD.d, wp_post_id: 903, mode: "form", created_gmt: new Date(Date.now() - 600_000).toISOString(), name: "Robin Diaz", email: "robin@example.com", phone: "604-555-0177", message: "Please call.", page_url: "https://www.kosick.com/", session_id: "session-dddd", transcript: [{ role: "user", content: "Please call." }], website_email_id: "" }];
    const retry = await fetch(`${APP}/api/forms/retry/`, { headers: { authorization: "Bearer test-cron" } }).then((r) => r.json());
    check(retry.chatLeads?.recovered === 1 && retry.chatLeads?.reconcile === "ok" && state.emails.length === before + 1, "recovery: the retry job records and emails a handed-over lead the website missed", JSON.stringify(retry.chatLeads));
    check(state.emails.at(-1)?.subject === "[Kosick Communications] New chat lead: Robin Diaz" && state.emails.at(-1).text.includes("Recovered from WordPress"), "recovery: the email says it was recovered");
    await fetch(`${APP}/api/forms/retry/`, { headers: { authorization: "Bearer test-cron" } });
    check(state.emails.length === before + 1, "recovery: the next run sends nothing more");
    state.wpListed = [];
  }

  /* ----- 3c. Supabase down at capture: emailed directly and WordPress told ----- */
  {
    await db.query("delete from public.chat_leads where lead_key = $1", [LEAD.b]);
    const before = state.emails.length;
    state.supabase = "down";
    const form = await post("/api/chat/lead/", { name: "Sam Lee", email: "sam@example.com", phone: "778-555-0101", sessionId: "session-bbbb" });
    check(form.status === 200, "Supabase down: the visitor's answer is unchanged");
    check(await waitFor(() => state.notified.length === 1, 8000), "Supabase down: the lead is emailed directly and WordPress is told", JSON.stringify(state.notified));
    check(state.emails.length === before + 1 && state.notified[0]?.lead_id === LEAD.b && state.notified[0]?.email_id === state.emails.at(-1)?.id, "Supabase down: one email, its id recorded in WordPress");
    state.supabase = "ok";
    state.wpListed = [{ lead_id: LEAD.b, wp_post_id: 901, mode: "form", created_gmt: new Date().toISOString(), name: "Sam Lee", email: "sam@example.com", phone: "778-555-0101", message: "", page_url: "", session_id: "session-bbbb", transcript: [], website_email_id: state.notified[0]?.email_id }];
    const retry = await fetch(`${APP}/api/forms/retry/`, { headers: { authorization: "Bearer test-cron" } }).then((r) => r.json());
    const [recovered] = await db.query("select notification_status, recorded_by from public.chat_leads where lead_key = $1", [LEAD.b]);
    check(retry.chatLeads?.recovered === 1 && state.emails.length === before + 1 && recovered?.notification_status === "sent", "Supabase back: the lead is recorded as already emailed, with no second email", JSON.stringify(retry.chatLeads));
    state.wpListed = [];
  }
  await stop();

  /* ----- 3d. A Preview deployment on the same database ----- */
  reset();
  await db.query("delete from public.chat_leads");
  await start({ CHAT_LEADS_EMAIL: "live", RESEND_WEBHOOK_SECRET: WEBHOOK_SECRET, CHAT_LEADS_WP_HANDOFF_SECRET: HANDOFF_SECRET, CHAT_LEADS_NOTIFY_TO: "tester@kosick.test", VERCEL_ENV: "preview" });
  {
    // A production lead waiting for a retry, and a production lead in WordPress's handoff list
    await db.query(
      `insert into public.chat_leads (lead_key, first_mode, environment, name, notification_status, notification_attempts, next_attempt_at)
       values ($1, 'form', 'production', 'Production Visitor', 'failed', 1, now() - interval '1 minute')`,
      [LEAD.c],
    );
    state.wpListed = [{ lead_id: LEAD.d, wp_post_id: 903, mode: "form", created_gmt: new Date(Date.now() - 600_000).toISOString(), name: "Production Recovery", email: "p@example.com", phone: "", message: "", page_url: "", session_id: "", transcript: [], website_email_id: "" }];
    await post("/api/chat/", conversation());
    check(await waitFor(() => state.emails.length === 1), "preview: its own lead is emailed");
    check(state.envSeen.at(-1) === "preview" && state.emails[0]?.to.join() === "tester@kosick.test", "preview: WordPress is told 'preview', and the email goes to the tester");
    const rpcBefore = state.rpc.length;
    const retry = await fetch(`${APP}/api/forms/retry/`, { headers: { authorization: "Bearer test-cron" } }).then((r) => r.json());
    const tablesRead = state.rpc.slice(rpcBefore).filter((n) => n === "contact_submissions" || n === "newsletter_signups");
    check(typeof retry.skipped === "string" && tablesRead.length === 0, "preview: the retry job never touches production's contact and newsletter rows", JSON.stringify(retry));
    const [production] = await db.query("select notification_status from public.chat_leads where lead_key = $1", [LEAD.c]);
    check(production?.notification_status === "failed" && state.emails.length === 1, "preview: the retry job leaves production's chat leads alone");
    check(retry.chatLeads?.recovered === 0 && (await db.query("select 1 from public.chat_leads where lead_key = $1", [LEAD.d])).length === 0, "preview: recovery ignores production's handed-over leads");
    state.wpListed = [];
  }
  await stop();

  /* ----- 4. test mode: only FORMS_TEST_TO ----- */
  reset();
  await db.query("delete from public.chat_leads");
  await start({ CHAT_LEADS_EMAIL: "test" });
  {
    await post("/api/chat/", conversation());
    check(await waitFor(() => state.emails.length === 1), "test: the lead is emailed");
    check(state.emails[0]?.to.join() === "qa@kosick.test" && state.emails[0].subject.startsWith("[TEST to info@kosick.com]"), "test: only to FORMS_TEST_TO, subject marked");
    check(state.headersSeen.every((h) => h === null) && state.wpEmails === 1, "test: WordPress is not asked to stand down and still emails the team");
  }
  await stop();
} catch (error) {
  console.error(error);
  results.push(false);
  if (server && server.exitCode === null) await stop();
} finally {
  mock.close();
  await db.close();
}

console.log(`\n${results.filter(Boolean).length} of ${results.length} checks passed.`);
process.exit(results.every(Boolean) ? 0 : 1);
