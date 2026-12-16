# Contact and newsletter spam protection

## Why

In December 2026 an automated script posted to `/api/contact-form/` in bursts every few hours. Turnstile was coded but had no keys, so the honeypot, the fill time (reported by the sender) and a per-instance rate limit were all that stood in the way. Each accepted request emailed info@ and a confirmation to whatever address was typed.

## What a submission passes through

1. 5 requests per 10 minutes per IP in one instance, and 10 across all instances (accepted or not).
2. Field validation, including the address rules in `src/lib/forms/email-address.ts`.
3. Honeypot and 1.5 s minimum fill time.
4. Turnstile: success, hostname, action (`contact` or `newsletter`), and single use.
5. 10 submissions per mailbox per hour; then the existing 5 stored rows per IP per 10 minutes.
6. Newsletter: one announcement per mailbox per 24 hours.
7. Confirmation emails: 2 per mailbox and 30 in total per 24 hours.

A "mailbox" treats Gmail dot, `+tag`, case and `googlemail.com` variants as one. The address is stored and emailed exactly as typed. Limit counters hold only keyed hashes and are purged after two days.

In Production, a missing Turnstile key, a Cloudflare test key or a rejected secret refuses **every** submission with a 503.

Rejections appear in Vercel logs as `[forms] rejected {"reason":…}`, with no address, message, IP or token.

## Environment variables

| Name | Where | Notes |
| --- | --- | --- |
| `NEXT_PUBLIC_TURNSTILE_SITE_KEY` | Production, Preview | Built into the site: redeploy after changing it. |
| `TURNSTILE_SECRET_KEY` | Production, Preview | Sensitive. |

No other new variables. `IP_HASH_SECRET` (already in Production) keys the hashes.

## Deploying

Both Turnstile keys have been in Vercel Production since 16 December 2026, and a redeploy that day turned on the earlier, simpler check.

1. **Supabase → SQL editor:** run `supabase/migrations/20261216120000_form_rate_limits.sql` once. It only adds a table, a function and a purge job; the running site ignores them. Without it the new code still works, with per-instance limits only.
2. **Merge to `main`**, which deploys Production. Without both keys the new code refuses every submission.
3. **Check at once**, because real-key hostname and action values are not covered by any local test:
   - Sign up in the footer and send the contact form with your own address. info@ receives one notification for each.
   - If either shows the security message, read the Vercel logs for `turnstile_hostname`, `turnstile_action` or `turnstile_misconfigured`, and roll back.
4. Optional backstop: **Vercel → Firewall** → rate-limit rule on path `/api/contact-form/`, for example 10 requests per minute per IP.

**Rollback:** in Vercel, promote the deployment that was live before this one. Its Turnstile check still works. The migration can stay.

A Preview needs, for Preview only: both Turnstile variables (a widget that allows the Preview hostname), `FORMS_EMAIL=test`, `FORMS_TEST_TO` and `FORMS_WORDPRESS_RELAY=off`. **Without the last three, a Preview submission goes through WordPress and can email staff.**

## Double opt-in (evaluated, not built)

| | |
| --- | --- |
| Gains | Staff are told only about confirmed addresses; stronger consent evidence under CASL. |
| Costs | Still emails every unverified address once; needs a confirmation page, expiring tokens, another migration and new copy; some genuine visitors never click. |
| Verdict | Not now. There is no mailing list or provider behind the form, and Turnstile plus the caps address the abuse. Revisit when a newsletter provider is chosen: most include double opt-in. |

## Tests

None of these sends email or touches a real database.

- `npm run test:form-protection`: address rules and token handling.
- `node scripts/launch-qa/forms-mock.mjs`: the API against mocks, after `npx next build`.
- `node scripts/launch-qa/forms-e2e.mjs`: both forms in headless Chrome with the real widget and Cloudflare's test keys. It needs its own build (see the file's header). Rebuild afterwards and never deploy that build.
