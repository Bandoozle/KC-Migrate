-- AI chat lead notifications, sent by the website through Resend instead of by the staging
-- WordPress plugin. One row per lead the plugin confirmed (it keeps saving the lead itself).
-- Only the site's server touches this, with the secret key: RLS is on with no policies, the
-- anon/authenticated roles have no privileges, and the functions are not executable by them.
--
-- A row moves pending → sending → sent, or → failed and back to sending on retry. Any change to
-- the visitor's details (the chatbot form after a conversation) raises details_version and makes
-- the row pending again, so one "updated lead" email follows. The functions below do every
-- read-modify-write in one statement or transaction, so concurrent requests and the retry job
-- cannot send the same version twice.
--
-- Production and Preview deployments share this database. Every row carries the environment that
-- recorded it, and the sending, alerting and recovery functions take an environment and touch only
-- its rows: a Preview's retry never emails a production lead, and production never emails (or
-- alerts about) a lead a Preview test created.

create table public.chat_leads (
  id                    uuid primary key default gen_random_uuid(),
  created_at            timestamptz not null default now(),
  updated_at            timestamptz not null default now(),
  -- The plugin's opaque lead id ("lead_" + 32 hex), or "wp-<post id>" from an older plugin
  lead_key              text not null unique
                        check (lead_key ~ '^(lead_[0-9a-f]{32}|wp-[1-9][0-9]{0,8})$'),
  wp_post_id            integer unique check (wp_post_id > 0),
  first_mode            text not null check (first_mode in ('conversation', 'form')),
  -- The Vercel environment that recorded the lead (VERCEL_ENV); it alone sends and alerts for it
  environment           text not null check (environment in ('production', 'preview', 'development')),
  -- 'website': recorded when the chat confirmed it; 'reconciled': recovered later from the
  -- WordPress handoff list (chat_lead_reconcile) because the website had not recorded it
  recorded_by           text not null default 'website' check (recorded_by in ('website', 'reconciled')),
  name                  text check (char_length(name) <= 200),
  email                 text check (char_length(email) <= 254),
  phone                 text check (char_length(phone) <= 50),
  business_name         text check (char_length(business_name) <= 200),
  message               text check (char_length(message) <= 5000),
  page_url              text check (char_length(page_url) <= 500),
  session_id            text check (char_length(session_id) <= 64),
  transcript            jsonb not null default '[]'::jsonb check (jsonb_typeof(transcript) = 'array'),
  ip_hash               text,
  details_version       integer not null default 1,
  notified_version      integer not null default 0,     -- the details_version last emailed
  changed_fields        text[] not null default '{}',   -- changed since the last email, for "updated" emails
  notification_status   text not null default 'pending'
                        check (notification_status in ('pending', 'sending', 'sent', 'failed')),
  notification_attempts integer not null default 0,      -- attempts for the version now owed
  next_attempt_at       timestamptz not null default now(),
  claimed_until         timestamptz,                     -- lease while a sender holds the row
  notification_id       text,                            -- Resend message id of the last email sent
  notified_at           timestamptz,                     -- when that email was accepted by Resend
  delivery_status       text check (delivery_status in ('delivered', 'delayed', 'bounced', 'complained')),
  delivery_updated_at   timestamptz,
  delivery_alerted_at   timestamptz,                     -- "not delivered" alert sent for that email
  alerted_at            timestamptz,                     -- give-up alert sent
  last_error            text
);

create index chat_leads_due_idx on public.chat_leads (environment, notification_status, next_attempt_at);
create index chat_leads_notification_id_idx on public.chat_leads (notification_id);
create index chat_leads_created_at_idx on public.chat_leads (created_at);

alter table public.chat_leads enable row level security;
revoke all on table public.chat_leads from anon, authenticated;

