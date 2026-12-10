-- ════════════════════════════════════════════════════════════════
-- Pockit 0011 — Super Admin: company management + complete team audit trail
-- Run AFTER 0010. Safe to re-run. All-or-nothing (one transaction).
--
--  1. AUDIT: every team change is recorded automatically, with time and actor:
--       member joined · member left · member removed · role changed ·
--       company renamed · invite code created · invite code revoked
--     (company created / suspended / reactivated and manager appointments
--      were already recorded by 0010). Records stay append-only.
--     Audit writes never block the action itself: if recording fails, the
--     action still happens and Postgres logs a warning.
--
--  2. SUPER ADMIN COMPANY TOOLS (checked server functions):
--       company list with creator + admins · members of a company ·
--       remove a member · change a member's role · rename a company ·
--       readable audit feed (names, emails, company, time).
--
--  3. SHARED CONTACTS: Super Admin may READ contacts that employees SHARED
--     with their company (and their phones, emails, addresses, categories,
--     events) — exactly what that company's admin sees. Private contacts,
--     notes and follow-ups stay invisible to everyone else.
-- ════════════════════════════════════════════════════════════════

begin;

do $$
begin
  if to_regclass('public.platform_audit_log') is null or to_regprocedure('public.am_i_super_admin()') is null
     or to_regprocedure('public._leave_org(uuid)') is null then
    raise exception 'Run migrations 0005 and 0010 before 0011.';
  end if;
end $$;

-- ─────────────────────────────────────────────────────────────
-- 1. Audit log: company column + new event types
-- ─────────────────────────────────────────────────────────────
alter table public.platform_audit_log add column if not exists company_id uuid; -- no FK: keep history after a company is deleted
create index if not exists platform_audit_log_company_idx on public.platform_audit_log (company_id, occurred_at desc);

alter table public.platform_audit_log drop constraint if exists platform_audit_log_action_check;
alter table public.platform_audit_log add constraint platform_audit_log_action_check check (action in (
  'user_suspend_requested','user_reactivate_requested','user_auth_reconcile_succeeded','user_auth_reconcile_failed',
  'company_suspended','company_reactivated','company_created','company_creation_authorized','company_creation_authorization_revoked',
  'service_ocr_succeeded','service_ocr_failed','service_sync_succeeded','service_sync_failed','service_edge_failure',
  'member_joined','member_left','member_removed','member_role_changed','company_renamed','invite_created','invite_revoked'));

alter table public.platform_audit_log drop constraint if exists platform_audit_log_actor_role_check;
alter table public.platform_audit_log add constraint platform_audit_log_actor_role_check
  check (actor_role in ('super_admin','company_admin','member','system'));

-- Internal writer for team events. Who did it comes from the signed-in caller.
create or replace function public._audit_team_event(p_action text, p_target_type text, p_target uuid, p_company uuid)
returns void language plpgsql security definer set search_path = '' as $$
declare
  v_actor uuid := auth.uid();
  v_role text;
begin
  v_role := case
    when v_actor is null then 'system'
    when exists (select 1 from public.platform_admins where user_id = v_actor) then 'super_admin'
    when exists (select 1 from public.organization_members where user_id = v_actor and org_id = p_company and role = 'admin') then 'company_admin'
    else 'member'
  end;
  insert into public.platform_audit_log (actor_id, actor_role, action, target_type, target_id, company_id, outcome)
  values (v_actor, v_role, p_action, p_target_type, p_target, p_company, 'succeeded');
exception when others then
  raise warning 'Pockit audit write failed for %: %', p_action, sqlerrm;
end $$;
revoke all on function public._audit_team_event(text, text, uuid, uuid) from public, anon, authenticated;

-- Membership changes.
create or replace function public._audit_membership_change()
returns trigger language plpgsql security definer set search_path = '' as $$
begin
  if tg_op = 'INSERT' then
    -- The creator joining their own new company is already "company_created".
    if not (new.role = 'admin' and exists (
      select 1 from public.organizations o where o.id = new.org_id and o.created_by = new.user_id
        and o.created_at > now() - interval '1 minute')) then
      perform public._audit_team_event('member_joined', 'user', new.user_id, new.org_id);
    end if;
    return new;
  elsif tg_op = 'DELETE' then
    perform public._audit_team_event(
      case when auth.uid() = old.user_id then 'member_left' else 'member_removed' end, 'user', old.user_id, old.org_id);
    return old;
  else
    if new.role is distinct from old.role then
      perform public._audit_team_event('member_role_changed', 'user', new.user_id, new.org_id);
    end if;
    return new;
  end if;
end $$;
revoke all on function public._audit_membership_change() from public, anon, authenticated;

drop trigger if exists audit_membership_change on public.organization_members;
create trigger audit_membership_change after insert or delete or update of role on public.organization_members
  for each row execute function public._audit_membership_change();

-- Company renamed.
create or replace function public._audit_company_rename()
returns trigger language plpgsql security definer set search_path = '' as $$
begin
  if new.name is distinct from old.name then
    perform public._audit_team_event('company_renamed', 'company', new.id, new.id);
  end if;
  return new;
