import { requireSupabase } from '@/lib/supabase';

/** Platform-wide capabilities are reserved for the Super Admin allowlist. */
export type SuspensionReason =
  | 'policy_violation'
  | 'security_risk'
  | 'billing_review'
  | 'legal_request'
  | 'user_requested'
  | 'other';

export interface AdminOverview {
  users: number;
  activeUsers: number;
  suspendedUsers: number;
  companies: number;
  activeCompanies: number;
  suspendedCompanies: number;
  newUsers30d: number;
  usersSignedIn30d: number;
  ocrSuccess30d: number;
  ocrFailure30d: number;
  syncFailure30d: number;
}

export interface AdminMonth {
  month: string;
  newUsers: number;
  newCompanies: number;
}

export interface AdminCompany {
  orgId: string;
  name: string;
  createdAt: string;
  status: 'active' | 'suspended';
  suspensionReason: SuspensionReason | null;
  admins: number;
  members: number;
  sharedContacts: number;
}

export interface AdminUser {
  userId: string;
  email: string;
  fullName: string | null;
  company: string | null;
  companyRole: 'admin' | 'member' | null;
  createdAt: string;
  lastSignInAt: string | null;
  status: 'active' | 'suspended';
  suspensionReason: SuspensionReason | null;
  authSyncState: 'in_sync' | 'pending_suspend' | 'pending_reactivate' | 'reconciliation_failed';
  pendingDesiredState: 'active' | 'suspended' | null;
  canCreateCompany: boolean;
  isSuperAdmin: boolean;
}

export interface AdminAuditEvent {
  event_id: string;
  operation_id: string | null;
  actor_id: string | null;
  actor_role: 'super_admin' | 'company_admin' | 'system';
  action: string;
  target_type: 'user' | 'company' | 'service';
  target_id: string | null;
  occurred_at: string;
  reason_code: SuspensionReason | null;
  outcome: 'succeeded' | 'failed' | 'pending';
}

export interface AdminActivity {
  event_type: string;
  source: string;
  event_count: number;
  last_occurred_at: string;
}

const n = (v: unknown) => Number(v ?? 0);

function friendly(error: { message?: string; code?: string }): Error {
  if (['PGRST202', '42883'].includes(error.code ?? '') || /could not find the function/i.test(error.message ?? '')) {
    return new Error('The Super Admin update (migration 0010) is not installed in this Supabase project yet.');
  }
  if (error.code === '42501' || /super admin only/i.test(error.message ?? '')) return new Error('This account is not authorized for that action.');
  return new Error(error.message ?? 'Could not complete the Super Admin request.');
}

async function rpc<T>(fn: string, args?: Record<string, unknown>): Promise<T[]> {
  const { data, error } = await requireSupabase().rpc(fn, args);
  if (error) throw friendly(error);
  return (data ?? []) as T[];
}

export async function isSuperAdmin(): Promise<boolean> {
  try {
    const { data, error } = await requireSupabase().rpc('am_i_super_admin');
    return !error && data === true;
  } catch {
    return false;
  }
}

export async function canCreateOrganization(): Promise<boolean> {
  try {
    const { data, error } = await requireSupabase().rpc('can_create_organization');
    return !error && data === true;
  } catch {
    return false;
  }
}

export async function getAdminOverview(): Promise<AdminOverview> {
  const [r] = await rpc<Record<string, unknown>>('super_admin_overview');
  return {
    users: n(r?.total_users), activeUsers: n(r?.active_users), suspendedUsers: n(r?.suspended_users),
    companies: n(r?.total_companies), activeCompanies: n(r?.active_companies), suspendedCompanies: n(r?.suspended_companies),
    newUsers30d: n(r?.new_users_30d), usersSignedIn30d: n(r?.users_signed_in_30d),
    ocrSuccess30d: n(r?.ocr_success_30d), ocrFailure30d: n(r?.ocr_failure_30d), syncFailure30d: n(r?.sync_failure_30d),
  };
}

export async function getAdminGrowth(months = 6): Promise<AdminMonth[]> {
  const rows = await rpc<Record<string, unknown>>('super_admin_growth', { p_months: months });
  return rows.map((r) => ({ month: String(r.month), newUsers: n(r.new_users), newCompanies: n(r.new_companies) }));
}

export async function getAdminCompanies(): Promise<AdminCompany[]> {
  const rows = await rpc<Record<string, unknown>>('super_admin_companies');
  return rows.map((r) => ({
    orgId: String(r.org_id), name: String(r.name), createdAt: String(r.created_at),
    status: (r.status as AdminCompany['status']) ?? 'active',
    suspensionReason: (r.suspension_reason_code as SuspensionReason | null) ?? null,
    admins: n(r.admins), members: n(r.members), sharedContacts: n(r.shared_contacts),
  }));
}

