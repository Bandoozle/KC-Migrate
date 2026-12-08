-- Schedules the retry-form-email job: every 10 minutes, pg_cron calls the production site's
-- /api/forms/retry/ through pg_net. The endpoint re-sends contact and newsletter notifications
-- that failed (up to 5 attempts within 7 days, then an alert to FORMS_ALERT_TO), re-relays
-- submissions WordPress did not accept (while FORMS_WORDPRESS_RELAY is on) and, once the chat
-- lead code is live, sends chat lead emails still owed. It never emails the people who submitted.
--
-- The Bearer token is production's CRON_SECRET, read from Supabase Vault each time the job runs.
-- Neither cron.job.command nor cron.job_run_details ever holds it, and nothing here contains it.
--
-- Run the sections one at a time in the Supabase SQL Editor, checking each result.
-- Rollback is at the end.

-- 1. Prerequisites (once).
--    a. pg_net:
create extension if not exists pg_net with schema extensions;
--    b. The secret, added through the Dashboard (Integrations -> Vault -> Add new secret), never
--       in the SQL Editor, so no saved query or statement log holds it:
--         name: kosick_cron_secret    value: the same value as Vercel's Production CRON_SECRET
--       Vercel's CRON_SECRET is Sensitive and cannot be read back: to change it, generate a new
--       value, store it in Vault and in Vercel, then redeploy the current production deployment.
--    c. Check it without revealing it (expect 1 and true for a 64-character secret):
select count(*) as secrets, bool_and(length(decrypted_secret) = 64) as length_ok
from vault.decrypted_secrets where name = 'kosick_cron_secret';

-- 2. Before scheduling: these rows are sent to info@ by the first run. Review them first.
select 'contact' as form, id, created_at, notification_status, notification_attempts
from public.contact_submissions
where notification_status in ('pending', 'failed') and notification_attempts < 5
  and created_at > now() - interval '7 days'
union all
select 'newsletter', id, created_at, notification_status, notification_attempts
from public.newsletter_signups
where notification_status in ('pending', 'failed') and notification_attempts < 5
  and created_at > now() - interval '7 days';

-- 3. Schedule. With no Vault secret of that name the run selects nothing and sends no request
--    ("SELECT 0" in cron.job_run_details), rather than calling without a token.
select cron.schedule(
  'retry-form-email',
  '*/10 * * * *',
  $job$
  select net.http_get(
    url := 'https://www.kosick.com/api/forms/retry/',
    headers := jsonb_build_object('Authorization', 'Bearer ' || s.decrypted_secret),
    timeout_milliseconds := 30000
  )
  from vault.decrypted_secrets s
  where s.name = 'kosick_cron_secret';
  $job$
);

-- 4. Check the stored command reads the secret from Vault and does not contain it (true, false):
select command like '%kosick_cron_secret%' as reads_from_vault,
       command ~ '[0-9A-Za-z]{64}' as contains_secret_like_text
from cron.job where jobname = 'retry-form-email';

-- 5. Each run with its HTTP result. net._http_response records no URL, so a response is matched
--    to a run by time (written within the 30-second timeout after the run started) and by its
--    body: only this endpoint answers {"ok":true,"notificationsSent":...}. Section 6 lists any
--    other pg_net callers that could also land in the window. pg_net keeps responses 6 hours.
--    Healthy: run_status succeeded, return_message SELECT 1, status_code 200, is_retry_response true.
select d.start_time, d.status as run_status, d.return_message,
       r.id as response_id, r.created as response_at, r.status_code, r.timed_out, r.error_msg,
       coalesce(r.content like '{"ok":true,"notificationsSent":%', false) as is_retry_response,
       left(r.content, 300) as content
from cron.job_run_details d
join cron.job j on j.jobid = d.jobid and j.jobname = 'retry-form-email'
left join lateral (
  select x.* from net._http_response x
  where x.created >= d.start_time and x.created < d.start_time + interval '45 seconds'
  order by (x.content like '{"ok":true,"notificationsSent":%') desc nulls last, x.created
  limit 1
) r on true
order by d.start_time desc
limit 6;

-- 6. Other pg_net callers (cron jobs, triggers such as Database Webhooks, functions), whose
--    responses would share net._http_response. Expect only the retry-form-email cron job.
select 'cron job' as kind, jobname as name from cron.job where command ilike '%net.http%'
union all
select 'trigger', event_object_schema || '.' || event_object_table || ': ' || trigger_name
from information_schema.triggers
where action_statement ilike '%http_request%' or action_statement ilike '%net.http%'
union all
select 'function', p.oid::regprocedure::text
from pg_proc p join pg_namespace n on n.oid = p.pronamespace
where n.nspname not in ('net', 'supabase_functions', 'pg_catalog', 'information_schema', 'extensions')
  and p.prosrc ilike '%net.http%';

-- Rollback. Pause (instant, keeps the job):
--   update cron.job set active = false where jobname = 'retry-form-email';
-- Remove:
--   select cron.unschedule('retry-form-email');
-- Contact forms keep sending their notifications at submission; only the retry safety net stops.
-- The Vault secret and pg_net do nothing on their own. For a full undo, once no job uses pg_net:
--   delete from vault.secrets where name = 'kosick_cron_secret';
--   drop extension pg_net;
