jest.mock('@/lib/supabase', () => ({ requireSupabase: jest.fn() }));

import { auditCategory, describeAudit, type AuditEntry } from '@/services/superAdminService';

const entry = (over: Partial<AuditEntry>): AuditEntry => ({
  eventId: 'e1', occurredAt: '2026-12-10T05:00:00Z', action: 'member_joined', outcome: 'succeeded',
  actorRole: 'member', actorName: 'Priya', actorEmail: 'priya@x.com', targetType: 'user',
  targetName: 'Priya', targetEmail: 'priya@x.com', companyId: 'c1', companyName: 'SFM', reasonCode: null,
  ...over,
});

describe('audit wording', () => {
  it('reads like a sentence', () => {
    expect(describeAudit(entry({}))).toBe('Priya joined SFM');
    expect(describeAudit(entry({ action: 'member_removed', actorName: 'Admin', targetName: 'Amit' }))).toBe('Admin removed Amit from SFM');
    expect(describeAudit(entry({ action: 'company_created', actorName: 'Rohan' }))).toBe('Rohan created SFM');
    expect(describeAudit(entry({ action: 'company_creation_authorized', actorName: 'Admin', targetName: 'Rohan' }))).toBe(
      'Admin made Rohan a manager (can create a company)',
    );
    expect(describeAudit(entry({ action: 'user_auth_reconcile_failed', actorRole: 'system', targetName: 'Amit' }))).toBe('Sign-in block FAILED for Amit');
  });

  it('groups actions for the filter chips', () => {
    expect(auditCategory('member_joined')).toBe('members');
    expect(auditCategory('invite_created')).toBe('members');
    expect(auditCategory('company_created')).toBe('companies');
    expect(auditCategory('company_creation_authorized')).toBe('users');
    expect(auditCategory('user_suspend_requested')).toBe('users');
    expect(auditCategory('service_ocr_failed')).toBe('system');
  });
});
