-- POCKIT Super Admin Control Center (local review/staging migration).
-- Exactly three modules are represented: individual users, organization-scoped
-- company admins, and Super Admins. No Platform Admin role is introduced.
-- DO NOT apply to production until the live schema/policies have been verified.

begin;

do $$
begin
  if to_regclass('public.platform_admins') is null
     or to_regclass('public.organizations') is null
     or to_regclass('public.organization_members') is null
     or to_regclass('public.contacts') is null
     or to_regclass('storage.objects') is null then
    raise exception 'Expected POCKIT schema is incomplete; verify migrations 0001-0009.';
  end if;
end $$;

-- Existing rows in platform_admins remain the Super Admin allowlist.
create table if not exists public.platform_user_status (
  user_id uuid primary key references auth.users(id) on delete cascade,
  access_state text not null default 'active' check (access_state in ('active','suspended')),
  auth_sync_state text not null default 'in_sync'
    check (auth_sync_state in ('in_sync','pending_suspend','pending_reactivate','reconciliation_failed')),
  pending_operation_id uuid,
  pending_desired_state text check (pending_desired_state is null or pending_desired_state in ('active','suspended')),
  pending_reason_code text check (pending_reason_code is null or pending_reason_code in
    ('policy_violation','security_risk','billing_review','legal_request','user_requested','other')),
  suspended_at timestamptz,
  suspended_by uuid references auth.users(id) on delete set null,
  suspension_reason_code text check (suspension_reason_code is null or suspension_reason_code in
    ('policy_violation','security_risk','billing_review','legal_request','user_requested','other')),
  updated_at timestamptz not null default now(),
  check ((access_state='active' and suspended_at is null and suspended_by is null and suspension_reason_code is null)
      or (access_state='suspended' and suspended_at is not null and suspension_reason_code is not null)),
  check ((auth_sync_state='in_sync' and pending_operation_id is null and pending_desired_state is null and pending_reason_code is null)
      or (auth_sync_state<>'in_sync' and pending_operation_id is not null and pending_desired_state is not null and pending_reason_code is not null))
);
alter table public.platform_user_status enable row level security;
revoke all on public.platform_user_status from public, anon, authenticated, service_role;

alter table public.organizations
  add column if not exists status text not null default 'active',
  add column if not exists suspended_at timestamptz,
  add column if not exists suspended_by uuid references auth.users(id) on delete set null,
  add column if not exists suspension_reason_code text;
do $$
begin
  if not exists (select 1 from pg_constraint where conname='organizations_status_check') then
    alter table public.organizations add constraint organizations_status_check
      check (status in ('active','suspended'));
  end if;
  if not exists (select 1 from pg_constraint where conname='organizations_suspension_fields_check') then
    alter table public.organizations add constraint organizations_suspension_fields_check check (
      (status='active' and suspended_at is null and suspended_by is null and suspension_reason_code is null)
      or (status='suspended' and suspended_at is not null and suspended_by is not null
          and suspension_reason_code in ('policy_violation','security_risk','billing_review','legal_request','user_requested','other'))
    );
  end if;
end $$;

-- A Company Admin must be explicitly designated by Super Admin before creating
-- an organization. The authorization is consumed atomically by create_organization;
-- this is a capability within the Company Admin module, not a fourth module.
create table if not exists public.company_creation_authorizations (
  user_id uuid primary key references auth.users(id) on delete cascade,
  granted_by uuid not null references auth.users(id) on delete restrict,
  granted_at timestamptz not null default now()
);
alter table public.company_creation_authorizations enable row level security;
revoke all on public.company_creation_authorizations from public, anon, authenticated, service_role;

