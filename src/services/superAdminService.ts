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

/** Auth ban/unban is performed only by the server Edge Function; this client has no service-role key. */
export async function setUserSuspension(userId: string, suspend: boolean, reason: SuspensionReason): Promise<void> {
  const { data, error } = await requireSupabase().functions.invoke('admin-user-status', {
    body: { userId, suspend, reasonCode: reason },
  });
  if (error) throw friendly({ message: error.message });
  if (data?.success !== true) throw new Error(data?.error ?? 'The account status could not be confirmed.');
}
