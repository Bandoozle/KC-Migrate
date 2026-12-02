/**
 * Real-browser integration test of the AI chat's lead tracking against the UPGRADED Kosick staging plugin
 * (AI Chat Assistant 2.0.16 or later). NOT part of `npm run test:tracking`, and not run by default.
 *
 * It creates real leads on staging, so it refuses to run unless you opt in and point it at staging:
 *
 *   npm install --no-save playwright@1.64.1
 *   WORDPRESS_URL=https://staging.kosick.com NEXT_PUBLIC_ANALYTICS_ENABLED=true npx next build
 *   WORDPRESS_URL=https://staging.kosick.com NEXT_PUBLIC_ANALYTICS_ENABLED=true npx next start -p 3109
 *   CHAT_LEADS_CONFIRM=staging WORDPRESS_URL=https://staging.kosick.com node scripts/launch-qa/chat-leads.integration.mjs
 *
 * NEXT_PUBLIC_ANALYTICS_ENABLED is inlined at build time: it switches the host-gated tracking on for localhost.
 * Every request to a Google host is aborted in the browser, so nothing reaches GA4, Google Ads or GTM. The test reads
 * what the page queued (window.dataLayer) and inspects the aborted requests for personal data.
 * Each lead it creates carries the name "QA Test <run id>": delete them in WordPress afterwards.
 *
 * Checks: a conversational lead, a structured form lead, lost-response recovery, repeated confirmations and reloads,
 * two tabs confirming at the same moment, the GA4 property on all four events, and no personal data anywhere.
 */
const BASE = (process.env.BASE_URL || "http://localhost:3109").replace(/\/$/, "");
const GA4 = "G-XPYR1CEF3E";
const LEAD_ID = /^lead_[0-9a-f]{32}$/;

if (process.env.CHAT_LEADS_CONFIRM !== "staging") {
  console.error("Refusing to run: this creates real leads. Set CHAT_LEADS_CONFIRM=staging (and WORDPRESS_URL to staging).");
  process.exit(2);
}
const wp = new URL(process.env.WORDPRESS_URL || "https://invalid.example");
if (wp.hostname !== "staging.kosick.com") {
  console.error(`Refusing to run: WORDPRESS_URL is ${wp.hostname}, not staging.kosick.com. The site under test must use the same value.`);
  process.exit(2);
}

const { chromium } = await import("playwright");

const run = Date.now().toString(36);
const visitor = {
  name: `QA Test ${run}`,
  email: `qa-test-${run}@example.com`,
  phone: "604-555-0147",
  business: `QA Test Co ${run}`,
};
const personal = [visitor.name, visitor.email, visitor.phone, "6045550147", visitor.business, `qa-test-${run}`];

const results = [];
function check(ok, label, detail = "") {
  results.push(ok);
  console.log(`${ok ? "PASS" : "FAIL"}  ${label}${detail ? `  (${detail})` : ""}`);
}

const browser = await chromium.launch({ channel: "chrome" });

/** A visitor: a fresh browser context whose Google requests are aborted and inspected, and whose analytics we can read. */
async function visitorContext() {
  const context = await browser.newContext({ viewport: { width: 1280, height: 900 } });
  const googleRequests = [];
  await context.route(/(googletagmanager|google-analytics|analytics\.google|doubleclick|googleadservices|google)\.(com|net)\//, (route) => {
    const request = route.request();
    googleRequests.push(`${request.url()} ${request.postData() ?? ""}`);
    return route.abort();
  });
  return { context, googleRequests };
}
const commands = (page) =>
  page.evaluate(() =>
    (window.dataLayer || [])
      .filter((entry) => entry && Object.prototype.toString.call(entry) === "[object Arguments]" && entry[0] === "event")
      .map((entry) => ({ name: entry[1], params: entry[2] })),
  );
const chatLeads = async (page) => (await commands(page)).filter((c) => c.name === "ai_chat_submission" || c.name === "generate_lead");