create table if not exists public.platform_audit_log (
  event_id uuid primary key default gen_random_uuid(),
  operation_id uuid,
  actor_id uuid references auth.users(id) on delete set null,
  actor_role text not null check (actor_role in ('super_admin','company_admin','system')),
  action text not null check (action in (
    'user_suspend_requested','user_reactivate_requested','user_auth_reconcile_succeeded','user_auth_reconcile_failed',
    'company_suspended','company_reactivated','company_created','company_creation_authorized','company_creation_authorization_revoked',
    'service_ocr_succeeded','service_ocr_failed','service_sync_succeeded','service_sync_failed','service_edge_failure')),
  target_type text not null check (target_type in ('user','company','service')),
  target_id uuid,
  occurred_at timestamptz not null default now(),
  reason_code text check (reason_code is null or reason_code in
    ('policy_violation','security_risk','billing_review','legal_request','user_requested','other')),
  outcome text not null check (outcome in ('succeeded','failed','pending')),
  check ((target_type='service' and target_id is null) or (target_type<>'service' and target_id is not null))
);
create index if not exists platform_audit_log_cursor_idx on public.platform_audit_log (occurred_at desc,event_id desc);
create index if not exists platform_audit_log_actor_idx on public.platform_audit_log (actor_id,occurred_at desc,event_id desc);
create index if not exists platform_audit_log_operation_idx on public.platform_audit_log (operation_id,occurred_at,event_id);
alter table public.platform_audit_log enable row level security;
revoke all on public.platform_audit_log from public, anon, authenticated, service_role;

create table if not exists public.platform_activity_events (
  event_id uuid primary key default gen_random_uuid(),
  event_type text not null check (event_type in ('ocr_succeeded','ocr_failed','sync_succeeded','sync_failed','edge_failure')),
  source text not null check (source in ('scan-card','app_sync','edge_runtime')),
  occurred_at timestamptz not null default now(),
  actor_id uuid references auth.users(id) on delete set null
);
create index if not exists platform_activity_events_time_idx on public.platform_activity_events (occurred_at desc,event_type);
alter table public.platform_activity_events enable row level security;
revoke all on public.platform_activity_events from public, anon, authenticated, service_role;

create or replace function public._reject_platform_audit_mutation()
returns trigger language plpgsql security definer set search_path = '' as $$
begin
  raise exception 'Platform audit records are append-only.' using errcode='42501';
end $$;
revoke all on function public._reject_platform_audit_mutation() from public,anon,authenticated;
drop trigger if exists platform_audit_immutable on public.platform_audit_log;
create trigger platform_audit_immutable before update or delete on public.platform_audit_log
  for each row execute function public._reject_platform_audit_mutation();

create or replace function public._write_platform_audit(
  p_operation_id uuid,p_actor uuid,p_actor_role text,p_action text,p_target_type text,p_target uuid,
  p_reason_code text,p_outcome text)
returns uuid language plpgsql security definer set search_path = '' as $$
declare v_event uuid;
begin
  if p_actor_role not in ('super_admin','company_admin','system')
     or p_target_type not in ('user','company','service')
     or p_outcome not in ('succeeded','failed','pending') then
    raise exception 'Invalid audit event.' using errcode='22023';
  end if;
  if p_action in ('user_suspend_requested','user_reactivate_requested','company_suspended','company_reactivated',
                  'company_creation_authorized','company_creation_authorization_revoked')
     and (p_reason_code is null or p_reason_code not in
       ('policy_violation','security_risk','billing_review','legal_request','user_requested','other')) then
    raise exception 'Select an approved administrative reason.' using errcode='22023';
  end if;
  if p_target_type='service' and p_target is not null then
    raise exception 'Service events cannot identify a user or contact.' using errcode='42501';
  end if;
  if p_actor_role='system' then
    if p_actor is not null or p_action not in ('user_auth_reconcile_succeeded','user_auth_reconcile_failed',
      'service_ocr_succeeded','service_ocr_failed','service_sync_succeeded','service_sync_failed','service_edge_failure') then
      raise exception 'Invalid system audit event.' using errcode='42501';
    end if;
  elsif p_actor_role='super_admin' then
    if p_actor is distinct from auth.uid() or not public.am_i_super_admin() then
      raise exception 'Only Super Admin can write this audit event.' using errcode='42501';
    end if;
  elsif p_actor_role='company_admin' then
    if p_actor is distinct from auth.uid() or p_action<>'company_created' or p_target_type<>'company'
       or not public.am_i_org_admin() or public.my_org_id() is distinct from p_target then
      raise exception 'Company Admin audit events are limited to their own company creation.' using errcode='42501';
    end if;
  end if;
  insert into public.platform_audit_log(operation_id,actor_id,actor_role,action,target_type,target_id,reason_code,outcome)
  values(p_operation_id,p_actor,p_actor_role,p_action,p_target_type,p_target,p_reason_code,p_outcome)
  returning event_id into v_event;
  return v_event;