export async function getAdminUsers(): Promise<AdminUser[]> {
  const rows = await rpc<Record<string, unknown>>('super_admin_users');
  return rows.map((r) => ({
    userId: String(r.user_id), email: String(r.email ?? ''), fullName: (r.full_name as string | null) ?? null,
    company: (r.company as string | null) ?? null,
    companyRole: (r.company_role as AdminUser['companyRole']) ?? null,
    createdAt: String(r.created_at), lastSignInAt: (r.last_sign_in_at as string | null) ?? null,
    status: (r.status as AdminUser['status']) ?? 'active',
    suspensionReason: (r.suspension_reason_code as SuspensionReason | null) ?? null,
    authSyncState: (r.auth_sync_state as AdminUser['authSyncState']) ?? 'in_sync',
    pendingDesiredState: (r.pending_desired_state as AdminUser['pendingDesiredState']) ?? null,
    canCreateCompany: r.can_create_company === true, isSuperAdmin: r.is_super_admin === true,
  }));
}

export async function getAdminAuditEvents(before?: Pick<AdminAuditEvent, 'occurred_at' | 'event_id'>): Promise<AdminAuditEvent[]> {
  return rpc<AdminAuditEvent>('super_admin_audit_events', {
    p_before_at: before?.occurred_at ?? null,
    p_before_id: before?.event_id ?? null,
    p_limit: 50,
  });
}

export async function getAdminActivity(): Promise<AdminActivity[]> {
  const rows = await rpc<AdminActivity>('super_admin_activity_events');
  return rows.map((r) => ({ ...r, event_count: n(r.event_count) }));
}

export async function setCompanyCreationAccess(userId: string, enabled: boolean, reason: SuspensionReason): Promise<void> {
  const { error } = await requireSupabase().rpc('set_company_creation_access', {
    p_user_id: userId, p_enabled: enabled, p_reason_code: reason,
  });
  if (error) throw friendly(error);
}

export async function setCompanySuspension(orgId: string, suspend: boolean, reason: SuspensionReason): Promise<void> {
  const { error } = await requireSupabase().rpc('set_company_suspension', {
    p_org_id: orgId, p_suspend: suspend, p_reason_code: reason,
  });
  if (error) throw friendly(error);
}

// ── Companies (0011) ──────────────────────────────────────────────────

export interface AdminCompanyRow extends AdminCompany {
  creatorId: string | null;
  creatorName: string | null;
  creatorEmail: string | null;
  adminNames: string | null;
}

export interface AdminCompanyMember {
  userId: string;
  displayName: string;
  email: string;
  role: 'admin' | 'member';
  joinedAt: string;
  sharedContacts: number;
  accessState: 'active' | 'suspended';
}

function friendly11(error: { message?: string; code?: string }): Error {
  if (['PGRST202', '42883'].includes(error.code ?? '') || /could not find the function/i.test(error.message ?? '')) {
    return new Error('The company tools update (migration 0011) is not installed in Supabase yet.');
  }
  return friendly(error);
}

async function rpc11<T>(fn: string, args?: Record<string, unknown>): Promise<T[]> {
  const { data, error } = await requireSupabase().rpc(fn, args);
  if (error) throw friendly11(error);
  return (data ?? []) as T[];
}

export async function getCompanyList(): Promise<AdminCompanyRow[]> {
  const rows = await rpc11<Record<string, unknown>>('super_admin_company_list');
  return rows.map((r) => ({
    orgId: String(r.org_id), name: String(r.name), createdAt: String(r.created_at),
    status: (r.status as AdminCompany['status']) ?? 'active',
    suspensionReason: (r.suspension_reason_code as SuspensionReason | null) ?? null,
    admins: 0, members: n(r.members), sharedContacts: n(r.shared_contacts),
    creatorId: (r.creator_id as string | null) ?? null,
    creatorName: (r.creator_name as string | null) ?? null,
    creatorEmail: (r.creator_email as string | null) ?? null,
    adminNames: (r.admin_names as string | null) ?? null,
  }));
}

export async function getCompanyMembers(orgId: string): Promise<AdminCompanyMember[]> {
  const rows = await rpc11<Record<string, unknown>>('super_admin_company_members', { p_org: orgId });
  return rows.map((r) => ({
    userId: String(r.user_id), displayName: String(r.display_name ?? ''), email: String(r.email ?? ''),
    role: (r.role as AdminCompanyMember['role']) ?? 'member', joinedAt: String(r.joined_at),
    sharedContacts: n(r.shared_contacts), accessState: (r.access_state as AdminCompanyMember['accessState']) ?? 'active',
  }));
}

