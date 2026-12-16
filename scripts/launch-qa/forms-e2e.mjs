// Contact and newsletter forms in a real (headless) Chrome against a local production build, with
// Cloudflare's official Turnstile TEST keys.
//
// Real: the Turnstile widget and Cloudflare's siteverify (test secrets only).
// Mocked, on this machine: Resend, Supabase (PostgREST over PGlite, running the real migrations)
// and WordPress. No email leaves the machine and no real database or inbox is touched.
//
//   npm install --no-save playwright@1.64.1
//   NEXT_PUBLIC_TURNSTILE_SITE_KEY=1x00000000000000000000AA NEXT_PUBLIC_ANALYTICS_ENABLED=true npx next build
//   node scripts/launch-qa/forms-e2e.mjs
//   npx next build            # afterwards: that build has a test key in it, never deploy it
//
// Test keys answer with one fixed token, hostname "example.com" and no action. Two small shims make
// that behave like real keys, so the site's own checks run unchanged: the page suffixes each token
// with the widget's action and a nonce, and a local proxy strips the suffix, asks Cloudflare, then
// answers with that action and the site's hostname. Real-key hostname and action values are
// therefore NOT exercised here.
import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { chromium } from "playwright";

const ROOT = path.resolve(import.meta.dirname, "../..");
const OUT = process.env.QA_OUT || path.join(os.tmpdir(), "kosick-forms-e2e");
fs.mkdirSync(OUT, { recursive: true });
const MOCK = "http://127.0.0.1:3199";
const APP = "http://127.0.0.1:3108";
const SITE_KEY = "1x00000000000000000000AA";
const BLOCK_KEY = "2x00000000000000000000AB";
const INTERACTIVE_KEY = "3x00000000000000000000FF";
const SECRETS = {
  pass: "1x0000000000000000000000000000000AA",
  fail: "2x0000000000000000000000000000000AA",
  spent: "3x0000000000000000000000000000000AA",
};

