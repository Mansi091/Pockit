-- ════════════════════════════════════════════════════════════════
-- EMERGENCY UNDO for migrations 0010 (Super Admin control center) and
-- 0009 (company creation restricted to Super Admin).
--
-- Run ONLY if the app misbehaves after 0009/0010 (for example contacts stop
-- loading or syncing). It puts the access rules back exactly as they were
-- after 0008. It does NOT delete any data: the new tables (audit log, user
-- status, activity events, company-creation permissions) and the new company
-- status columns stay in place, unused, so nothing recorded is lost.
--
-- After running this, ALSO redeploy the previous scan-card function (the
-- version before the account-status check), or scanning will keep calling
-- the 0010 check. Ask before doing that.
--
-- All-or-nothing: runs in one transaction.
-- ════════════════════════════════════════════════════════════════

begin;

-- 1. Remove the extra "active account / active company" guards from 0010.
do $$
declare t text;
begin
  foreach t in array array['contacts','contact_phones','contact_emails','contact_addresses','categories',
    'contact_categories','events','event_contacts','interactions','reminders',
    'organizations','organization_members','organization_invites'] loop
    if to_regclass('public.' || t) is not null then
      execute format('drop policy if exists %I on public.%I', t || '_active_account_guard', t);
      execute format('drop policy if exists %I on public.%I', t || '_active_company_guard', t);
    end if;
  end loop;
end $$;
drop policy if exists cards_active_account_guard on storage.objects;

-- 2. Helper functions back to their 0005 / 0006 versions.
create or replace function public.my_org_id()
returns uuid language sql stable security definer set search_path = '' as $$
  select org_id from public.organization_members where user_id = (select auth.uid())
$$;

create or replace function public.am_i_org_admin()
returns boolean language sql stable security definer set search_path = '' as $$
  select exists (select 1 from public.organization_members where user_id = (select auth.uid()) and role = 'admin')
$$;

create or replace function public.is_org_admin_of(member uuid)
returns boolean language sql stable security definer set search_path = '' as $$
  select exists (
    select 1
    from public.organization_members a
    join public.organization_members m on m.org_id = a.org_id
    where a.user_id = (select auth.uid()) and a.role = 'admin' and m.user_id = member
  )
$$;

create or replace function public.am_i_super_admin()
returns boolean language sql stable security definer set search_path = '' as $$
  select exists (select 1 from public.platform_admins where user_id = (select auth.uid()))
$$;

create or replace function public._require_super_admin()
returns void language plpgsql stable security definer set search_path = '' as $$
begin
  if not public.am_i_super_admin() then
    raise exception 'Super admin only.' using errcode = '42501';
  end if;
end $$;

-- 3. Company creation and joining back to their 0005 versions (anyone can create).
create or replace function public.create_organization(p_name text, p_display_name text)
returns uuid language plpgsql security definer set search_path = '' as $$
declare
  uid uuid := auth.uid();
  new_id uuid;
begin
  if uid is null then raise exception 'Not signed in.'; end if;
  if exists (select 1 from public.organization_members where user_id = uid) then
    raise exception 'You are already in a company. Leave it first.';
  end if;
  insert into public.organizations (name, created_by) values (btrim(p_name), uid) returning id into new_id;
  insert into public.organization_members (org_id, user_id, role, display_name)
  values (new_id, uid, 'admin', btrim(p_display_name));
  return new_id;
end $$;

create or replace function public.join_organization(p_code text, p_display_name text)
returns uuid language plpgsql security definer set search_path = '' as $$
declare
  uid uuid := auth.uid();
  inv public.organization_invites%rowtype;
begin
  if uid is null then raise exception 'Not signed in.'; end if;
  if exists (select 1 from public.organization_members where user_id = uid) then
    raise exception 'You are already in a company. Leave it first.';
  end if;
  select * into inv from public.organization_invites
  where code = upper(btrim(p_code)) and revoked_at is null and expires_at > now();
  if not found then raise exception 'This invite code is not valid or has expired.'; end if;
  insert into public.organization_members (org_id, user_id, role, display_name)
  values (inv.org_id, uid, inv.role, btrim(p_display_name));
  return inv.org_id;
end $$;

-- 4. Grants as after 0005 / 0006.
grant select on public.organizations, public.organization_members, public.organization_invites to authenticated;
do $$
declare f text;
begin
  foreach f in array array[
    'public.my_org_id()', 'public.am_i_org_admin()', 'public.is_org_admin_of(uuid)',
    'public.create_organization(text, text)', 'public.join_organization(text, text)', 'public.am_i_super_admin()'
  ] loop
    execute format('revoke all on function %s from public, anon', f);
    execute format('grant execute on function %s to authenticated', f);
  end loop;
end $$;

-- Keep is_platform_user_active() callable, so an already-deployed scan-card keeps
-- working. It stays true for everyone who was never suspended.
do $$
begin
  if to_regprocedure('public.is_platform_user_active()') is not null then
    grant execute on function public.is_platform_user_active() to authenticated;
  end if;
end $$;

commit;