end $$;
revoke all on function public._write_platform_audit(uuid,uuid,text,text,text,uuid,text,text) from public,anon,authenticated;
grant execute on function public._write_platform_audit(uuid,uuid,text,text,text,uuid,text,text) to service_role;

create or replace function public.is_platform_user_active()
returns boolean language sql stable security definer set search_path = '' as $$
  select (select auth.uid()) is not null and not exists (
    select 1 from public.platform_user_status s where s.user_id=(select auth.uid()) and s.access_state='suspended')
$$;
create or replace function public.am_i_super_admin()
returns boolean language sql stable security definer set search_path = '' as $$
  select public.is_platform_user_active() and exists (
    select 1 from public.platform_admins p where p.user_id=(select auth.uid()))
$$;
create or replace function public._require_super_admin()
returns void language plpgsql stable security definer set search_path = '' as $$
begin
  if not public.am_i_super_admin() then raise exception 'Super Admin only.' using errcode='42501'; end if;
end $$;
create or replace function public.is_org_active(p_org_id uuid)
returns boolean language sql stable security definer set search_path = '' as $$
  select exists(select 1 from public.organizations o where o.id=p_org_id and o.status='active')
$$;
create or replace function public.my_org_id()
returns uuid language sql stable security definer set search_path = '' as $$
  select m.org_id from public.organization_members m where m.user_id=(select auth.uid())
    and public.is_platform_user_active() and public.is_org_active(m.org_id)
$$;
create or replace function public.am_i_org_admin()
returns boolean language sql stable security definer set search_path = '' as $$
  select exists(select 1 from public.organization_members m where m.user_id=(select auth.uid())
    and m.role='admin' and public.is_platform_user_active() and public.is_org_active(m.org_id))
$$;
create or replace function public.is_org_admin_of(member uuid)
returns boolean language sql stable security definer set search_path = '' as $$
  select exists(select 1 from public.organization_members a join public.organization_members m on m.org_id=a.org_id
    where a.user_id=(select auth.uid()) and a.role='admin' and m.user_id=member
      and public.is_platform_user_active() and public.is_org_active(a.org_id))
$$;
create or replace function public.can_create_organization()
returns boolean language sql stable security definer set search_path = '' as $$
  select public.is_platform_user_active() and (
    public.am_i_super_admin() or exists(select 1 from public.company_creation_authorizations c where c.user_id=(select auth.uid())))
$$;
revoke all on function public.is_platform_user_active(),public.am_i_super_admin(),public._require_super_admin(),
  public.is_org_active(uuid),public.my_org_id(),public.am_i_org_admin(),public.is_org_admin_of(uuid),public.can_create_organization()
  from public,anon;
grant execute on function public.is_platform_user_active(),public.am_i_super_admin(),public.my_org_id(),public.am_i_org_admin(),
  public.is_org_active(uuid),public.is_org_admin_of(uuid),public.can_create_organization() to authenticated;

