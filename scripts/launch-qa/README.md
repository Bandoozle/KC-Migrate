# Launch QA scripts

Checks used for `docs/LAUNCH_READINESS.md`. They run against a local production build, and they never submit a real form, send analytics hits or attempt a payment.

## Setup

Playwright and Lighthouse aren't project dependencies, so install them without saving them to `package.json`. The scripts drive the installed Google Chrome; no browser download is needed.

```bash
npm install --no-save playwright@1.64.1 lighthouse@12
npx next build
npx next start -p 3107
```

Results go to `$QA_OUT`, which defaults to `<os temp>/kosick-launch-qa`.

## Scripts

Run them in this order. `visual.mjs` reads the crawl output.

| Script | What it checks |
| --- | --- |
| `node scripts/launch-qa/crawl.mjs` | Crawls every sitemap URL and internal link, with the production host header. Records the status, title, description, canonical, robots, Open Graph tags, JSON-LD count and stray staging, preview or localhost URLs. |
| `node scripts/launch-qa/visual.mjs` | Loads every 200 page at 390, 768 and 1440px. Reports horizontal overflow, broken images, console errors, failed requests, h1 count, small tap targets and tiny text. Screenshots only the pages with issues. |
| `node scripts/launch-qa/interact.mjs` | Tests navigation, the mobile drawer, contact and newsletter validation, failure and success, analytics events, robots, the payment iframe, the retired-microsite redirects, reduced motion and API validation and rate limits. `www.kosick.com` is mapped to localhost so the host-gated analytics code runs. Google requests are aborted and form success and failure are mocked. Validation requests reach the local API, which rejects them before WordPress. |
| `npm run test:chat-leads` | AI chat lead emails (`src/lib/chat-leads/`, runbook `docs/CHAT_LEAD_EMAILS.md`) against the real `chat_leads` migration running in PGlite, with mocks of Resend and of the WordPress handoff plugin's recovery routes. Covers the off switch, live mode's requirements, the WordPress handoff answers, test mode, conversation and form leads, one "updated" email when the form follows a conversation, retries with backoff, the give-up alert, a sender dying mid-send, delivery events and delivery alerts, Supabase being down (direct email, then recovery without a second email), name extraction and recipients. PGlite is a devDependency. No network. |
| `node scripts/launch-qa/chat-leads-mock.mjs` | The chat routes end to end (`/api/chat/`, `/api/chat/lead/`, `/api/forms/retry/`, `/api/resend/webhook/`) against local mocks of the WordPress plugins (AI Chat Assistant and the Kosick Chat Lead Handoff), Supabase (PostgREST over PGlite) and Resend, with `CHAT_LEADS_EMAIL` unset, `live` without every requirement, `live` and `test`. Covers the handoff plugin missing, a lead WordPress already emailed, recovery and a Supabase outage. Starts its own server on port 3111, so it needs only `next build` first. Nothing leaves the machine. |
| `npm run test:chat-leads-concurrency` | The `chat_leads` functions under real concurrency: a local PostgreSQL 17 server (`embedded-postgres`, pinned in `scripts/launch-qa/concurrency/package.json`, outside the site's install) with 40 connections, or an isolated Supabase project through PostgREST (see the script's header). Simultaneous confirmations of one lead, simultaneous senders, details changing mid-send, recovery racing the live request, simultaneous alert takers. |
| `php scripts/launch-qa/kc-lead-handoff.test.php` | The Kosick Chat Lead Handoff WordPress plugin (`wordpress/kosick-chat-lead-handoff/`) against a stand-in for the WordPress hooks it uses. Needs PHP 7.4+. |
| `node scripts/launch-qa/forms-mock.mjs` | The contact and newsletter API against local mocks of Supabase, Resend, Turnstile and the WordPress Kadence relay, in several configurations, among them default (relay only), dual-write, direct email with Turnstile, and `FORMS_EMAIL=test`. It covers validation, honeypot, fill time, direct API bypass attempts, Turnstile (including Production failing closed), the rate limits (the real migration, in PGlite), duplicate submissions, the newsletter 24-hour repeat rule, email and relay failures, and the retry endpoint. It starts its own server on port 3108, so it needs only `next build` first. Nothing leaves the machine. |
| `npm run test:form-protection` | Email address rules and the browser's Turnstile token handling. No network. |
| `node scripts/launch-qa/forms-e2e.mjs` | Contact and newsletter forms in headless Chrome, desktop and mobile, with the real Turnstile widget and Cloudflare's verification using its official test keys; email and database are mocked. Needs a build with the test site key (see the file's header). Never deploy that build. |
| `node scripts/launch-qa/chat.mjs` | Checks that the closed chat panel is out of the tab order and that the open panel is usable. It sends no message. |
| `node scripts/launch-qa/chat-leads.integration.mjs` | Not part of the normal run: it creates real leads on staging, so it refuses to start without `CHAT_LEADS_CONFIRM=staging` and `WORDPRESS_URL=https://staging.kosick.com`. Against the upgraded AI Chat Assistant plugin (2.0.16+) it checks a conversational lead, a structured form lead, lost-response recovery, repeated confirmations, a reload, two tabs confirming at once, the GA4 property on all four chat events and that no personal data reaches the dataLayer or any Google request (Google hosts are aborted). Setup and the lead cleanup note are in the script's header. |
| `node scripts/launch-qa/lh.mjs` | Runs Lighthouse on four pages, mobile and desktop. SEO scores are low on localhost by design, because non-production hosts serve a disallow-all robots.txt. |
