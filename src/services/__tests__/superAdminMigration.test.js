const fs = require('fs');
const path = require('path');

const migration = fs.readFileSync(path.join(process.cwd(), 'supabase/migrations/0010_super_admin_control_center.sql'), 'utf8');
const scanner = fs.readFileSync(path.join(process.cwd(), 'supabase/functions/scan-card/index.ts'), 'utf8');

describe('Super Admin migration security boundary', () => {
  it('keeps the three-module structure and adds no Platform Admin role', () => {
    expect(migration).toMatch(/platform_admins/); // legacy table remains the Super Admin allowlist
    expect(migration).not.toMatch(/role\s*=\s*'platform_admin'|role in \([^)]*platform_admin/i);
    expect(migration).toContain("actor_role in ('super_admin','company_admin','system')");
  });

  it('adds restrictive active-account guards without dropping owner/shared policies', () => {
    const guarded = ['contacts', 'contact_phones', 'contact_emails', 'contact_addresses', 'categories',
      'contact_categories', 'events', 'event_contacts', 'interactions', 'reminders'];
    for (const table of guarded) expect(migration).toContain(`'${table}'`);
    expect(migration).toContain("p:=t||'_active_account_guard'");
    expect(migration).toMatch(/as restrictive for all to authenticated using \(public\.is_platform_user_active\(\)\)/i);
    expect(migration).toContain('cards_active_account_guard');
    expect(migration).not.toMatch(/drop policy if exists (contacts|contact_phones|contact_emails|contact_addresses|categories|contact_categories|events|event_contacts|interactions|reminders)_(select|insert|update|delete)/i);
  });

  it('uses reason-coded append-only audit fields and composite keyset pagination', () => {
    expect(migration).toContain('platform_audit_immutable');
    expect(migration).toContain('Select an approved administrative reason.');
    expect(migration).toMatch(/\(a\.occurred_at,a\.event_id\)<\(p_before_at,p_before_id\)/);
    expect(migration).not.toMatch(/metadata\s+jsonb/i);
  });

  it('does not permit company creation without Super Admin authorization', () => {
    expect(migration).toContain('company_creation_authorizations');
    expect(migration).toContain('can_create_organization');
    expect(migration).toContain('delete from public.company_creation_authorizations where user_id=v_user');
    expect(migration).toContain("'company_created'");
  });

  it('makes scan-card check current account status before sending image to Gemini', () => {
    const statusCheck = scanner.indexOf('/rest/v1/rpc/is_platform_user_active');
    const geminiCall = scanner.indexOf('const result = await fetchGeminiWith503Retry(');
    expect(statusCheck).toBeGreaterThan(-1);
    expect(geminiCall).toBeGreaterThan(statusCheck);
    expect(scanner).toContain("code: 'account_suspended'");
  });
});