async function openChat(page) {
  await page.goto(`${BASE}/contact/`, { waitUntil: "load" });
  await page.locator(".aca-launcher").click();
  await page.locator(".aca-input").waitFor();
}
/** Sends a message and returns the JSON of the website's /api/chat/ answer. */
async function say(page, text) {
  const answered = page.waitForResponse((r) => r.url().includes("/api/chat/") && !r.url().includes("/lead") && !r.url().includes("/outcome") && r.request().method() === "POST", { timeout: 60_000 });
  await page.locator(".aca-input").fill(text);
  await page.locator(".aca-send").click();
  return (await answered).json().catch(() => null);
}
const CONVERSATION = [
  "Hi, I'd like a quote for a new website for my business.",
  `My name is ${visitor.name} and my business is ${visitor.business}.`,
  `You can reach me at ${visitor.email} or ${visitor.phone}.`,
  "Please have someone contact me. That is all the detail I have, thank you.",
];
async function converseUntilLead(page) {
  let last = null;
  for (const text of CONVERSATION) {
    last = await say(page, text);
    if (last?.lead?.confirmed) return last;
  }
  for (let i = 0; i < 3 && !last?.lead?.confirmed; i += 1) last = await say(page, "Yes, please go ahead and save my details so the team can contact me.");
  return last;
}
async function fillAndSubmitForm(page) {
  await page.locator(".aca-modal input[name=name]").fill(visitor.name);
  await page.locator(".aca-modal input[name=business_name]").fill(visitor.business);
  await page.locator(".aca-modal input[name=email]").fill(visitor.email);
  await page.locator(".aca-modal input[name=phone]").fill(visitor.phone);
  await page.locator(".aca-modal textarea[name=message]").fill("QA test of lead tracking. Please ignore and delete.");
  await page.locator(".aca-lead-submit").click();
}
async function reachForm(page) {
  // Prefer the form CTA button (not the phone <a>), and retry: the AI does not always
  // return type=form on the first ask.
  const formCta = page.locator("button.aca-cta-btn").first();
  const prompts = [
    "I would like someone from your team to contact me.",
    "Please connect me with the team by form.",
    "Please show the contact form so I can leave my details.",
    "Open the lead form for me to fill out.",
  ];
  for (const text of prompts) {
    await say(page, text);
    await page.locator(".aca-typing").waitFor({ state: "detached" }).catch(() => {});
    if (await formCta.isVisible().catch(() => false)) break;
  }
  await formCta.click({ timeout: 15_000 });
  await page.locator(".aca-modal").waitFor();
}
function noPersonalData(label, dataLayerText, googleRequests) {
  const hit = personal.find((value) => dataLayerText.includes(value) || googleRequests.some((r) => r.includes(value)));
  check(!hit, `${label}: no personal information in the dataLayer or in any Google request`, hit ? `found "${hit}"` : "");
}

