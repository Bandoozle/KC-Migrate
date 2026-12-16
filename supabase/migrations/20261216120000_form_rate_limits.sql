-- Rate limits and single-use checks for the contact and newsletter forms (src/lib/forms/limits.ts),
-- shared by every server instance. Keys are "environment:scope:keyed hash": no address, IP or token.
-- Only the site's server calls this, with the secret key.

create table public.form_rate_limits (
  key          text primary key check (char_length(key) <= 200),
  window_start timestamptz not null default now(),
  hits         int not null default 1
);

create index form_rate_limits_window_idx on public.form_rate_limits (window_start);

alter table public.form_rate_limits enable row level security;
revoke all on table public.form_rate_limits from anon, authenticated;

-- Counts one use of a key and returns the number in the current window. Atomic: the upsert locks the row.
create or replace function public.form_rate_limit_hit(p_key text, p_window_seconds int)
returns int
language sql
security definer
set search_path = public
as $$
  insert into public.form_rate_limits as l (key)
  values (p_key)
  on conflict (key) do update set
    hits = case when l.window_start <= now() - make_interval(secs => p_window_seconds) then 1 else l.hits + 1 end,
    window_start = case when l.window_start <= now() - make_interval(secs => p_window_seconds) then now() else l.window_start end
  returning hits;
$$;

revoke all on function public.form_rate_limit_hit(text, int) from public, anon, authenticated;
grant execute on function public.form_rate_limit_hit(text, int) to service_role;

-- The longest window is 24 hours
select cron.schedule(
  'purge-form-rate-limits',
  '41 3 * * *',
  $$delete from public.form_rate_limits where window_start < now() - interval '2 days'$$
);