-- Record a confirmed lead, or merge new details into it. Non-empty values replace different
-- ones (as the plugin's own form update does); empty values never erase anything. The transcript
-- is kept when the new one is longer and never counts as a change. Returns the row and whether
-- an email is now owed.
create or replace function public.chat_lead_record(
  p_lead_key text,
  p_wp_post_id integer,
  p_mode text,
  p_name text,
  p_email text,
  p_phone text,
  p_business_name text,
  p_message text,
  p_page_url text,
  p_session_id text,
  p_transcript jsonb,
  p_ip_hash text,
  p_environment text
)
returns table (id uuid, notify boolean)
language plpgsql
set search_path = public
as $$
declare
  r public.chat_leads;
  changed text[] := '{}';
  v_name text := nullif(btrim(p_name), '');
  v_email text := nullif(btrim(p_email), '');
  v_phone text := nullif(btrim(p_phone), '');
  v_business text := nullif(btrim(p_business_name), '');
  v_message text := nullif(btrim(p_message), '');
  v_page text := nullif(btrim(p_page_url), '');
  v_session text := nullif(btrim(p_session_id), '');
  v_transcript jsonb := case when jsonb_typeof(p_transcript) = 'array' then p_transcript else '[]'::jsonb end;
begin
  for attempt in 1..3 loop
    select * into r
      from public.chat_leads c
      where c.lead_key = p_lead_key or (p_wp_post_id is not null and c.wp_post_id = p_wp_post_id)
      order by c.created_at
      limit 1
      for update;
    exit when found;
    begin
      insert into public.chat_leads (
        lead_key, wp_post_id, first_mode, environment, name, email, phone, business_name, message,
        page_url, session_id, transcript, ip_hash
      ) values (
        p_lead_key, p_wp_post_id, p_mode, p_environment, v_name, v_email, v_phone, v_business, v_message,
        v_page, v_session, v_transcript, p_ip_hash
      )
      returning * into r;
      return query select r.id, true;
      return;
    exception when unique_violation then
      -- Another request recorded this lead first: merge into its row instead
      null;
    end;
  end loop;
  if r.id is null then
    raise exception 'chat lead % could not be recorded', p_lead_key;
  end if;

  if v_name is not null and v_name is distinct from r.name then changed := array_append(changed, 'name'); end if;
  if v_email is not null and lower(v_email) is distinct from lower(r.email) then changed := array_append(changed, 'email'); end if;
  if v_phone is not null and v_phone is distinct from r.phone then changed := array_append(changed, 'phone'); end if;
  if v_business is not null and v_business is distinct from r.business_name then changed := array_append(changed, 'business_name'); end if;
  if v_message is not null and v_message is distinct from r.message then changed := array_append(changed, 'message'); end if;

  update public.chat_leads c set
    name          = coalesce(v_name, c.name),
    email         = coalesce(v_email, c.email),
    phone         = coalesce(v_phone, c.phone),
    business_name = coalesce(v_business, c.business_name),
    message       = coalesce(v_message, c.message),
    page_url      = coalesce(c.page_url, v_page),
    session_id    = coalesce(c.session_id, v_session),
    wp_post_id    = coalesce(c.wp_post_id, p_wp_post_id),
    ip_hash       = coalesce(c.ip_hash, p_ip_hash),
    transcript    = case when jsonb_array_length(v_transcript) > jsonb_array_length(c.transcript)
                         then v_transcript else c.transcript end,
    updated_at    = now(),
    details_version = c.details_version + case when cardinality(changed) > 0 then 1 else 0 end,
    changed_fields  = case when cardinality(changed) > 0
                           then array(select distinct f from unnest(c.changed_fields || changed) f order by f)
                           else c.changed_fields end,
    -- A row being sent stays "sending": chat_lead_finish sees the newer version and re-queues it
    notification_status   = case when cardinality(changed) > 0 and c.notification_status <> 'sending'
                                 then 'pending' else c.notification_status end,
    notification_attempts = case when cardinality(changed) > 0 and c.notification_status <> 'sending'
                                 then 0 else c.notification_attempts end,
    next_attempt_at       = case when cardinality(changed) > 0 and c.notification_status <> 'sending'
                                 then now() else c.next_attempt_at end,
    alerted_at            = case when cardinality(changed) > 0 then null else c.alerted_at end
  where c.id = r.id;

  return query select r.id, cardinality(changed) > 0;
end;
$$;

-- Claim rows whose email is due: pending or failed rows whose next attempt has come, under the
-- attempt limit, plus rows whose sender's lease ran out. Each claim counts as an attempt (a crash
-- mid-send is still an attempt). SKIP LOCKED lets the request and the retry job run at once.
create or replace function public.chat_lead_claim(
  p_id uuid default null,
  p_limit integer default 25,
  p_max_attempts integer default 6,
  p_environment text default null
)
returns setof public.chat_leads
language sql
set search_path = public
as $$
  update public.chat_leads c set
    notification_status   = 'sending',
    claimed_until         = now() + interval '5 minutes',
    notification_attempts = c.notification_attempts + 1,
    updated_at            = now()
  where c.id in (
    select d.id from public.chat_leads d
    where (p_id is null or d.id = p_id)
      and d.environment = p_environment
      and d.notified_version < d.details_version
      and (
        (d.notification_status in ('pending', 'failed')
          and d.next_attempt_at <= now()
          and d.notification_attempts < p_max_attempts)
        or (d.notification_status = 'sending' and d.claimed_until < now())
      )
    order by d.next_attempt_at
    limit greatest(1, least(p_limit, 100))
    for update skip locked
  )
  returning c.*;
