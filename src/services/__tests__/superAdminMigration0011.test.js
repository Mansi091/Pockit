const fs = require('fs');
const path = require('path');

describe('migration 0011 safety rules', () => {
  const sql = fs.readFileSync(path.join(process.cwd(), 'supabase/migrations/0011_super_admin_companies_audit.sql'), 'utf8');

  it('runs as one all-or-nothing transaction', () => {
    expect(sql.trimStart().startsWith('--')).toBe(true);
    expect(sql).toMatch(/\nbegin;/);
    expect(sql.trimEnd().endsWith('commit;')).toBe(true);
  });

  it('Super Admin may read ONLY contacts shared with a company, read-only', () => {
    const policy = sql.slice(sql.indexOf('create policy contacts_select_super_admin'), sql.indexOf('do $$', sql.indexOf('create policy contacts_select_super_admin')));
    expect(policy).toMatch(/for select to authenticated/);
    expect(policy).toMatch(/shared_with_org/);
    expect(policy).toMatch(/am_i_super_admin\(\)/);
    expect(sql).not.toMatch(/for (insert|update|delete|all) to authenticated[^;]*super_admin/i);
  });

  it('does not add any way to edit or delete audit entries', () => {
    expect(sql).not.toMatch(/drop trigger if exists platform_audit_immutable/);
    expect(sql).not.toMatch(/(update|delete from) public\.platform_audit_log/i);
  });

  it('every Super Admin tool checks the caller first', () => {
    for (const fn of ['super_admin_company_list', 'super_admin_company_members', 'super_admin_remove_member',
      'super_admin_set_member_role', 'super_admin_rename_company', 'super_admin_audit_feed']) {
      const start = sql.indexOf(`function public.${fn}(`);
      expect(start).toBeGreaterThan(-1);
      const body = sql.slice(start, sql.indexOf('end $$;', start));
      expect(body).toMatch(/perform public\._require_super_admin\(\);/);
    }
  });

  it('team changes are recorded but never block the action', () => {
    expect(sql).toMatch(/create trigger audit_membership_change after insert or delete or update of role on public\.organization_members/);
    expect(sql).toMatch(/exception when others then\s+raise warning/);
  });
});
