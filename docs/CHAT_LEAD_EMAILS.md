# AI chat lead emails: Supabase + Resend

Runbook for moving Kosick's AI chat lead notifications from the staging WordPress plugin to the website's own Supabase and Resend pipeline: what changes, how to deploy it, how to test it with your own inbox first, and how to roll it back.

## Status: live in production since 8 Dec 2026

| Item | State |
| --- | --- |
| Code | PR #13, merged as `a5a834d`, production deployment `kc-migrate-kxg0mb6ck` (8 Dec 2026, 23:14 UTC) |
| Production settings | `CHAT_LEADS_EMAIL=live`, `CHAT_LEADS_NOTIFY_TO=info@kosick.com`, `CHAT_LEADS_NOTIFY_BCC=none`, `CHAT_LEADS_ALERT_TO=marco@kosick.com`, `RESEND_WEBHOOK_SECRET` (Resend webhook to `https://www.kosick.com/api/resend/webhook/`, 4 delivery events), `CHAT_LEADS_WP_HANDOFF_SECRET` |
| WordPress | Kosick Chat Lead Handoff 1.0.1, active on staging.kosick.com, with its secret set |
| Supabase | `chat_leads` migration applied. `pg_net` enabled. `retry-form-email` scheduled every 10 minutes, reading `CRON_SECRET` from Vault (`kosick_cron_secret`) |
| Controlled test (Preview, tester's inbox only) | Passed: conversation lead, form update, form-only lead, repeat and simultaneous submissions (one email each), no-lead chat, webhook delivery, and recovery after the website failed midway (exactly one recovered email) |
| Production test | One labelled test lead was emailed to info@kosick.com only and confirmed received by Bretton; Supabase shows it `delivered` |

### First 48 hours

Run this in Supabase. Nothing older than 15 minutes should appear:

```sql
select lead_key, name, notification_status, notification_attempts, delivery_status, last_error, created_at
from public.chat_leads
where environment = 'production'
  and (notification_status <> 'sent' or (delivery_status is distinct from 'delivered' and notified_at < now() - interval '2 hours'))
order by created_at desc;
```

Alerts (an email that keeps failing, bounces, or is not delivered within 2 hours) go to `CHAT_LEADS_ALERT_TO`. In Vercel → Logs, `[chat-leads]` lines are errors worth reading. Rollback is described below; level A (deactivate the WordPress plugin) takes effect immediately.

## Why

After the Next.js cutover the chat still saves leads in the AI Chat Assistant plugin on `staging.kosick.com`. That plugin emails `info@kosick.com` itself, through staging's `wp_mail`. Bretton has received no chat lead emails since the migration. Contact form emails sent through Resend to the same address do arrive (confirmed in the Resend dashboard). So the website now sends chat lead emails through Resend as well. WordPress keeps storing every lead.

## What changes, and what does not

| Area | After this change |
| --- | --- |
| Contact and newsletter forms | Unchanged. They keep their own switch (`FORMS_EMAIL`) and code path. Regression suite: `forms-mock.mjs`, 58/58. |
| Other client chatbots | Unchanged. The website code runs only on kosick.com. The WordPress handoff plugin is installed only on `staging.kosick.com`, and it acts only on requests that carry Kosick's secret. |
| The chat widget on staging.kosick.com itself | Unchanged. It sends no secret, so WordPress keeps emailing those leads. |
| Kosick chat leads from www.kosick.com | In live mode, the website emails each lead through Resend, and WordPress stands its own email down for that lead. |

## How it works

1. **Recording the lead.** The chat routes (`/api/chat/`, `/api/chat/lead/`) relay to the plugin as before. When the plugin confirms a lead, the website records it in Supabase (`chat_leads`) and emails it:
   - **Conversation leads:** the website reads the name, email and phone from the visitor's messages. The email also contains the whole conversation.
   - **Form after a conversation:** if the visitor submits the chatbot form after a conversation, one "Updated chat lead" email lists what changed.
   - **Form-only leads:** emailed with the details from the form.
2. **One email per lead.** In live mode each relay request carries the `X-Kosick-Lead-Handoff` header with a shared secret. The Kosick Chat Lead Handoff plugin (`wordpress/kosick-chat-lead-handoff/`) checks the secret and suppresses the AI Chat Assistant's "New chat lead" email for that request only. It then answers:

   | Answer | Meaning | What the website does |
   | --- | --- | --- |
   | `accepted` | The lead was handed over | Emails it |
   | `wordpress` | WordPress emailed this lead before the switch | Sends nothing |
   | No header | Plugin missing, deactivated or on another secret | Sends nothing, and logs an error |

   The team never receives the same lead from both systems.
3. **No duplicates inside the website.**
   - One row per plugin lead id.
   - An email is owed only when the visitor's details change.
   - A sender claims a row with a 5-minute lease before sending.
   - Each Resend request carries an idempotency key per lead and version.

   This was checked under real concurrency against PostgreSQL 17: 25 simultaneous confirmations of the same lead, 10 simultaneous senders across 200 leads, and details changing mid-send. See [Tests](#tests).
4. **No lost leads.**
   - **Retries:** a failed send is retried by the existing `/api/forms/retry/` cron job, after 2 min, 10 min, 30 min, 2 h, then 6 h. After 6 attempts an alert goes to `FORMS_ALERT_TO`.
   - **Supabase unreachable:** the website retries the write twice. If it still fails, it emails the lead directly and stores the Resend id on the WordPress lead.
   - **Recovery:** every 10 minutes the retry job reads the plugin's list of handed-over leads from the last 7 days. It records any lead the website missed: a request that died, or a database outage. If the lead has no Resend id on it, the job emails it. If it does, the job records it as already emailed and sends nothing.
5. **Delivery is confirmed, not assumed.** Resend reports outcomes to `/api/resend/webhook/`. A bounce or a spam complaint alerts `FORMS_ALERT_TO` at once. So does an email with no "delivered" event two hours after sending, which also catches a broken webhook.
6. **Production and Preview never act on each other's leads.** Both use the same Supabase database. Every `chat_leads` row records the environment that created it (`VERCEL_ENV`), and each environment sends, retries, alerts and recovers only its own rows. WordPress also stores the environment on each handed-over lead, so production's recovery never picks up, or emails, a Preview test lead. A Preview call to `/api/forms/retry/` skips contact and newsletter retries, which run in production only.
7. **Live mode refuses to start half-configured.** It needs Resend, Supabase, `CRON_SECRET`, `RESEND_WEBHOOK_SECRET`, a handoff secret of at least 32 characters and `VERCEL_ENV` set to production or preview. If any is missing, live mode acts as off: WordPress keeps emailing, and the logs say what is missing.

## Environment variables (Vercel → Settings → Environment Variables)

Already set for the contact forms, and reused here: `RESEND_API_KEY`, `FORMS_FROM`, `FORMS_NOTIFY_TO`, `FORMS_NOTIFY_BCC`, `FORMS_ALERT_TO`, `FORMS_TEST_TO`, `SUPABASE_URL`, `SUPABASE_SECRET_KEY`, `CRON_SECRET`, `IP_HASH_SECRET`.

| Variable | Value | Notes |
| --- | --- | --- |
| `CHAT_LEADS_EMAIL` | `off` (default), `test` or `live` | Each value is described below the table. |
| `CHAT_LEADS_WP_HANDOFF_SECRET` | 64 random hex characters | Also entered in WordPress → Settings → Chat Lead Handoff. Mark it Sensitive. Required for `live`. |
| `RESEND_WEBHOOK_SECRET` | `whsec_…` from Resend → Webhooks | Required for `live`. Mark it Sensitive. |
| `CHAT_LEADS_NOTIFY_TO` | Comma-separated addresses | Optional. Defaults to `FORMS_NOTIFY_TO`. |
| `CHAT_LEADS_NOTIFY_BCC` | Addresses, or `none` | Optional. Defaults to `FORMS_NOTIFY_BCC`. `none` sends no BCC. |
| `CHAT_LEADS_ALERT_TO` | An address | Optional. Defaults to `FORMS_ALERT_TO`. |

What each `CHAT_LEADS_EMAIL` value does:

- **`off`:** nothing changes.
- **`test`:** only `FORMS_TEST_TO` receives the emails, and WordPress keeps emailing as before.
- **`live`:** the website sends the lead emails and WordPress stands its own down.

To generate a secret, run `node -e "console.log(require('crypto').randomBytes(32).toString('hex'))"`.

Environment changes take effect on the next deployment.

## Deployment steps

Do each step only after the one before it has been checked. Steps 1 to 4 change nothing visitors or the team see.

### Step 1. Run the database migration

1. In Supabase → **SQL Editor**, paste the whole of `supabase/migrations/20261208120000_chat_leads.sql` and run it. It creates the `chat_leads` table, its functions and a nightly purge job. It changes no existing table.
2. Verify it:

   ```sql
   select count(*) from public.chat_leads;                                   -- 0
   select proname from pg_proc where proname like 'chat_lead%' order by 1;   -- 8 functions
   select jobname, schedule, active from cron.job order by jobname;          -- includes purge-chat-leads
   select has_table_privilege('anon', 'public.chat_leads', 'select');        -- false
   ```

3. **The `retry-form-email` job.** It was never scheduled in production (found 8 Dec 2026: `cron.job` had only `purge-form-data`), so contact form retries have not been running. Chat lead retries, alerts and recovery in production depend on it. Scheduling it also starts contact form retries: before scheduling it, review the contact and newsletter rows from the last 7 days whose notification is `pending` or `failed`, because the first run would send those to `info@`. Then follow `supabase/schedule-form-email-retry.sql` section by section. It enables `pg_net`, reads production's `CRON_SECRET` from Supabase Vault (secret `kosick_cron_secret`, added through the Dashboard, never in the SQL Editor) and schedules the job. Its section 5 matches each run to its HTTP response: the first runs should show `SELECT 1` and HTTP 200 with the all-zero JSON. `cron.job_run_details` alone only shows that the request was queued. The Vercel `CRON_SECRET` is Sensitive and cannot be read back; to change it, store the new value in Vault and in Vercel, then redeploy the current production deployment. This must be done, with approval, before going live. The controlled test does not need it: it calls the Preview's retry endpoint by hand.

### Step 2. Install the WordPress handoff plugin on staging.kosick.com

1. Zip the plugin folder from the repository:

   ```powershell
   Compress-Archive -Path wordpress\kosick-chat-lead-handoff -DestinationPath $env:USERPROFILE\Desktop\kosick-chat-lead-handoff.zip
   ```

2. In WordPress, go to **Plugins → Add New Plugin → Upload Plugin**, choose the zip, then **Install Now** and **Activate**.
3. Go to **Settings → Chat Lead Handoff** and paste the secret from `CHAT_LEADS_WP_HANDOFF_SECRET`. The page should show "Set (64 characters)", "Leads handed to the website: 0" and "Last handed over: Never".

Nothing changes yet: no request sends the secret until a deployment runs in live mode.

### Step 3. Open the pull request

The Vercel Preview build for the branch runs with `CHAT_LEADS_EMAIL` unset, so it behaves exactly like production does today.

### Step 4. Controlled end-to-end test, to your inbox only

Use the Preview deployment of this branch with **live** mode, so the real handoff, Supabase, Resend and webhook all run. Every email goes to you alone.

1. **Webhook for the Preview.** In Resend → **Webhooks → Add endpoint**:
   - **Endpoint:** `https://<preview-host>/api/resend/webhook/`. If Vercel Deployment Protection is on, append `?x-vercel-protection-bypass=<token>`, using the token from Vercel → Settings → Deployment Protection → Protection Bypass for Automation.
   - **Events:** `email.delivered`, `email.delivery_delayed`, `email.bounced`, `email.complained`.

   Copy its signing secret.
2. **Preview variables.** In Vercel, add these scoped to **Preview** and to the branch `fix/chat-lead-resend-notifications` only:

   | Variable | Value |
   | --- | --- |
   | `CHAT_LEADS_EMAIL` | `live` |
   | `CHAT_LEADS_NOTIFY_TO` | your own address |
   | `CHAT_LEADS_NOTIFY_BCC` | `none` |
   | `CHAT_LEADS_ALERT_TO` | your own address |
   | `CHAT_LEADS_WP_HANDOFF_SECRET` | the secret from step 2 |
   | `RESEND_WEBHOOK_SECRET` | the preview endpoint's `whsec_…` |

   Confirm that the Preview environment has `RESEND_API_KEY`, `SUPABASE_URL`, `SUPABASE_SECRET_KEY`, `CRON_SECRET` and `FORMS_FROM`, and that its `SUPABASE_URL` points at the project migrated in step 1. Then redeploy the Preview.
3. **Tests.** On the Preview URL, use names containing "QA Handoff Test" so the records are easy to recognise later.

   | # | Do this | Expect |
   | --- | --- | --- |
   | T1 | In the chat, write: "My name is QA Handoff Test, 604-555-0100, &lt;your address&gt;" | Within a minute, one email to you: "[Kosick Communications] New chat lead: QA Handoff Test". It has your details, the whole conversation and a "View in WordPress" link. Reply-To is your address. Nothing goes to info@. |
   | T2 | In the same chat, open the form, change the phone number and add a business name | One "Updated chat lead" email listing Phone and Business as changed. |
   | T3 | In a private window, submit only the chatbot form | One "New chat lead" email, sent from the AI chat's contact form. |
   | T4 | Ask the chat a question without giving details | No email. |
   | T5 | In WordPress → Settings → Chat Lead Handoff | "Leads handed to the website" shows 2 and "Last handed over" is now. |
   | T6 | Run the Supabase query below the table | 2 rows, `sent`, `notified_version = details_version`. `delivery_status` becomes `delivered` within a few minutes, which shows the webhook works. |
   | T7 | Run the retry job command below the table | JSON with `"chatLeads": {"recovered": 0, "reconcile": "ok", …}`. |
   | T8 | Meanwhile on www.kosick.com (production, still off) | Nothing changes. Production leads are still emailed by WordPress, because production sends no secret. |

   Query for T6:

   ```sql
   select lead_key, recorded_by, first_mode, name, notification_status, notified_version,
          details_version, notification_id, delivery_status, last_error
   from public.chat_leads order by created_at desc limit 5;
   ```

   Command for T7:

   ```bash
   curl -H "Authorization: Bearer <CRON_SECRET>" "https://<preview-host>/api/forms/retry/?x-vercel-protection-bypass=<token>"
   ```

4. **Afterwards.**
   - Delete the Preview webhook endpoint in Resend.
   - Leave the Preview variables in place, or delete them. They affect only this branch's Preview.
   - The QA leads stay in WordPress and Supabase until you decide to remove them.

### Step 5. Go live on production

Do this only after step 4 passes and the merge is approved.

1. **Production webhook.** In Resend → **Webhooks → Add endpoint**, set the endpoint to `https://www.kosick.com/api/resend/webhook/` with the same four events, and copy its secret.
2. **Production variables.** In Vercel, set these for **Production**:

   | Variable | Value |
   | --- | --- |
   | `CHAT_LEADS_EMAIL` | `live` |
   | `CHAT_LEADS_WP_HANDOFF_SECRET` | the same secret as WordPress |
   | `RESEND_WEBHOOK_SECRET` | the production endpoint's secret |
   | `CHAT_LEADS_NOTIFY_TO` | optional: for example `info@kosick.com` plus Bretton's address, if he wants it directly |

   Leave `CHAT_LEADS_NOTIFY_BCC` and `CHAT_LEADS_ALERT_TO` unset to inherit the contact form's settings.
3. **Deploy.** Merge the pull request. Production deploys with the variables above.
4. **Check the logs.** In Vercel → Logs, search `[chat-leads]`. There must be no "is not active, missing: …" line.
5. **Send one real lead.** From www.kosick.com, write "Test lead from Marco, please ignore" with your own details. Bretton confirms it arrived in `info@`. In Supabase the row shows `sent` and then `delivered`.
6. **Watch the first 48 hours.**
   - Vercel logs filtered on `[chat-leads]`.
   - This query, which should return nothing older than 15 minutes:

     ```sql
     select lead_key, name, notification_status, notification_attempts, last_error, created_at
     from public.chat_leads
     where notification_status <> 'sent' or (delivery_status is distinct from 'delivered' and notified_at < now() - interval '2 hours')
     order by created_at desc;
     ```

## Rollback

Every level returns to the WordPress email, which is the path that has not been delivering. Pick the smallest step that fixes the problem.

| Level | Action | Effect | Time |
| --- | --- | --- | --- |
| A | WordPress → Plugins → **Deactivate** "Kosick Chat Lead Handoff" | WordPress emails every new lead again. The website stops at once, because it no longer sees "accepted". No deployment. Leads already handed over keep their website email. | About 1 minute |
| B | Vercel → set `CHAT_LEADS_EMAIL=off` (or delete it), then redeploy | The website stops sending the secret and stops emailing, and WordPress emails every lead. The plugin can stay active: it is inert without the secret. | A few minutes |
| C | Vercel → Deployments → previous production deployment → **Instant Rollback**, or revert the merge commit | The code from before this change: no secret, no chat lead emails from the website. | A few minutes |
| D | Database (only if abandoning the feature) | Optional; the SQL is below the table. Export the table first if its records are wanted. The table is harmless to keep. | |

SQL for level D:

```sql
select cron.unschedule('purge-chat-leads');
drop function if exists public.chat_lead_record(text, integer, text, text, text, text, text, text, text, text, jsonb, text, text),
  public.chat_lead_claim(uuid, integer, integer, text), public.chat_lead_finish(uuid, integer, boolean, text, text),
  public.chat_lead_take_alerts(integer, text), public.chat_lead_alert_failed(uuid, text),
  public.chat_lead_take_delivery_alerts(interval, text), public.chat_lead_delivery(text, text),
  public.chat_lead_reconcile(text, integer, text, timestamptz, text, text, text, text, text, text, text, jsonb, text, text),
  public.purge_chat_leads();
drop table if exists public.chat_leads;
```

None of these levels deletes or changes a lead in WordPress.

## Finding leads missed since the cutover

The website can only email leads from the moment it goes live. To find genuine leads WordPress saved but never delivered:

1. In WordPress, go to **Tools → Export → Chat Leads → Download Export File**.
2. Run:

   ```bash
   node scripts/chat-leads-from-export.mjs <export.xml> --since=<cutover date>
   ```

   It is read-only and nothing leaves the machine. It lists each lead with its name, whether it looks like a QA record, and the plugin's `_aca_notified` value. `sent` only means WordPress handed the email to its mailer, not that it arrived.
3. Follow up the genuine ones by hand. The export contains visitors' details: delete the file when you are done.

## Tests

| Suite | Covers | Result |
| --- | --- | --- |
| `npm run test:chat-leads` | The real migration in PGlite with mocked Resend and WordPress. Covers:<ul><li>readiness, and the three handoff answers</li><li>conversation, form and updated leads</li><li>retries and alerts, lease takeover, delivery events and alerts</li><li>Supabase outage fallback and recovery</li><li>name extraction, recipients and escaping</li></ul> | 49/49 |
| `node scripts/launch-qa/chat-leads-mock.mjs` | The built app end to end, with mocked plugins, PostgREST and Resend. Runs in off, live-not-ready, live and test mode. Covers plugin missing, a lead WordPress already emailed, recovery, Supabase being down, and a Preview on the shared database leaving production's leads and contact forms alone. | 47/47 |
| `npm run test:chat-leads-concurrency` | Real concurrency on a local PostgreSQL 17 server (embedded-postgres, 40 connections; its dependencies are pinned in `scripts/launch-qa/concurrency/`, outside the site's install). The script can also run against an isolated Supabase project through PostgREST (see its header). | 16/16 on PostgreSQL 17.12; the Supabase target has not been run yet |
| `php scripts/launch-qa/kc-lead-handoff.test.php` | The WordPress handoff plugin against stand-ins for the WordPress hooks. Covers:<ul><li>no secret or a wrong secret</li><li>other routes</li><li>the "accepted" and "wordpress" answers</li><li>other mail not suppressed, flag not leaking into the next request</li><li>recovery routes and settings</li><li>Preview and production leads kept apart</li><li>lead times reported in UTC whatever the site timezone</li></ul> | 44/44 (PHP 8.3) |
| `node scripts/launch-qa/forms-mock.mjs`, `npm run test:tracking` | Contact forms and tracking, unchanged | 58/58, 66/66 |

The handoff plugin has not run inside a real WordPress yet. Step 4 is its first real run, on the staging site, with only your inbox receiving the website's email.

## Not covered here

- **Shared rate limit.** The plugin's per-IP rate limit now sees Vercel's IPs rather than visitors' IPs, so all visitors share one limit. This is a separate fix: a signed relay that passes the visitor's IP.
- **Resend idempotency.** Idempotency keys last 24 hours at Resend. A retry later than that relies on the database lease and versioning alone, and those are what prevent duplicates in the first place.