-- Restrictive guards combine with existing permissive owner/shared policies using AND.
-- Never drop the existing policies: they define active-user ownership and opt-in sharing.
do $$
declare t text; p text; rel regclass;
begin
  foreach t in array array['contacts','contact_phones','contact_emails','contact_addresses','categories',
    'contact_categories','events','event_contacts','interactions','reminders'] loop
    rel:=to_regclass('public.'||t);
    if rel is null or not exists(select 1 from information_schema.columns where table_schema='public' and table_name=t and column_name='user_id') then
      raise exception 'Expected owner table/column public.%.user_id missing; review live schema.',t;
    end if;
    if not exists(select 1 from pg_class where oid=rel and relrowsecurity) then
      raise exception 'RLS is not enabled on public.%; refusing to continue.',t;
    end if;
    if not exists(select 1 from pg_policies where schemaname='public' and tablename=t and roles @> array['authenticated']::name[]) then
      raise exception 'No existing authenticated policy on public.%; refusing to continue.',t;
    end if;
    p:=t||'_active_account_guard';
    execute format('drop policy if exists %I on public.%I',p,t);
    execute format('create policy %I on public.%I as restrictive for all to authenticated using (public.is_platform_user_active()) with check (public.is_platform_user_active())',p,t);
  end loop;
  if not exists(select 1 from pg_policies where schemaname='storage' and tablename='objects' and roles @> array['authenticated']::name[]) then
    raise exception 'No existing authenticated storage policy; refusing to continue.';
  end if;
  drop policy if exists cards_active_account_guard on storage.objects;
  create policy cards_active_account_guard on storage.objects as restrictive for all to authenticated
    using (public.is_platform_user_active()) with check (public.is_platform_user_active());
  foreach t in array array['organizations','organization_members','organization_invites'] loop
    rel:=to_regclass('public.'||t);
    if rel is null or not exists(select 1 from pg_class where oid=rel and relrowsecurity) then
      raise exception 'Expected RLS-enabled table public.% missing; refusing to continue.',t;
    end if;
    p:=t||'_active_account_guard';
    execute format('drop policy if exists %I on public.%I',p,t);
    execute format('create policy %I on public.%I as restrictive for all to authenticated using (public.is_platform_user_active()) with check (public.is_platform_user_active())',p,t);
  end loop;
  foreach t in array array['organization_members','organization_invites'] loop
    p:=t||'_active_company_guard';
    execute format('drop policy if exists %I on public.%I',p,t);
    execute format('create policy %I on public.%I as restrictive for all to authenticated using (public.is_org_active(org_id)) with check (public.is_org_active(org_id))',p,t);
  end loop;
end $$;

-- Role/administrative data is never directly readable or writable from a client.
revoke insert,update,delete on public.platform_admins from public,anon,authenticated,service_role;
revoke insert,update,delete on public.organizations,public.organization_members,public.organization_invites
  from public,anon,authenticated,service_role;
grant select on public.organizations,public.organization_members,public.organization_invites to authenticated;

create or replace function public.set_company_creation_access(p_user_id uuid,p_enabled boolean,p_reason_code text)
returns void language plpgsql security definer set search_path = '' as $$
declare v_action text;
begin
  perform public._require_super_admin();
  if p_user_id is null or p_enabled is null or p_reason_code not in
    ('policy_violation','security_risk','billing_review','legal_request','user_requested','other') then
    raise exception 'User and approved reason are required.' using errcode='22023';
  end if;
  if not exists(select 1 from auth.users where id=p_user_id) then raise exception 'User not found.' using errcode='P0002'; end if;
  if p_enabled and exists(select 1 from public.organization_members where user_id=p_user_id) then
    raise exception 'Company creation access can only be granted to an account outside a company.' using errcode='22023';
  end if;
  if p_enabled then
    insert into public.company_creation_authorizations(user_id,granted_by) values(p_user_id,auth.uid())
      on conflict(user_id) do nothing;
    v_action:='company_creation_authorized';
  else
    delete from public.company_creation_authorizations where user_id=p_user_id;
    v_action:='company_creation_authorization_revoked';
  end if;
  perform public._write_platform_audit(null,auth.uid(),'super_admin',v_action,'user',p_user_id,p_reason_code,'succeeded');
end $$;