$$;

-- Record the outcome of sending version p_version. On success the row is "sent", unless the
-- details changed while it was being sent: then it is pending again for an "updated" email.
-- On failure the next attempt backs off: 2 min, 10 min, 30 min, 2 h, then 6 h.
create or replace function public.chat_lead_finish(
  p_id uuid,
  p_version integer,
  p_ok boolean,
  p_email_id text,
  p_error text
)
returns public.chat_leads
language plpgsql
set search_path = public
as $$
declare
  r public.chat_leads;
begin
  update public.chat_leads c set
    notified_version      = case when p_ok then greatest(c.notified_version, p_version) else c.notified_version end,
    notification_id       = case when p_ok then p_email_id else c.notification_id end,
    notified_at           = case when p_ok then now() else c.notified_at end,
    delivery_status       = case when p_ok then null else c.delivery_status end,
    delivery_updated_at   = case when p_ok then null else c.delivery_updated_at end,
    delivery_alerted_at   = case when p_ok then null else c.delivery_alerted_at end,
    changed_fields        = case when p_ok and c.details_version <= p_version then '{}' else c.changed_fields end,
    notification_status   = case
                              when p_ok and c.details_version > p_version then 'pending'
                              when p_ok then 'sent'
                              else 'failed'
                            end,
    notification_attempts = case when p_ok then 0 else c.notification_attempts end,
    next_attempt_at       = case
                              when p_ok then now()
                              else now() + case least(c.notification_attempts, 5)
                                when 1 then interval '2 minutes'
                                when 2 then interval '10 minutes'
                                when 3 then interval '30 minutes'
                                when 4 then interval '2 hours'
                                else interval '6 hours'
                              end
                            end,
    claimed_until         = null,
    last_error            = case when p_ok then null else left(p_error, 500) end,
    updated_at            = now()
  where c.id = p_id
  returning * into r;
  return r;
end;
$$;

-- Failed rows that reached the attempt limit and have not been alerted yet; marks them alerted.
create or replace function public.chat_lead_take_alerts(p_max_attempts integer default 6, p_environment text default null)
returns setof public.chat_leads
language sql
set search_path = public
as $$
  update public.chat_leads c set alerted_at = now(), updated_at = now()
  where c.id in (
    select d.id from public.chat_leads d
    where d.environment = p_environment
      and d.notification_status = 'failed'
      and d.notification_attempts >= p_max_attempts
      and d.alerted_at is null
    limit 25
    for update skip locked
  )
  returning c.*;
