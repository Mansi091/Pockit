const mockRpc = jest.fn();
const mockInvoke = jest.fn();

jest.mock('@/lib/supabase', () => ({
  requireSupabase: () => ({ rpc: mockRpc, functions: { invoke: mockInvoke } }),
}));

import {
  getAdminOverview, getAdminUsers, getAdminAuditEvents, setCompanySuspension, setUserSuspension,
} from '@/services/superAdminService';

describe('Super Admin service mappings and guarded actions', () => {
  beforeEach(() => { mockRpc.mockReset(); mockInvoke.mockReset(); });

  it('maps the database overview without including private contact data', async () => {
    mockRpc.mockResolvedValue({ data: [{ total_users: 12, active_users: 10, suspended_users: 2, total_companies: 3,
      active_companies: 2, suspended_companies: 1, new_users_30d: 4, users_signed_in_30d: 8, ocr_success_30d: 5,
      ocr_failure_30d: 2, sync_failure_30d: 1 }], error: null });
    await expect(getAdminOverview()).resolves.toEqual({ users: 12, activeUsers: 10, suspendedUsers: 2,
      companies: 3, activeCompanies: 2, suspendedCompanies: 1, newUsers30d: 4, usersSignedIn30d: 8,
      ocrSuccess30d: 5, ocrFailure30d: 2, syncFailure30d: 1 });
    expect(mockRpc).toHaveBeenCalledWith('super_admin_overview', undefined);
  });

  it('maps user statuses and company-creation capability without contact fields', async () => {
    mockRpc.mockResolvedValue({ data: [{ user_id: 'user-id', email: 'person@example.test', full_name: 'Person',
      company: 'Acme', company_role: 'admin', created_at: '2026-01-01', last_sign_in_at: null, status: 'suspended',
      suspension_reason_code: 'security_risk', can_create_company: true, is_super_admin: false }], error: null });
    const users = await getAdminUsers();
    expect(users[0]).toMatchObject({ userId: 'user-id', companyRole: 'admin', status: 'suspended',
      suspensionReason: 'security_risk', canCreateCompany: true, isSuperAdmin: false });
    expect(users[0]).not.toHaveProperty('contacts');
    expect(mockRpc).toHaveBeenCalledWith('super_admin_users', undefined);
  });

  it('uses the composite audit cursor to avoid skipping same-time events', async () => {
    mockRpc.mockResolvedValue({ data: [], error: null });
    await getAdminAuditEvents({ occurred_at: '2026-11-01T10:00:00Z', event_id: 'event-id' });
    expect(mockRpc).toHaveBeenCalledWith('super_admin_audit_events', {
      p_before_at: '2026-11-01T10:00:00Z', p_before_id: 'event-id', p_limit: 50,
    });
  });

  it('sends company suspension through the audited database RPC with a reason', async () => {
    mockRpc.mockResolvedValue({ data: null, error: null });
    await setCompanySuspension('company-id', true, 'policy_violation');
    expect(mockRpc).toHaveBeenCalledWith('set_company_suspension', {
      p_org_id: 'company-id', p_suspend: true, p_reason_code: 'policy_violation',
    });
  });

  it('sends user suspension only to the server Edge Function', async () => {
    mockInvoke.mockResolvedValue({ data: { success: true, status: 'suspended' }, error: null });
    await setUserSuspension('user-id', true, 'security_risk');
    expect(mockInvoke).toHaveBeenCalledWith('admin-user-status', {
      body: { userId: 'user-id', suspend: true, reasonCode: 'security_risk' },
    });
  });

  it('does not treat a partial Auth failure as success', async () => {
    mockInvoke.mockResolvedValue({ data: { success: false, error: 'Auth reconciliation failed' }, error: null });
    await expect(setUserSuspension('user-id', false, 'other')).rejects.toThrow('Auth reconciliation failed');
  });
});