create or replace function public.create_organization(p_name text,p_display_name text)
returns uuid language plpgsql security definer set search_path = '' as $$
declare v_user uuid:=auth.uid(); v_org uuid;
begin
  if v_user is null or not public.is_platform_user_active() then raise exception 'Account is unavailable.' using errcode='42501'; end if;
  if not public.can_create_organization() then raise exception 'A Super Admin must designate you as a Company Admin before you can create a company.' using errcode='42501'; end if;
  if exists(select 1 from public.organization_members where user_id=v_user) then raise exception 'You are already in a company.'; end if;
  if char_length(btrim(p_name)) not between 2 and 80 or char_length(btrim(p_display_name)) not between 1 and 80 then
    raise exception 'Company name or display name is invalid.' using errcode='22023';
  end if;
  insert into public.organizations(name,created_by) values(btrim(p_name),v_user) returning id into v_org;
  insert into public.organization_members(org_id,user_id,role,display_name) values(v_org,v_user,'admin',btrim(p_display_name));
  delete from public.company_creation_authorizations where user_id=v_user;
  perform public._write_platform_audit(null,v_user,'company_admin','company_created','company',v_org,null,'succeeded');
  return v_org;
end $$;

create or replace function public.join_organization(p_code text,p_display_name text)
returns uuid language plpgsql security definer set search_path = '' as $$
declare v_user uuid:=auth.uid(); v_inv public.organization_invites%rowtype;
begin
  if v_user is null or not public.is_platform_user_active() then raise exception 'Account is unavailable.' using errcode='42501'; end if;
  if exists(select 1 from public.organization_members where user_id=v_user) then raise exception 'You are already in a company.'; end if;
  select * into v_inv from public.organization_invites where code=upper(btrim(p_code)) and revoked_at is null and expires_at>now();
  if not found then raise exception 'This invite code is not valid or has expired.'; end if;
  if not public.is_org_active(v_inv.org_id) then raise exception 'This company is suspended.' using errcode='42501'; end if;
  insert into public.organization_members(org_id,user_id,role,display_name) values(v_inv.org_id,v_user,v_inv.role,btrim(p_display_name));
  return v_inv.org_id;
end $$;

create or replace function public.set_company_suspension(p_org_id uuid,p_suspend boolean,p_reason_code text)
returns void language plpgsql security definer set search_path = '' as $$
declare v_old text; v_action text;
begin
  perform public._require_super_admin();
  if p_org_id is null or p_suspend is null or p_reason_code not in
    ('policy_violation','security_risk','billing_review','legal_request','user_requested','other') then
    raise exception 'Company, action, and approved reason are required.' using errcode='22023';
  end if;
  select status into v_old from public.organizations where id=p_org_id for update;
  if not found then raise exception 'Company not found.' using errcode='P0002'; end if;
  if (v_old='suspended')=p_suspend then raise exception 'Company is already in the requested state.' using errcode='22023'; end if;
  update public.organizations set status=case when p_suspend then 'suspended' else 'active' end,
    suspended_at=case when p_suspend then now() else null end,
    suspended_by=case when p_suspend then auth.uid() else null end,
    suspension_reason_code=case when p_suspend then p_reason_code else null end
    where id=p_org_id;
  v_action:=case when p_suspend then 'company_suspended' else 'company_reactivated' end;
  perform public._write_platform_audit(null,auth.uid(),'super_admin',v_action,'company',p_org_id,p_reason_code,'succeeded');
end $$;