$$;

-- Undo chat_lead_take_alerts ('notification') or chat_lead_take_delivery_alerts ('delivery') for a
-- row whose alert could not be sent, so the next run retries it.
create or replace function public.chat_lead_alert_failed(p_id uuid, p_kind text default 'notification')
returns integer
language sql
set search_path = public
as $$
  with updated as (
    update public.chat_leads set
      alerted_at          = case when p_kind = 'delivery' then alerted_at else null end,
      delivery_alerted_at = case when p_kind = 'delivery' then null else delivery_alerted_at end
    where id = p_id
    returning 1
  )
  select count(*)::integer from updated;
$$;

-- Emails Resend accepted whose delivery is in doubt: bounced or marked as spam, or with no
-- "delivered" event p_after after sending (the webhook is down or the message is stuck). Marks
-- them so each email is reported once. Rows recovered with a fallback email have no events to
-- wait for (the webhook may not have known their id), so only bounces count for them.
create or replace function public.chat_lead_take_delivery_alerts(p_after interval default interval '2 hours', p_environment text default null)
returns setof public.chat_leads
language sql
set search_path = public
as $$
  update public.chat_leads c set delivery_alerted_at = now(), updated_at = now()
  where c.id in (
    select d.id from public.chat_leads d
    where d.environment = p_environment
      and d.notification_id is not null
      and d.delivery_alerted_at is null
      and (
        d.delivery_status in ('bounced', 'complained')
        or (d.notified_at is not null
            and d.notified_at < now() - p_after
            and d.delivery_status is distinct from 'delivered'
            and d.recorded_by = 'website')
      )
    limit 25
    for update skip locked
  )
  returning c.*;
$$;

-- Lead recovery from WordPress. The Kosick Chat Lead Handoff plugin lists the leads whose own
-- email it stood down for the website; the retry job passes each one here (only once it is a few
-- minutes old, so the live request has had its chance). It never changes a lead the website
-- recorded, except to note that the website's fallback already emailed it (p_notified_email_id,
-- from WordPress) so it is not emailed twice. Returns 'inserted' (an email is now owed),
-- 'inserted_notified', 'marked' or 'none'.
create or replace function public.chat_lead_reconcile(
  p_lead_key text,
  p_wp_post_id integer,
  p_mode text,
  p_created_at timestamptz,
  p_name text,
  p_email text,
  p_phone text,
  p_business_name text,
  p_message text,
  p_page_url text,
  p_session_id text,
  p_transcript jsonb,
  p_notified_email_id text,
  p_environment text
)
returns table (id uuid, action text)
language plpgsql
set search_path = public
as $$
declare
  r public.chat_leads;
  v_notified text := nullif(btrim(p_notified_email_id), '');