end $$;
revoke all on function public._audit_company_rename() from public, anon, authenticated;

drop trigger if exists audit_company_rename on public.organizations;
create trigger audit_company_rename after update of name on public.organizations
  for each row execute function public._audit_company_rename();

-- Invite codes created / revoked (the code itself is never stored in the audit log).
create or replace function public._audit_invite_change()
returns trigger language plpgsql security definer set search_path = '' as $$
begin
  if tg_op = 'INSERT' then
    perform public._audit_team_event('invite_created', 'company', new.org_id, new.org_id);
  elsif old.revoked_at is null and new.revoked_at is not null then
    perform public._audit_team_event('invite_revoked', 'company', new.org_id, new.org_id);
  end if;
  return new;
end $$;
revoke all on function public._audit_invite_change() from public, anon, authenticated;

drop trigger if exists audit_invite_change on public.organization_invites;
create trigger audit_invite_change after insert or update of revoked_at on public.organization_invites
  for each row execute function public._audit_invite_change();

-- ─────────────────────────────────────────────────────────────
-- 2. Super Admin company tools
-- ─────────────────────────────────────────────────────────────
create or replace function public.super_admin_company_list()
returns table (org_id uuid, name text, created_at timestamptz, status text, suspension_reason_code text,
               creator_id uuid, creator_name text, creator_email text, admin_names text,
               members bigint, shared_contacts bigint)
language plpgsql stable security definer set search_path = '' as $$
begin
  perform public._require_super_admin();
  return query
  select o.id, o.name, o.created_at, o.status, o.suspension_reason_code,
         o.created_by,
         coalesce(nullif(cu.raw_user_meta_data->>'full_name', ''), cm.display_name, split_part(cu.email::text, '@', 1)),
         cu.email::text,
         (select string_agg(m.display_name, ', ' order by m.joined_at)
            from public.organization_members m where m.org_id = o.id and m.role = 'admin'),
         (select count(*) from public.organization_members m where m.org_id = o.id),
         (select count(*) from public.contacts c join public.organization_members m on m.user_id = c.user_id
            where m.org_id = o.id and c.shared_with_org and c.deleted_at is null)
  from public.organizations o
  left join auth.users cu on cu.id = o.created_by
  left join public.organization_members cm on cm.user_id = o.created_by and cm.org_id = o.id
  order by o.created_at desc;
end $$;

create or replace function public.super_admin_company_members(p_org uuid)
returns table (user_id uuid, display_name text, email text, role text, joined_at timestamptz,
               shared_contacts bigint, access_state text)
language plpgsql stable security definer set search_path = '' as $$
begin
  perform public._require_super_admin();
  return query
  select m.user_id, m.display_name, u.email::text, m.role, m.joined_at,
         (select count(*) from public.contacts c where c.user_id = m.user_id and c.shared_with_org and c.deleted_at is null),
         coalesce(s.access_state, 'active')
  from public.organization_members m
  join auth.users u on u.id = m.user_id
  left join public.platform_user_status s on s.user_id = m.user_id
  where m.org_id = p_org
  order by (m.role = 'admin') desc, m.joined_at;
end $$;

-- Remove someone from a company. Same rules as leaving: their contacts are
-- un-shared, admin is handed over if needed, an empty company is removed.
create or replace function public.super_admin_remove_member(p_org uuid, p_user uuid)
returns void language plpgsql security definer set search_path = '' as $$
begin
  perform public._require_super_admin();
  if not exists (select 1 from public.organization_members where org_id = p_org and user_id = p_user) then
    raise exception 'That person is not in this company.' using errcode = 'P0002';
  end if;
  perform public._leave_org(p_user);
end $$;

create or replace function public.super_admin_set_member_role(p_org uuid, p_user uuid, p_role text)
returns void language plpgsql security definer set search_path = '' as $$
begin
  perform public._require_super_admin();
  if p_role not in ('admin', 'member') then raise exception 'Unknown role.' using errcode = '22023'; end if;
  if not exists (select 1 from public.organization_members where org_id = p_org and user_id = p_user) then
    raise exception 'That person is not in this company.' using errcode = 'P0002';
  end if;
  if p_role = 'member' and not exists (
    select 1 from public.organization_members where org_id = p_org and role = 'admin' and user_id <> p_user) then
    raise exception 'A company needs at least one admin. Make someone else admin first.' using errcode = '22023';
  end if;
  update public.organization_members set role = p_role where org_id = p_org and user_id = p_user;
end $$;

create or replace function public.super_admin_rename_company(p_org uuid, p_name text)
returns void language plpgsql security definer set search_path = '' as $$
begin
  perform public._require_super_admin();
  if char_length(btrim(coalesce(p_name, ''))) not between 2 and 80 then
    raise exception 'Company name must be between 2 and 80 characters.' using errcode = '22023';
  end if;
  update public.organizations set name = btrim(p_name) where id = p_org;
  if not found then raise exception 'Company not found.' using errcode = 'P0002'; end if;