const results = [];
function check(name, ok, detail = "") {
  results.push(Boolean(ok));
  console.log(`${ok ? "PASS" : "FAIL"}  ${name}${detail ? `  — ${detail}` : ""}`);
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// ---------------------------------------------------------------- database: the real migrations
const { PGlite } = await import("@electric-sql/pglite");
const db = new PGlite();
await db.exec(`
  create role anon; create role authenticated; create role service_role;
  create schema cron;
  create function cron.schedule(name text, spec text, command text) returns bigint language sql as 'select 1::bigint';
`);
for (const file of ["20261028120000_form_submissions.sql", "20261029120000_autoresponse_id.sql", "20261216120000_form_rate_limits.sql"]) {
  const sql = fs.readFileSync(path.join(ROOT, "supabase/migrations", file), "utf8");
  await db.exec(sql.replace(/create extension if not exists pg_cron[^;]*;/, ""));
}
const TABLES = ["contact_submissions", "newsletter_signups"];
const rows = async (table) => (await db.query(`select * from public.${table} order by created_at`)).rows;

/** The part of PostgREST the forms use. */
async function postgrest(method, url, body) {
  const rpc = url.pathname.match(/^\/rest\/v1\/rpc\/form_rate_limit_hit$/);
  if (rpc) {
    const { p_key, p_window_seconds } = JSON.parse(body);
    return [200, (await db.query("select public.form_rate_limit_hit($1,$2) as n", [p_key, p_window_seconds])).rows[0].n];
  }
  const table = url.pathname.split("/").pop();
  if (!TABLES.includes(table)) return [404, {}];
  const values = [];
  const where = [];
  for (const [column, raw] of url.searchParams) {
    if (["select", "order", "limit"].includes(column)) continue;
    if (!/^\w+$/.test(column)) return [400, {}];
    const [op, value] = [raw.slice(0, raw.indexOf(".")), raw.slice(raw.indexOf(".") + 1)];
    if (op === "in") {
      const list = value.slice(1, -1).split(",");
      where.push(`${column} in (${list.map((v) => `$${values.push(v)}`).join(",")})`);
    } else {
      where.push(`${column} ${{ eq: "=", neq: "<>", gt: ">", lt: "<" }[op]} $${values.push(value)}`);
    }
  }
  const filter = where.length ? `where ${where.join(" and ")}` : "";
  try {
    if (method === "GET") {
      const found = (await db.query(`select * from public.${table} ${filter} order by created_at limit ${Number(url.searchParams.get("limit") || 1000)}`, values)).rows;
      return [200, found, { "Content-Range": `0-0/${found.length}` }];
    }
    const input = JSON.parse(body);
    const columns = Object.keys(input);
    if (method === "POST") {
      const inserted = await db.query(
        `insert into public.${table} (${columns.join(",")}) values (${columns.map((_, i) => `$${i + 1}`).join(",")}) returning *`,
        columns.map((c) => input[c]),
      );
      return [201, inserted.rows];
    }
    const set = columns.map((c) => `${c} = $${values.push(input[c])}`).join(",");
    await db.query(`update public.${table} set ${set} ${filter}`, values);
    return [204];
  } catch (error) {
    return [error.code === "23505" ? 409 : 400, { code: error.code, message: error.message }];
  }
}

// ---------------------------------------------------------------- mocks and the Turnstile proxy
const state = { emails: [], relays: 0, verdict: "pass", cloudflare: [] };
const mock = http.createServer(async (req, res) => {
  const chunks = [];
  for await (const chunk of req) chunks.push(chunk);
  const body = Buffer.concat(chunks).toString();
  const url = new URL(req.url, MOCK);
  const send = (status, data, headers = {}) => {
    res.writeHead(status, { "Content-Type": "application/json", ...headers });
    res.end(data === undefined ? "" : JSON.stringify(data));
  };
  if (url.pathname.startsWith("/rest/v1/")) return send(...(await postgrest(req.method, url, body)));
  if (url.pathname === "/emails") {
    state.emails.push(JSON.parse(body));
    return send(200, { id: `email_${state.emails.length}` });
  }
  if (url.pathname === "/siteverify") {
    const form = new URLSearchParams(body);
    const [token, action, , host] = (form.get("response") || "").split("|");
    // The app must be using the pass secret it was configured with; the proxy picks the test verdict
    if (form.get("secret") !== SECRETS.pass) return send(200, { success: false, "error-codes": ["invalid-input-secret"] });
    const answer = await (
      await fetch("https://challenges.cloudflare.com/turnstile/v0/siteverify", {
        method: "POST",
        body: new URLSearchParams({ secret: SECRETS[state.verdict], response: token }),
      })
    ).json();
    state.cloudflare.push({ verdict: state.verdict, success: answer.success, codes: answer["error-codes"] });
    return send(200, answer.success ? { ...answer, action, hostname: host || "127.0.0.1" } : answer);
  }
  if (url.pathname === "/wp-admin/admin-ajax.php") {
    state.relays += 1;
    return send(200, { success: true });
  }
  send(404, {});
});
await new Promise((r) => mock.listen(3199, "127.0.0.1", r));

// ---------------------------------------------------------------- app server
let app = null;
async function startApp(extra = {}) {
  const env = { ...process.env };
  for (const name of Object.keys(env)) if (/^(FORMS_|SUPABASE_|RESEND_|TURNSTILE_|CHAT_LEADS_|VERCEL|CRON_|IP_HASH)/.test(name)) delete env[name];
  Object.assign(env, {
    WORDPRESS_URL: MOCK,
    SUPABASE_URL: MOCK,
    SUPABASE_SECRET_KEY: "mock",
    IP_HASH_SECRET: "mock",
    FORMS_EMAIL: "live",
    FORMS_WORDPRESS_RELAY: "off",
    FORMS_NOTIFY_TO: "staff-mock@example.test",
    RESEND_API_KEY: "mock",
    FORMS_RESEND_API_URL: MOCK,
    TURNSTILE_SECRET_KEY: SECRETS.pass,
    FORMS_TURNSTILE_VERIFY_URL: `${MOCK}/siteverify`,
    ...extra,
  });
  app = spawn(process.execPath, [path.join(ROOT, "node_modules/next/dist/bin/next"), "start", "-p", "3108"], { cwd: ROOT, env, stdio: ["ignore", "pipe", "pipe"] });
  app.log = "";
  for (const stream of [app.stdout, app.stderr]) stream.on("data", (d) => (app.log += d));
  for (let i = 0; i < 80; i += 1) {
    try {
      if ((await fetch(`${APP}/robots.txt`)).ok) return;
    } catch {}
    await sleep(500);
  }
  throw new Error("app did not start");
}
let serverLog = "";
async function stopApp() {
  if (!app) return;
  const exited = new Promise((r) => app.once("exit", r));
  app.kill();
  await exited;
  serverLog += app.log;
  app = null;
}
async function reset() {
  await db.exec("delete from public.contact_submissions; delete from public.newsletter_signups; delete from public.form_rate_limits;");
  Object.assign(state, { emails: [], relays: 0, verdict: "pass", cloudflare: [] });
}
/** A fresh instance with empty database and counters. */
async function fresh(extra) {
  await stopApp();
  await reset();
  await startApp(extra);
}

// ---------------------------------------------------------------- browser helpers
const browser = await chromium.launch({ channel: "chrome", headless: true });
let ipCounter = 0;

async function open(route, { width = 1440, height = 900, siteKey = SITE_KEY, blockTurnstile = false, clock = false } = {}) {
  const context = await browser.newContext({ viewport: { width, height }, isMobile: width < 500, hasTouch: width < 800 });
  const page = await context.newPage();
  const seen = { posts: [], errors: [] };
  const ip = `198.51.100.${(ipCounter += 1)}`;
  page.on("pageerror", (e) => seen.errors.push(e.message));
  await context.route(/googletagmanager|google-analytics|doubleclick|googleadservices|googlesyndication|google\.com/, (r) => r.abort());
  await context.route("**/api/contact-form/", async (r) => {
    seen.posts.push(r.request().postData() || "");
    await r.continue({ headers: { ...r.request().headers(), "x-forwarded-for": ip } });
  });
  if (blockTurnstile) await context.route("https://challenges.cloudflare.com/**", (r) => r.abort());
  if (siteKey !== SITE_KEY) {
    await context.route("**/_next/static/**/*.js", async (r) => {
      const response = await r.fetch();
      await r.fulfill({ response, body: (await response.text()).replaceAll(SITE_KEY, siteKey) });
    });
  }
  // Test keys issue one constant token; make each unique and carry the widget's action
  await context.addInitScript(() => {
    if (window !== window.top) return;
    window.__tokens = [];
    // Wrap render once Cloudflare's script has loaded: this runs before the site's own onload
    document.addEventListener(
      "load",
      (event) => {
        if (!event.target?.src?.includes("/turnstile/v0/") || !window.turnstile) return;
        const real = window.turnstile;
        const render = real.render.bind(real);
        window.turnstile = Object.assign({}, real, {
          render: (element, options) =>
            render(element, {
              ...options,
              callback: (token) => {
                const unique = `${token}|${options.action}|${crypto.randomUUID()}|${location.hostname}`;
                window.__tokens.push(unique);
                options.callback(unique);
              },
            }),
        });
      },
      true,
    );
  });
  if (clock) await page.clock.install();
  await page.goto(APP + route, { waitUntil: "load" });
  await sleep(600);
  return { context, page, seen };
}

const events = (page, name) => page.evaluate((n) => (window.dataLayer || []).filter((e) => e.event === n), name);
const tokens = (page) => page.evaluate(() => window.__tokens.length);
/** The widget has issued at least `n` tokens. */
const solved = (page, n = 1) => page.waitForFunction((min) => window.__tokens.length >= min, n, { timeout: 25_000 });

const newsletter = (page) => page.locator("form:has(#footer-newsletter-email)");
const contact = (page) => page.locator("form[data-kc-lead]");
const FIELD = { name: "field652327-6b", email: "field4d218f-d3", phone: "field7ef1b0-96", message: "field34af12-76" };

async function signUp(page, email) {
  await page.locator("#footer-newsletter-email").fill(email);
  await sleep(1600);
  await newsletter(page).locator("button[type=submit]").click();
}
async function fillContact(page, email) {
  await contact(page).locator(`[name="${FIELD.name}"]`).fill("E2E Tester");
  await contact(page).locator(`[name="${FIELD.email}"]`).fill(email);
  await contact(page).locator(`[name="${FIELD.phone}"]`).fill("604-555-0100");
  await contact(page).locator(`[name="${FIELD.message}"]`).fill("Automated test");
}
async function sendContact(page, email) {
  await fillContact(page, email);
  await sleep(1600);
  await contact(page).locator("button[type=submit]").click();
}
const newsletterDone = (page) => newsletter(page).getByRole("status").waitFor({ timeout: 25_000 });
const alertText = async (form) => (await form.getByRole("alert").last().textContent({ timeout: 25_000 }))?.trim();

/** A POST straight at the API, as a script would send it. */
async function api(fields, ip = `203.0.113.${(ipCounter += 1)}`) {
  const data = new FormData();
  for (const [key, value] of Object.entries(fields)) data.set(key, value);
  const response = await fetch(`${APP}/api/contact-form/`, { method: "POST", body: data, headers: { "x-forwarded-for": ip } });
  return { status: response.status, body: await response.json().catch(() => null) };
}
const direct = (extra = {}) => ({
  formKey: "newsletter",
  "field3d8246-7e": "bot@example.test",
  _kosick_elapsed: "9999",
  _kosick_submission: randomUUID(),
  ...extra,
});
const testToken = (action = "newsletter", host = "127.0.0.1") => `XXXX.DUMMY.TOKEN.XXXX|${action}|${randomUUID()}|${host}`;
const nothingHappened = async () => state.emails.length === 0 && (await rows("newsletter_signups")).length === 0 && (await rows("contact_submissions")).length === 0;

try {
  // ------------------------------------------------ 1. legitimate submissions
  console.log("\n# Legitimate submissions (real widget, real Cloudflare test verification)");
  await fresh();
  for (const width of [1440, 390]) {
    const label = width > 500 ? "desktop" : "mobile";
    await reset();
    let { context, page, seen } = await open("/services/", { width });
    await solved(page);
    await signUp(page, `news-${label}@example.test`);
    await newsletterDone(page);
    await sleep(800);
    check(`${label} newsletter: inline success, stays on the page`, page.url().endsWith("/services/") && /on the list/.test(await newsletter(page).getByRole("status").textContent()));
    let [row] = await rows("newsletter_signups");
    check(`${label} newsletter: stored in the real schema, both emails sent`, row?.notification_status === "sent" && row?.autoresponse_status === "sent" && state.emails.length === 2, `${row?.notification_status}/${row?.autoresponse_status}/${state.emails.length}`);
    check(`${label} newsletter: notification to the team address, confirmation to the visitor`,
      state.emails[0]?.to[0] === "staff-mock@example.test" && state.emails[0]?.subject === "Kosick Communications Ltd. subscribe form" &&
      state.emails[1]?.to[0] === `news-${label}@example.test` && state.emails[1]?.subject === "Thanks for subscribing!");
    check(`${label} newsletter: one kosick_newsletter_signup event`, (await events(page, "kosick_newsletter_signup")).length === 1);
    await solved(page, 2).catch(() => {});
    check(`${label} newsletter: widget issues a new token after use`, (await tokens(page)) >= 2);
    await context.close();

    await reset();
    ({ context, page, seen } = await open("/contact/", { width }));
    await solved(page);
    await fillContact(page, `lead-${label}@example.test`);
    await sleep(1600);
    await contact(page).locator("button[type=submit]").dblclick();
    await page.waitForURL("**/thanks/", { timeout: 25_000 });
    await sleep(800);
    check(`${label} contact: reaches /thanks/`, page.url().endsWith("/thanks/"));
    check(`${label} contact: a double click sends one request`, seen.posts.length === 1, String(seen.posts.length));
    [row] = await rows("contact_submissions");
    check(`${label} contact: stored, notification and confirmation sent`, row?.notification_status === "sent" && row?.autoresponse_status === "sent" && state.emails.length === 2 && state.emails[0].reply_to === `lead-${label}@example.test`);
    check(`${label} contact: one kosick_contact_lead event with its transaction id`, (await events(page, "kosick_contact_lead")).filter((e) => e.transaction_id).length === 1);
    check(`${label} contact: no page errors`, seen.errors.length === 0, seen.errors.join("; "));
    await context.close();
  }

  await reset();
  {
    const { context, page } = await open("/");
    await solved(page, 2);
    await sendContact(page, "home-lead@example.test");
    await page.waitForURL("**/thanks/", { timeout: 25_000 });
    check("Home page: contact form works with the footer widget on the same page", (await rows("contact_submissions")).length === 1);
    await context.close();
  }
  await reset();
  {
    const { context, page } = await open("/services/");
    await page.locator("a[href='/contact/']:visible").first().click();
    await page.waitForURL("**/contact/");
    await contact(page).waitFor();
    await sendContact(page, "nav-lead@example.test");
    await page.waitForURL("**/thanks/", { timeout: 25_000 });
    check("Client-side navigation to /contact/: the new widget works", (await rows("contact_submissions")).length === 1);
    await context.close();
  }

  // ------------------------------------------------ 2. tokens
  console.log("\n# Tokens: missing, invalid, expired, reused");
  await fresh();
  let r = await api(direct());
  check("Missing token → 400", r.status === 400 && /security check/.test(r.body?.error) && (await nothingHappened()), String(r.status));
  state.verdict = "fail";
  r = await api(direct({ "cf-turnstile-response": testToken() }));
  check("Invalid token (Cloudflare refuses it) → 400", r.status === 400 && (await nothingHappened()), JSON.stringify(state.cloudflare.at(-1)));
  state.verdict = "spent";
  r = await api(direct({ "cf-turnstile-response": testToken() }));
  check("Expired or spent token (Cloudflare: timeout-or-duplicate) → 400", r.status === 400 && state.cloudflare.at(-1)?.codes?.includes("timeout-or-duplicate") && (await nothingHappened()), JSON.stringify(state.cloudflare.at(-1)));
  state.verdict = "pass";
  r = await api(direct({ "cf-turnstile-response": testToken("contact") }));
  check("Token from the other form → 400", r.status === 400 && (await nothingHappened()));
  r = await api(direct({ "cf-turnstile-response": testToken("newsletter", "evil.example") }));
  check("Token from another hostname → 400", r.status === 400 && (await nothingHappened()));
  const once = testToken();
  const first = await api(direct({ "cf-turnstile-response": once, "field3d8246-7e": "one@example.test" }));
  const second = await api(direct({ "cf-turnstile-response": once, "field3d8246-7e": "two@example.test" }));
  check("Reused token → accepted once, then 400", first.status === 200 && second.status === 400 && (await rows("newsletter_signups")).length === 1, `${first.status}, ${second.status}`);
  await reset();
  const race = testToken();
  const both = await Promise.all(["a", "b"].map((x) => api(direct({ "cf-turnstile-response": race, "field3d8246-7e": `${x}@example.test` }))));
  check("Two simultaneous requests with one token → only one accepted", both.filter((x) => x.status === 200).length === 1, both.map((x) => x.status).join(", "));

  await reset();
  {
    const { context, page } = await open("/contact/", { clock: true });
    await solved(page, 2);
    const before = await tokens(page);
    await fillContact(page, "slow@example.test");
    await page.clock.fastForward("06:00");
    await contact(page).locator("button[type=submit]").click();
    await page.waitForURL("**/thanks/", { timeout: 30_000 });
    check("Page left open 6 minutes: stale token replaced, submission succeeds", (await rows("contact_submissions")).length === 1 && (await tokens(page)) > before);
    await context.close();
  }
  await reset();
  {
    const { context, page } = await open("/services/");
    await solved(page);
    state.verdict = "fail";
    await signUp(page, "retry@example.test");
    const message = await alertText(newsletter(page));
    check("Server rejects the token: the newsletter shows the security message", /security check/.test(message), message);
    check("…and no analytics event", (await events(page, "kosick_newsletter_signup")).length === 0);
    state.verdict = "pass";
    await solved(page, 2);
    await newsletter(page).locator("button[type=submit]").click();
    await newsletterDone(page);
    check("…and pressing Join again succeeds with a fresh token", (await rows("newsletter_signups")).length === 1);
    await sleep(800); // the confirmation is sent after the response; let it land before the next reset
    await context.close();
  }
  await reset();
  {
    const { context, page, seen } = await open("/contact/", { siteKey: BLOCK_KEY });
    await sendContact(page, "blocked@example.test");
    const message = await alertText(contact(page));
    check("Widget that never passes (test key 2x): message shown, nothing posted", /security check/.test(message) && seen.posts.length === 0 && (await nothingHappened()), `posts ${seen.posts.length}, rows ${(await rows("contact_submissions")).length}+${(await rows("newsletter_signups")).length}, emails ${state.emails.map((e) => e.to.join()).join("|")}`);
    check("…typed values are kept", (await contact(page).locator(`[name="${FIELD.email}"]`).inputValue()) === "blocked@example.test");
    await context.close();
  }
  {
    const { context, page, seen } = await open("/services/", { blockTurnstile: true });
    await signUp(page, "adblock@example.test");
    const message = await alertText(newsletter(page));
    check("Turnstile script blocked: message shown, nothing posted", /security check/.test(message) && seen.posts.length === 0, message);
    await context.close();
  }

  // ------------------------------------------------ 3. honeypot, fill time, duplicates, limits
  console.log("\n# Honeypot, fill time, duplicates, rate limits");
  await fresh();
  r = await api(direct({ "cf-turnstile-response": testToken(), _kosick_hp: "http://spam.example" }));
  check("Honeypot filled, valid token → 400", r.status === 400 && (await nothingHappened()));
  r = await api(direct({ "cf-turnstile-response": testToken(), _kosick_elapsed: "300" }));
  check("Filled in 0.3 s, valid token → 400", r.status === 400 && (await nothingHappened()));
  {
    const { context, page } = await open("/services/");
    await solved(page);
    await page.locator("#footer-newsletter-hp").evaluate((el) => (el.value = "bot"));
    await signUp(page, "hp@example.test");
    await alertText(newsletter(page));
    check("Honeypot filled in the browser → error, nothing stored", await nothingHappened());
    await context.close();
  }
  await reset();
  const submission = randomUUID();
  const one = await api(direct({ "cf-turnstile-response": testToken(), _kosick_submission: submission, "field3d8246-7e": "dup@example.test" }));
  const again = await api(direct({ "cf-turnstile-response": testToken(), _kosick_submission: submission, "field3d8246-7e": "dup@example.test" }));
  await sleep(800);
  check("Same submission sent twice → one row, one set of emails", one.status === 200 && again.status === 200 && (await rows("newsletter_signups")).length === 1 && state.emails.length === 2);
  await api(direct({ "cf-turnstile-response": testToken(), "field3d8246-7e": "d.u.p.person@gmail.com" }));
  await sleep(800);
  const sent = state.emails.length;
  r = await api(direct({ "cf-turnstile-response": testToken(), "field3d8246-7e": "dupperson@gmail.com" }));
  await sleep(800);
  check("Gmail variant within 24 h → stored, not announced again", r.status === 200 && state.emails.length === sent && (await rows("newsletter_signups")).at(-1).notification_status === "skipped");

  await fresh();
  {
    const { context, page } = await open("/services/");
    for (let i = 1; i <= 5; i += 1) {
      await solved(page, i);
      await signUp(page, `burst${i}@example.test`);
      await newsletterDone(page);
    }
    await solved(page, 6);
    await signUp(page, "burst6@example.test");
    const message = await alertText(newsletter(page));
    check("6th signup from one visitor in 10 minutes → 'Too many requests'", /Too many requests/.test(message) && (await rows("newsletter_signups")).length === 5, message);
    await context.close();
  }
  await reset();
  const flooder = "203.0.113.250";
  for (let i = 0; i < 5; i += 1) await api(direct(), flooder);
  await stopApp();
  await startApp();
  const later = [];
  for (let i = 0; i < 6; i += 1) later.push((await api(direct(), flooder)).status);
  check("Attempt limit holds across a new server instance", later.slice(0, 5).every((s) => s === 400) && later[5] === 429, later.join(","));

  // ------------------------------------------------ 4. test mode: every email to the test inbox
  console.log("\n# FORMS_EMAIL=test");
  await fresh({ FORMS_EMAIL: "test", FORMS_TEST_TO: "qa-inbox@example.test" });
  {
    const { context, page } = await open("/contact/");
    await solved(page, 2);
    await signUp(page, "tm-news@example.test");
    await newsletterDone(page);
    await sendContact(page, "tm-lead@example.test");
    await page.waitForURL("**/thanks/", { timeout: 25_000 });
    await sleep(800);
    check("Every email goes only to FORMS_TEST_TO", state.emails.length === 4 && state.emails.every((e) => e.to.join() === "qa-inbox@example.test" && !e.bcc), String(state.emails.length));
    await context.close();
  }

  // ------------------------------------------------ 5. production refuses test keys
  console.log("\n# VERCEL_ENV=production with test keys");
  await fresh({ VERCEL_ENV: "production" });
  {
    const { context, page } = await open("/services/");
    await solved(page);
    await signUp(page, "prod@example.test");
    await alertText(newsletter(page));
    r = await api({ ...direct({ "cf-turnstile-response": testToken("contact") }), formKey: "contact", "field652327-6b": "x", "field4d218f-d3": "x@example.test", "field7ef1b0-96": "604" });
    check("Production rejects Cloudflare's test keys on both forms (503)", r.status === 503 && (await nothingHappened()), String(r.status));
    await context.close();
  }

  // ------------------------------------------------ 6. layouts
  console.log("\n# Layouts");
  await fresh();
  const inside = (page, selector) =>
    page.locator(selector).first().evaluate((el) => {
      const box = el.getBoundingClientRect();
      return box.left >= -1 && box.right <= document.documentElement.clientWidth + 1;
    });
  const overflow = (page) => page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth);
  for (const width of [320, 390, 768, 1024, 1440]) {
    for (const [mode, siteKey] of [["quiet", SITE_KEY], ["challenge shown", INTERACTIVE_KEY]]) {
      const { context, page, seen } = await open("/contact/", { width, siteKey });
      await newsletter(page).scrollIntoViewIfNeeded();
      await sleep(mode === "quiet" ? 1500 : 3500);
      const widgets = await page.evaluate(() =>
        [...document.querySelectorAll("form")].map((form) => {
          const slot = [...form.children].find((c) => c.tagName === "DIV" && (c.querySelector("[name=cf-turnstile-response]") || !c.className));
          if (!slot) return null;
          const box = slot.getBoundingClientRect();
          return { height: Math.round(box.height), right: Math.round(box.right), limit: document.documentElement.clientWidth };
        }),
      );
      const found = widgets.filter(Boolean);
      const fits = (await inside(page, "form[data-kc-lead]")) && (await inside(page, "form:has(#footer-newsletter-email)")) && found.every((w) => w.right <= w.limit);
      check(`${width}px ${mode}: no horizontal overflow, forms and widgets on screen`, (await overflow(page)) <= 0 && fits && seen.errors.length === 0, `overflow ${await overflow(page)}, widget heights ${found.map((w) => w.height).join("/")}`);
      if (mode === "quiet") {
        await contact(page).screenshot({ path: path.join(OUT, `contact-${width}.png`) });
      } else {
        await contact(page).screenshot({ path: path.join(OUT, `contact-challenge-${width}.png`) });
        await newsletter(page).screenshot({ path: path.join(OUT, `newsletter-challenge-${width}.png`) });
      }
      await context.close();
    }
  }

  await stopApp();
  check("Server logs hold no email address or token", !/@example\.test|@gmail\.com|DUMMY\.TOKEN/.test(serverLog));
} catch (error) {
  check(`Suite stopped: ${error.message.split("\n")[0]}`, false);
} finally {
  await browser.close();
  await stopApp();
  mock.close();
}

const passed = results.filter(Boolean).length;
console.log(`\n${passed}/${results.length} passed. Screenshots: ${OUT}`);
process.exit(passed === results.length ? 0 : 1);