create or replace function public.request_user_status_change(p_user_id uuid,p_suspend boolean,p_reason_code text)
returns uuid language plpgsql security definer set search_path = '' as $$
declare v_old text; v_sync text; v_pending uuid; v_desired text; v_op uuid:=gen_random_uuid();
begin
  perform public._require_super_admin();
  if p_user_id is null or p_suspend is null or p_reason_code not in
    ('policy_violation','security_risk','billing_review','legal_request','user_requested','other') then
    raise exception 'User, action, and approved reason are required.' using errcode='22023';
  end if;
  if p_user_id=auth.uid() then raise exception 'You cannot suspend your own Super Admin account.' using errcode='42501'; end if;
  -- Plain existence check: locking auth.users (FOR UPDATE) needs UPDATE rights on
  -- Supabase's auth schema, which normal projects don't have. The status row
  -- below is locked instead, which is what serialises concurrent changes.
  if not exists(select 1 from auth.users where id=p_user_id) then
    raise exception 'User not found.' using errcode='P0002';
  end if;
  if exists(select 1 from public.platform_admins where user_id=p_user_id) then
    raise exception 'Super Admin accounts require protected out-of-band recovery; they cannot be suspended here.' using errcode='42501';
  end if;
  select access_state,auth_sync_state,pending_operation_id,pending_desired_state
    into v_old,v_sync,v_pending,v_desired
    from public.platform_user_status where user_id=p_user_id for update;
  if not found then v_old:='active'; v_sync:='in_sync'; end if;
  if v_sync<>'in_sync' then
    if v_desired is distinct from (case when p_suspend then 'suspended' else 'active' end) then
      raise exception 'A different account status operation needs reconciliation first.' using errcode='40001';
    end if;
    update public.platform_user_status set
      auth_sync_state=case when p_suspend then 'pending_suspend' else 'pending_reactivate' end,updated_at=now()
      where user_id=p_user_id;
    return v_pending;
  end if;
  if (v_old='suspended')=p_suspend then raise exception 'User is already in the requested state.' using errcode='22023'; end if;
  insert into public.platform_user_status(user_id,access_state,auth_sync_state,pending_operation_id,pending_desired_state,pending_reason_code,
    suspended_at,suspended_by,suspension_reason_code)
  values(p_user_id,case when p_suspend then 'suspended' else 'suspended' end,
    case when p_suspend then 'pending_suspend' else 'pending_reactivate' end,v_op,case when p_suspend then 'suspended' else 'active' end,p_reason_code,
    case when p_suspend then now() else now() end,case when p_suspend then auth.uid() else auth.uid() end,
    case when p_suspend then p_reason_code else coalesce((select suspension_reason_code from public.platform_user_status where user_id=p_user_id),p_reason_code) end)
  on conflict(user_id) do update set
    access_state='suspended',auth_sync_state=case when p_suspend then 'pending_suspend' else 'pending_reactivate' end,
    pending_operation_id=v_op,pending_desired_state=case when p_suspend then 'suspended' else 'active' end,pending_reason_code=p_reason_code,
    suspended_at=coalesce(public.platform_user_status.suspended_at,now()),
    suspended_by=coalesce(public.platform_user_status.suspended_by,auth.uid()),
    suspension_reason_code=coalesce(public.platform_user_status.suspension_reason_code,p_reason_code),updated_at=now();
  perform public._write_platform_audit(v_op,auth.uid(),'super_admin',
    case when p_suspend then 'user_suspend_requested' else 'user_reactivate_requested' end,
    'user',p_user_id,p_reason_code,'pending');
  return v_op;
end $$;

create or replace function public.complete_user_status_change(p_user_id uuid,p_operation_id uuid,p_success boolean,p_failure_code text default null)
returns void language plpgsql security definer set search_path = '' as $$
declare v_status public.platform_user_status%rowtype; v_action text;
begin
  if auth.role()<>'service_role' then raise exception 'Server operation only.' using errcode='42501'; end if;
  select * into v_status from public.platform_user_status where user_id=p_user_id for update;
  if not found or v_status.pending_operation_id is distinct from p_operation_id then raise exception 'No matching pending operation.' using errcode='40001'; end if;
  if not p_success then
    update public.platform_user_status set auth_sync_state='reconciliation_failed',updated_at=now() where user_id=p_user_id;
    perform public._write_platform_audit(p_operation_id,null,'system','user_auth_reconcile_failed','user',p_user_id,null,'failed');
    return;
  end if;
  if v_status.pending_desired_state='active' then
    update public.platform_user_status set access_state='active',auth_sync_state='in_sync',pending_operation_id=null,
      pending_desired_state=null,pending_reason_code=null,suspended_at=null,suspended_by=null,
      suspension_reason_code=null,updated_at=now() where user_id=p_user_id;
    v_action:='user_auth_reconcile_succeeded';
  else
    update public.platform_user_status set auth_sync_state='in_sync',pending_operation_id=null,pending_desired_state=null,
      pending_reason_code=null,updated_at=now() where user_id=p_user_id;
    v_action:='user_auth_reconcile_succeeded';
  end if;
  perform public._write_platform_audit(p_operation_id,null,'system',v_action,'user',p_user_id,null,'succeeded');
