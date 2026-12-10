-- ════════════════════════════════════════════════════════════════
-- Pockit 0012 — Daily limit on website card scans (Gemini costs money per scan)
-- Run AFTER 0011. Safe to re-run. All-or-nothing.
--
-- The scan-card function calls consume_scan_quota() as the signed-in user
-- BEFORE asking Gemini. Each call counts one scan for today (India time) and
-- returns false once the user has reached the limit.
--
-- A user calling this function directly can only use up their OWN quota, so
-- there is nothing to gain by abusing it. The limit itself is passed by the
-- scan-card function (secret SCAN_DAILY_LIMIT, default 100) and capped here.
-- ════════════════════════════════════════════════════════════════

begin;

create table if not exists public.scan_usage (
  user_id uuid not null references auth.users (id) on delete cascade,
  day     date not null,
  scans   integer not null default 0 check (scans >= 0),
  primary key (user_id, day)
);
alter table public.scan_usage enable row level security;
-- No policies and no grants: only the function below touches this table.
revoke all on public.scan_usage from public, anon, authenticated;

create or replace function public.consume_scan_quota(p_daily_limit integer default 100)
returns boolean language plpgsql security definer set search_path = '' as $$
declare
  v_user  uuid := auth.uid();
  v_day   date := (now() at time zone 'Asia/Kolkata')::date;
  v_limit integer := greatest(1, least(coalesce(p_daily_limit, 100), 1000));
  v_used  integer;
begin
  if v_user is null then
    raise exception 'Not signed in.' using errcode = '42501';
  end if;

  -- One atomic step: add a scan only while still under the limit.
  insert into public.scan_usage as u (user_id, day, scans)
  values (v_user, v_day, 1)
  on conflict (user_id, day) do update set scans = u.scans + 1
    where u.scans < v_limit
  returning u.scans into v_used;

  -- No row back = the update was skipped because the limit was reached.
  return v_used is not null;
end $$;

revoke all on function public.consume_scan_quota(integer) from public, anon;
grant execute on function public.consume_scan_quota(integer) to authenticated;

-- Old counters are useless after a day; keep the table small.
delete from public.scan_usage where day < (now() at time zone 'Asia/Kolkata')::date - 7;

commit;