export async function removeCompanyMember(orgId: string, userId: string): Promise<void> {
  await rpc11('super_admin_remove_member', { p_org: orgId, p_user: userId });
}

export async function setCompanyMemberRole(orgId: string, userId: string, role: 'admin' | 'member'): Promise<void> {
  await rpc11('super_admin_set_member_role', { p_org: orgId, p_user: userId, p_role: role });
}

export async function renameCompany(orgId: string, name: string): Promise<void> {
  await rpc11('super_admin_rename_company', { p_org: orgId, p_name: name });
}

// ── Audit feed (0011): names, emails, company and time ────────────────

export interface AuditEntry {
  eventId: string;
  occurredAt: string;
  action: string;
  outcome: 'succeeded' | 'failed' | 'pending';
  actorRole: 'super_admin' | 'company_admin' | 'member' | 'system';
  actorName: string | null;
  actorEmail: string | null;
  targetType: 'user' | 'company' | 'service';
  targetName: string | null;
  targetEmail: string | null;
  companyId: string | null;
  companyName: string | null;
  reasonCode: SuspensionReason | null;
}

export async function getAuditFeed(before?: Pick<AuditEntry, 'occurredAt' | 'eventId'>): Promise<AuditEntry[]> {
  const rows = await rpc11<Record<string, unknown>>('super_admin_audit_feed', {
    p_before_at: before?.occurredAt ?? null, p_before_id: before?.eventId ?? null, p_limit: 50,
  });
  return rows.map((r) => ({
    eventId: String(r.event_id), occurredAt: String(r.occurred_at), action: String(r.action),
    outcome: (r.outcome as AuditEntry['outcome']) ?? 'succeeded',
    actorRole: (r.actor_role as AuditEntry['actorRole']) ?? 'system',
    actorName: (r.actor_name as string | null) ?? null, actorEmail: (r.actor_email as string | null) ?? null,
    targetType: (r.target_type as AuditEntry['targetType']) ?? 'service',
    targetName: (r.target_name as string | null) ?? null, targetEmail: (r.target_email as string | null) ?? null,
    companyId: (r.company_id as string | null) ?? null, companyName: (r.company_name as string | null) ?? null,
    reasonCode: (r.reason_code as SuspensionReason | null) ?? null,
  }));
}

/** Plain-language description of an audit event, e.g. "Priya joined SFM". */
export function describeAudit(e: AuditEntry): string {
  const who = e.actorRole === 'system' ? 'System' : e.actorName ?? e.actorEmail ?? 'Someone';
  const target = e.targetName ?? e.targetEmail ?? 'an account';
  const company = e.companyName ?? 'a company';
  switch (e.action) {
    case 'company_created': return `${who} created ${company}`;
    case 'company_renamed': return `${who} renamed a company to ${company}`;
    case 'company_suspended': return `${who} suspended ${company}`;
    case 'company_reactivated': return `${who} reactivated ${company}`;
    case 'member_joined': return `${target} joined ${company}`;
    case 'member_left': return `${target} left ${company}`;
    case 'member_removed': return `${who} removed ${target} from ${company}`;
    case 'member_role_changed': return `${who} changed ${target}'s role in ${company}`;
    case 'invite_created': return `${who} created an invite code for ${company}`;
    case 'invite_revoked': return `${who} revoked an invite code for ${company}`;
    case 'company_creation_authorized': return `${who} made ${target} a manager (can create a company)`;
    case 'company_creation_authorization_revoked': return `${who} removed ${target}'s manager access`;
    case 'user_suspend_requested': return `${who} suspended ${target}`;
    case 'user_reactivate_requested': return `${who} reactivated ${target}`;
    case 'user_auth_reconcile_succeeded': return `Sign-in block updated for ${target}`;
    case 'user_auth_reconcile_failed': return `Sign-in block FAILED for ${target}`;
    default: return e.action.replaceAll('_', ' ');
  }
}

/** Groups for the audit filter chips. */
export function auditCategory(action: string): 'companies' | 'members' | 'users' | 'system' {
  if (action.startsWith('member_') || action.startsWith('invite_')) return 'members';
  if (action.startsWith('company_creation_') || action.startsWith('user_')) return 'users';
  if (action.startsWith('company_')) return 'companies';
  return 'system';
}

/** Auth ban/unban is performed only by the server Edge Function; this client has no service-role key. */
export async function setUserSuspension(userId: string, suspend: boolean, reason: SuspensionReason): Promise<void> {
  const { data, error } = await requireSupabase().functions.invoke('admin-user-status', {
    body: { userId, suspend, reasonCode: reason },
  });
  if (error) throw friendly({ message: error.message });
  if (data?.success !== true) throw new Error(data?.error ?? 'The account status could not be confirmed.');
}