end $$;

-- Safe activity events carry only fixed enum fields, never contact details or OCR text.
create or replace function public.record_platform_activity(p_event text,p_source text,p_actor_id uuid default null)
returns void language plpgsql security definer set search_path = '' as $$
begin
  if auth.role()='service_role' then
    if p_source not in ('scan-card','edge_runtime') then raise exception 'Invalid event source.'; end if;
  elsif auth.uid() is not null and public.is_platform_user_active() then
    if p_source<>'app_sync' or p_event not in ('sync_succeeded','sync_failed') or p_actor_id is distinct from auth.uid() then
      raise exception 'Invalid client activity event.' using errcode='42501';
    end if;
  else
    raise exception 'Not authorized.' using errcode='42501';
  end if;
  if p_event not in ('ocr_succeeded','ocr_failed','sync_succeeded','sync_failed','edge_failure') then raise exception 'Invalid activity event.'; end if;
  insert into public.platform_activity_events(event_type,source,actor_id)
    values(p_event,p_source,case when auth.role()='service_role' then p_actor_id else auth.uid() end);
end $$;

create or replace function public.super_admin_overview()
returns table(total_users bigint,active_users bigint,suspended_users bigint,total_companies bigint,active_companies bigint,suspended_companies bigint,
  new_users_30d bigint,users_signed_in_30d bigint,ocr_success_30d bigint,ocr_failure_30d bigint,sync_failure_30d bigint)
language plpgsql stable security definer set search_path = '' as $$
begin
  perform public._require_super_admin();
  return query select
    (select count(*) from auth.users),
    (select count(*) from auth.users u where not exists(select 1 from public.platform_user_status s where s.user_id=u.id and s.access_state='suspended')),
    (select count(*) from public.platform_user_status where access_state='suspended'),
    (select count(*) from public.organizations),
    (select count(*) from public.organizations where status='active'),
    (select count(*) from public.organizations where status='suspended'),
    (select count(*) from auth.users where created_at>=now()-interval '30 days'),
    (select count(*) from auth.users where last_sign_in_at>=now()-interval '30 days'),
    (select count(*) from public.platform_activity_events where event_type='ocr_succeeded' and occurred_at>=now()-interval '30 days'),
    (select count(*) from public.platform_activity_events where event_type='ocr_failed' and occurred_at>=now()-interval '30 days'),
    (select count(*) from public.platform_activity_events where event_type='sync_failed' and occurred_at>=now()-interval '30 days');
end $$;

create or replace function public.super_admin_users()
returns table(user_id uuid,email text,full_name text,company text,company_role text,created_at timestamptz,last_sign_in_at timestamptz,
  status text,suspension_reason_code text,auth_sync_state text,pending_desired_state text,
  can_create_company boolean,is_super_admin boolean)
language plpgsql stable security definer set search_path = '' as $$
begin
  perform public._require_super_admin();
  return query select u.id,u.email::text,
    coalesce(nullif(u.raw_user_meta_data->>'full_name',''),nullif(u.raw_user_meta_data->>'name',''),m.display_name),o.name,m.role,
    u.created_at,u.last_sign_in_at,coalesce(s.access_state,'active'),s.suspension_reason_code,
    coalesce(s.auth_sync_state,'in_sync'),s.pending_desired_state,
    exists(select 1 from public.company_creation_authorizations ca where ca.user_id=u.id),
    exists(select 1 from public.platform_admins pa where pa.user_id=u.id)
  from auth.users u left join public.organization_members m on m.user_id=u.id
  left join public.organizations o on o.id=m.org_id left join public.platform_user_status s on s.user_id=u.id
  order by u.created_at desc;