begin
  select * into r
    from public.chat_leads c
    where c.lead_key = p_lead_key or (p_wp_post_id is not null and c.wp_post_id = p_wp_post_id)
    order by c.created_at
    limit 1
    for update;
  if found then
    if v_notified is not null and r.environment = p_environment and r.notified_version = 0 and r.notification_status <> 'sending' then
      update public.chat_leads c set
        notified_version = c.details_version, notification_status = 'sent', notification_id = v_notified,
        notified_at = now(), changed_fields = '{}', notification_attempts = 0, last_error = null,
        updated_at = now()
      where c.id = r.id;
      return query select r.id, 'marked'::text;
      return;
    end if;
    return query select r.id, 'none'::text;
    return;
  end if;

  begin
    insert into public.chat_leads (
      lead_key, wp_post_id, first_mode, environment, recorded_by, created_at, name, email, phone, business_name,
      message, page_url, session_id, transcript,
      notified_version, notification_status, notification_id, notified_at
    ) values (
      p_lead_key, p_wp_post_id, p_mode, p_environment, 'reconciled', coalesce(p_created_at, now()),
      nullif(btrim(p_name), ''), nullif(btrim(p_email), ''), nullif(btrim(p_phone), ''),
      nullif(btrim(p_business_name), ''), nullif(btrim(p_message), ''), nullif(btrim(p_page_url), ''),
      nullif(btrim(p_session_id), ''),
      case when jsonb_typeof(p_transcript) = 'array' then p_transcript else '[]'::jsonb end,
      case when v_notified is null then 0 else 1 end,
      case when v_notified is null then 'pending' else 'sent' end,
      v_notified,
      case when v_notified is null then null else now() end
    )
    returning * into r;
  exception when unique_violation then
    -- The website recorded it at this very moment: its row stands
    return query select null::uuid, 'none'::text;
    return;
  end;
  return query select r.id, case when v_notified is null then 'inserted' else 'inserted_notified' end;
end;
$$;

-- Resend webhook: the delivery outcome of the email last sent for a lead.
create or replace function public.chat_lead_delivery(p_email_id text, p_status text)
returns integer
language sql
set search_path = public
as $$
  with updated as (
    update public.chat_leads c set delivery_status = p_status, delivery_updated_at = now()
    where c.notification_id = p_email_id
      -- "delayed" never overwrites a final outcome
      and not (p_status = 'delayed' and c.delivery_status in ('delivered', 'bounced', 'complained'))
    returning 1
  )
  select count(*)::integer from updated;
$$;

-- Retention, as for contact submissions: IP hashes after 90 days, leads after 24 months.
create or replace function public.purge_chat_leads()
returns void
language sql
set search_path = public
as $$
  update public.chat_leads set ip_hash = null
    where ip_hash is not null and created_at < now() - interval '90 days';
  delete from public.chat_leads where created_at < now() - interval '24 months';
$$;

revoke all on function public.chat_lead_record(text, integer, text, text, text, text, text, text, text, text, jsonb, text, text) from public, anon, authenticated;
revoke all on function public.chat_lead_claim(uuid, integer, integer, text) from public, anon, authenticated;
revoke all on function public.chat_lead_finish(uuid, integer, boolean, text, text) from public, anon, authenticated;
revoke all on function public.chat_lead_take_alerts(integer, text) from public, anon, authenticated;
revoke all on function public.chat_lead_alert_failed(uuid, text) from public, anon, authenticated;
revoke all on function public.chat_lead_take_delivery_alerts(interval, text) from public, anon, authenticated;
revoke all on function public.chat_lead_reconcile(text, integer, text, timestamptz, text, text, text, text, text, text, text, jsonb, text, text) from public, anon, authenticated;
revoke all on function public.chat_lead_delivery(text, text) from public, anon, authenticated;
revoke all on function public.purge_chat_leads() from public, anon, authenticated;
grant execute on function public.chat_lead_record(text, integer, text, text, text, text, text, text, text, text, jsonb, text, text) to service_role;
grant execute on function public.chat_lead_claim(uuid, integer, integer, text) to service_role;
grant execute on function public.chat_lead_finish(uuid, integer, boolean, text, text) to service_role;
grant execute on function public.chat_lead_take_alerts(integer, text) to service_role;
grant execute on function public.chat_lead_alert_failed(uuid, text) to service_role;
grant execute on function public.chat_lead_take_delivery_alerts(interval, text) to service_role;
grant execute on function public.chat_lead_reconcile(text, integer, text, timestamptz, text, text, text, text, text, text, text, jsonb, text, text) to service_role;
grant execute on function public.chat_lead_delivery(text, text) to service_role;

select cron.schedule('purge-chat-leads', '27 3 * * *', 'select public.purge_chat_leads()');