end $$;

-- Readable audit feed: names instead of IDs. Newest first, cursor paging.
create or replace function public.super_admin_audit_feed(
  p_before_at timestamptz default null, p_before_id uuid default null, p_limit integer default 50)
returns table (event_id uuid, occurred_at timestamptz, action text, outcome text, actor_role text,
               actor_name text, actor_email text, target_type text, target_name text, target_email text,
               company_id uuid, company_name text, reason_code text)
language plpgsql stable security definer set search_path = '' as $$
begin
  perform public._require_super_admin();
  if (p_before_at is null) <> (p_before_id is null) then
    raise exception 'Both cursor values must be supplied.' using errcode = '22023';
  end if;
  return query
  select a.event_id, a.occurred_at, a.action, a.outcome, a.actor_role,
         coalesce(nullif(au.raw_user_meta_data->>'full_name', ''), split_part(au.email::text, '@', 1)),
         au.email::text,
         a.target_type,
         case when a.target_type = 'user' then coalesce(nullif(tu.raw_user_meta_data->>'full_name', ''), split_part(tu.email::text, '@', 1))
              when a.target_type = 'company' then o.name end,
         case when a.target_type = 'user' then tu.email::text end,
         coalesce(a.company_id, case when a.target_type = 'company' then a.target_id end),
         o.name,
         a.reason_code
  from public.platform_audit_log a
  left join auth.users au on au.id = a.actor_id
  left join auth.users tu on a.target_type = 'user' and tu.id = a.target_id
  left join public.organizations o on o.id = coalesce(a.company_id, case when a.target_type = 'company' then a.target_id end)
  where p_before_at is null or (a.occurred_at, a.event_id) < (p_before_at, p_before_id)
  order by a.occurred_at desc, a.event_id desc
  limit greatest(1, least(coalesce(p_limit, 50), 100));
end $$;

do $$
declare f text;
begin
  foreach f in array array[
    'public.super_admin_company_list()', 'public.super_admin_company_members(uuid)',
    'public.super_admin_remove_member(uuid, uuid)', 'public.super_admin_set_member_role(uuid, uuid, text)',
    'public.super_admin_rename_company(uuid, text)', 'public.super_admin_audit_feed(timestamptz, uuid, integer)'
  ] loop
    execute format('revoke all on function %s from public, anon', f);
    execute format('grant execute on function %s to authenticated', f);
  end loop;
end $$;

-- ─────────────────────────────────────────────────────────────
-- 3. Super Admin may READ contacts shared with a company (never private ones)
-- ─────────────────────────────────────────────────────────────
-- "Is this user in any company?" — SECURITY DEFINER so the check is not itself
-- filtered by organization_members' own policies (which only show your company).
create or replace function public._is_company_member(p_user uuid)
returns boolean language sql stable security definer set search_path = '' as $$
  select exists (select 1 from public.organization_members m where m.user_id = p_user)
$$;
revoke all on function public._is_company_member(uuid) from public, anon;
grant execute on function public._is_company_member(uuid) to authenticated;

drop policy if exists contacts_select_super_admin on public.contacts;
create policy contacts_select_super_admin on public.contacts
  for select to authenticated
  using (shared_with_org and deleted_at is null and public.am_i_super_admin()
         and public._is_company_member(contacts.user_id));

do $$
declare t text;
begin
  foreach t in array array['contact_phones', 'contact_emails', 'contact_addresses', 'contact_categories', 'event_contacts'] loop
    if to_regclass('public.' || t) is not null then
      execute format('drop policy if exists %I on public.%I', t || '_select_super_admin', t);
      execute format($p$
        create policy %I on public.%I for select to authenticated
        using (deleted_at is null and public.am_i_super_admin()
               and exists (select 1 from public.contacts c
                           where c.id = %I.contact_id and c.user_id = %I.user_id
                             and c.shared_with_org and c.deleted_at is null
                             and public._is_company_member(c.user_id)))
      $p$, t || '_select_super_admin', t, t, t);
    end if;
  end loop;
end $$;

drop policy if exists categories_select_super_admin on public.categories;
create policy categories_select_super_admin on public.categories
  for select to authenticated
  using (deleted_at is null and public.am_i_super_admin()
         and exists (select 1 from public.contact_categories l
                     join public.contacts c on c.id = l.contact_id and c.user_id = l.user_id
                     where l.category_id = categories.id and l.deleted_at is null
                       and c.shared_with_org and c.deleted_at is null));

drop policy if exists events_select_super_admin on public.events;
create policy events_select_super_admin on public.events
  for select to authenticated
  using (deleted_at is null and public.am_i_super_admin()
         and exists (select 1 from public.event_contacts l
                     join public.contacts c on c.id = l.contact_id and c.user_id = l.user_id
                     where l.event_id = events.id and l.deleted_at is null
                       and c.shared_with_org and c.deleted_at is null));

commit;