try {
  /* ----- 1. A conversational lead, repeated confirmations, a reload, and the engagement events ----- */
  {
    const { context, googleRequests } = await visitorContext();
    const page = await context.newPage();
    await openChat(page);
    const answer = await converseUntilLead(page);
    check(Boolean(answer?.lead?.confirmed) && LEAD_ID.test(answer?.lead?.leadId ?? ""), "conversation: the website route returns a confirmed lead with a lead_ id", JSON.stringify(answer?.lead));
    await page.waitForTimeout(300);
    let leads = await chatLeads(page);
    check(leads.length === 2 && leads.map((c) => c.name).join() === "ai_chat_submission,generate_lead", "conversation: exactly one ai_chat_submission and one generate_lead");
    check(leads.every((c) => c.params.lead_type === "ai_chat" && c.params.lead_mode === "conversation" && c.params.lead_id === answer?.lead?.leadId), "conversation: lead_type ai_chat, lead_mode conversation, the backend's lead_id");
    const names = (await commands(page)).map((c) => c.name);
    check(names.includes("ai_chat_open") && names.includes("ai_chat_start") && names.filter((n) => n === "ai_chat_open").length === 1 && names.filter((n) => n === "ai_chat_start").length === 1, "engagement: ai_chat_open and ai_chat_start once each", names.join());

    await say(page, "Thanks. Anything else you need from me?");
    await say(page, "No, that is everything.");
    check((await chatLeads(page)).length === 2, "repeated confirmations: later replies for the same lead do not count again");

    await page.reload({ waitUntil: "load" });
    await page.locator(".aca-launcher").click();
    await say(page, "One more question: what are your hours?");
    check((await chatLeads(page)).length === 0, "reload: the same lead confirmed again after a reload is not sent again");

    const all = JSON.stringify(await page.evaluate(() => JSON.parse(JSON.stringify(window.dataLayer || []))));
    const everyProperty = (await commands(page)).every((c) => c.params.send_to === GA4);
    check(everyProperty, `all chat events are addressed to ${GA4}`);
    noPersonalData("conversation", all + JSON.stringify(leads), googleRequests);
    check(await page.evaluate(() => Object.keys(localStorage).filter((k) => k.startsWith("kc_ai_chat_leads")).every((k) => JSON.parse(localStorage.getItem(k)).every((e) => Array.isArray(e) && e.length === 2))), "storage: only [id, time] pairs are remembered");
    await context.close();
  }

  /* ----- 2. A structured form lead ----- */
  {
    const { context, googleRequests } = await visitorContext();
    const page = await context.newPage();
    await openChat(page);
    await reachForm(page);
    const submitted = page.waitForResponse((r) => r.url().includes("/api/chat/lead/"));
    await fillAndSubmitForm(page);
    const body = await (await submitted).json();
    check(body.ok === true && LEAD_ID.test(body.lead?.leadId ?? ""), "form: the website route returns ok and a confirmed lead_ id", JSON.stringify(body.lead));
    await page.waitForTimeout(300);
    const leads = await chatLeads(page);
    check(leads.length === 2 && leads.every((c) => c.params.lead_mode === "form" && c.params.lead_id === body.lead?.leadId && c.params.send_to === GA4), "form: one ai_chat_submission and one generate_lead, mode form, to the right property");
    noPersonalData("form", JSON.stringify(leads), googleRequests);
    await context.close();
  }

  /* ----- 3. Lost-response recovery: the backend saves the lead, the browser never hears back, the visitor submits again ----- */
  {
    const { context, googleRequests } = await visitorContext();
    const page = await context.newPage();
    await openChat(page);
    await reachForm(page);
    let calls = 0;
    const ids = [];
    await page.route("**/api/chat/lead/", async (route) => {
      calls += 1;
      const response = await route.fetch();
      const body = await response.json().catch(() => null);
      if (body?.lead?.leadId) ids.push(body.lead.leadId);
      if (calls === 1) return route.abort("failed"); // the answer is lost on its way back
      return route.fulfill({ response });
    });
    await fillAndSubmitForm(page);
    await page.locator(".aca-lead-status.aca-error").waitFor({ timeout: 30_000 });
    check((await chatLeads(page)).length === 0, "recovery: nothing is counted while the confirmation is lost");
    await page.locator(".aca-lead-submit").click();
    await page.locator(".aca-lead-status.aca-success").waitFor({ timeout: 30_000 });
    await page.waitForTimeout(300);
    check(ids.length === 2 && ids[0] === ids[1], "recovery: the backend returned the SAME lead_id for the retry, not a second lead", ids.join(" / "));
    const leads = await chatLeads(page);
    check(leads.length === 2 && leads.every((c) => c.params.lead_id === ids[1]), "recovery: the lead is counted once, after the retry");
    noPersonalData("recovery", JSON.stringify(leads), googleRequests);
    await context.close();
  }

  /* ----- 4. Two tabs confirm the same, not yet counted, lead at the same moment ----- */
  {
    const { context } = await visitorContext();
    // The lead is saved straight through the website's route, so no page has counted it yet
    const saved = await (await context.request.post(`${BASE}/api/chat/lead/`, {
      data: { name: visitor.name, business_name: visitor.business, email: visitor.email, phone: visitor.phone, message: "QA test of simultaneous tabs. Please delete.", transcript: [], sessionId: crypto.randomUUID() },
    })).json();
    const leadId = saved?.lead?.leadId;
    check(LEAD_ID.test(leadId ?? ""), "tabs: a stored lead exists to confirm in two tabs at once", leadId);
    const confirmation = { reply: "Noted.", cta: null, lead: { confirmed: true, leadId, mode: "conversation", aliases: [] } };
    const one = await context.newPage();
    const two = await context.newPage();
    for (const tab of [one, two]) await tab.route("**/api/chat/", (route) => route.fulfill({ json: confirmation }));
    await openChat(one);
    await openChat(two);
    await Promise.all([say(one, "Checking in from the first tab."), say(two, "Checking in from the second tab.")]);
    await Promise.all([one.waitForTimeout(500), two.waitForTimeout(500)]);
    const counted = [...(await chatLeads(one)), ...(await chatLeads(two))];
    check(counted.length === 2 && counted.map((c) => c.name).sort().join() === "ai_chat_submission,generate_lead", "tabs: confirmed in two tabs at the same moment, the lead is counted once in total", `events: ${counted.length}`);
    await context.close();
  }
} finally {
  await browser.close();
}

console.log(`\n${results.filter(Boolean).length} of ${results.length} checks passed. Test leads are named "QA Test ${run}": delete them in WordPress.`);
process.exit(results.every(Boolean) ? 0 : 1);
