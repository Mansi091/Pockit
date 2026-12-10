-- EMERGENCY UNDO for 0011 (Super Admin company tools + team audit trail).
-- Removes the new triggers, functions and Super Admin read policies.
-- Keeps every audit entry already recorded (the audit log is append-only).
begin;

drop trigger if exists audit_membership_change on public.organization_members;
drop trigger if exists audit_company_rename on public.organizations;
drop trigger if exists audit_invite_change on public.organization_invites;

drop policy if exists contacts_select_super_admin on public.contacts;
drop policy if exists contact_phones_select_super_admin on public.contact_phones;
drop policy if exists contact_emails_select_super_admin on public.contact_emails;
drop policy if exists contact_addresses_select_super_admin on public.contact_addresses;
drop policy if exists contact_categories_select_super_admin on public.contact_categories;
drop policy if exists event_contacts_select_super_admin on public.event_contacts;
drop policy if exists categories_select_super_admin on public.categories;
drop policy if exists events_select_super_admin on public.events;

drop function if exists public.super_admin_company_list();
drop function if exists public.super_admin_company_members(uuid);
drop function if exists public.super_admin_remove_member(uuid, uuid);
drop function if exists public.super_admin_set_member_role(uuid, uuid, text);
drop function if exists public.super_admin_rename_company(uuid, text);
drop function if exists public.super_admin_audit_feed(timestamptz, uuid, integer);
drop function if exists public._audit_membership_change();
drop function if exists public._audit_company_rename();
drop function if exists public._audit_invite_change();
drop function if exists public._audit_team_event(text, text, uuid, uuid);
drop function if exists public._is_company_member(uuid);

commit;