end $$;

create or replace function public.super_admin_companies()
returns table(org_id uuid,name text,created_at timestamptz,status text,suspension_reason_code text,admins bigint,members bigint,shared_contacts bigint)
language plpgsql stable security definer set search_path = '' as $$
begin
  perform public._require_super_admin();
  return query select o.id,o.name,o.created_at,o.status,o.suspension_reason_code,
    (select count(*) from public.organization_members m where m.org_id=o.id and m.role='admin'),
    (select count(*) from public.organization_members m where m.org_id=o.id),
    (select count(*) from public.contacts c join public.organization_members m on m.user_id=c.user_id
      where m.org_id=o.id and c.shared_with_org and c.deleted_at is null)
  from public.organizations o order by o.created_at desc;
end $$;

create or replace function public.super_admin_growth(p_months integer default 6)
returns table(month date,new_users bigint,new_companies bigint)
language plpgsql stable security definer set search_path = '' as $$
begin
  perform public._require_super_admin();
  return query with months as (
    select (date_trunc('month',now())-make_interval(months=>g))::date as month
    from generate_series(0,greatest(1,least(p_months,24))-1) g)
  select m.month,
    (select count(*) from auth.users u where date_trunc('month',u.created_at)::date=m.month),
    (select count(*) from public.organizations o where date_trunc('month',o.created_at)::date=m.month)
  from months m order by m.month;
end $$;

create or replace function public.super_admin_audit_events(p_before_at timestamptz default null,p_before_id uuid default null,p_limit integer default 50)
returns setof public.platform_audit_log language plpgsql stable security definer set search_path = '' as $$
begin
  perform public._require_super_admin();
  if (p_before_at is null)<>(p_before_id is null) then raise exception 'Both cursor values must be supplied.' using errcode='22023'; end if;
  return query select a.* from public.platform_audit_log a
    where p_before_at is null or (a.occurred_at,a.event_id)<(p_before_at,p_before_id)
    order by a.occurred_at desc,a.event_id desc limit greatest(1,least(p_limit,100));
end $$;

create or replace function public.super_admin_activity_events(p_since timestamptz default now()-interval '30 days')
returns table(event_type text,source text,event_count bigint,last_occurred_at timestamptz)
language plpgsql stable security definer set search_path = '' as $$
begin
  perform public._require_super_admin();
  return query select e.event_type,e.source,count(*),max(e.occurred_at) from public.platform_activity_events e
    where e.occurred_at>=coalesce(p_since,now()-interval '30 days') group by e.event_type,e.source order by max(e.occurred_at) desc;
end $$;

revoke all on function public.set_company_creation_access(uuid,boolean,text),public.set_company_suspension(uuid,boolean,text),
  public.request_user_status_change(uuid,boolean,text),public.super_admin_overview(),public.super_admin_users(),public.super_admin_companies(),
  public.super_admin_growth(integer),public.super_admin_audit_events(timestamptz,uuid,integer),public.super_admin_activity_events(timestamptz)
  from public,anon;
grant execute on function public.set_company_creation_access(uuid,boolean,text),public.set_company_suspension(uuid,boolean,text),
  public.request_user_status_change(uuid,boolean,text),public.super_admin_overview(),public.super_admin_users(),public.super_admin_companies(),
  public.super_admin_growth(integer),public.super_admin_audit_events(timestamptz,uuid,integer),public.super_admin_activity_events(timestamptz)
  to authenticated;
revoke all on function public.complete_user_status_change(uuid,uuid,boolean,text),public.record_platform_activity(text,text,uuid)
  from public,anon,authenticated;
grant execute on function public.complete_user_status_change(uuid,uuid,boolean,text),public.record_platform_activity(text,text,uuid)
  to service_role;
grant execute on function public.record_platform_activity(text,text,uuid) to authenticated;

commit;
