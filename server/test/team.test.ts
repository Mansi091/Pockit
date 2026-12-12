/** Company, team and Super Admin on the self-hosted API. Real PostgreSQL, existing SQL functions. */
import { after, before, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { setup, SKIP, type TestEnv } from './helpers.js';

describe('company, team and Super Admin', { skip: SKIP }, () => {
  let t: TestEnv;
  before(async () => {
    t = await setup();
  });
  after(async () => t?.close());

  const auth = (token: string) => ({ authorization: `Bearer ${token}` });
  const rpc = (token: string, fn: string, args?: Record<string, unknown>) =>
    t.app.inject({ method: 'POST', url: `/rpc/${fn}`, headers: auth(token), payload: args ?? {} });
  const get = (token: string, url: string) => t.app.inject({ method: 'GET', url, headers: auth(token) });
  const shared = (token: string, memberIds: string[]) =>
    t.app.inject({ method: 'POST', url: '/team/shared-contacts', headers: auth(token), payload: { memberIds } });

  async function superAdmin() {
    const u = await t.newUser();
    await t.owner('insert into public.platform_admins (user_id) values ($1)', [u.id]);
    return u;
  }

  /** A contact saved through the normal sync API, with one phone and one email. */
  async function saveContact(token: string, name: string, sharedWithOrg: boolean) {
    const now = new Date().toISOString();
    const id = randomUUID();
    const push = (table: string, row: Record<string, unknown>) =>
      t.app.inject({ method: 'POST', url: `/sync/${table}`, headers: auth(token), payload: { rows: [{ created_at: now, updated_at: now, ...row }] } });
    assert.equal((await push('contacts', { id, person_name: name, company_name: 'Acme', shared_with_org: sharedWithOrg })).statusCode, 200);
    assert.equal((await push('contact_phones', { id: randomUUID(), contact_id: id, label: 'mobile', national_number: '9876543210', e164: '+919876543210', position: 0 })).statusCode, 200);
    assert.equal((await push('contact_emails', { id: randomUUID(), contact_id: id, address: `${name.toLowerCase()}@acme.test`, position: 0 })).statusCode, 200);
    return id;
  }

  it('only listed actions with valid arguments can be called', async () => {
    const a = await t.newUser();
    assert.equal((await rpc(a.token, '_leave_org')).statusCode, 404, 'internal helper not reachable');
    assert.equal((await rpc(a.token, 'complete_user_status_change')).statusCode, 404, 'server-only function not reachable');
    assert.equal((await rpc(a.token, 'constructor')).statusCode, 404);
    assert.equal((await rpc(a.token, 'create_org_invite', { p_role: 'member', p_org: randomUUID() })).statusCode, 400, 'unknown argument');
    assert.equal((await rpc(a.token, 'set_org_member_role', { p_user: 'x', p_role: 'admin' })).statusCode, 400, 'bad uuid');
    assert.equal((await t.app.inject({ method: 'POST', url: '/rpc/am_i_super_admin', payload: {} })).statusCode, 401, 'needs sign-in');
  });

  it('normal users are not Super Admin and cannot create a company', async () => {
    const a = await t.newUser();
    const me = await rpc(a.token, 'am_i_super_admin');
    assert.equal(me.statusCode, 200);
    assert.equal(me.json(), false, 'single values come back plain, like supabase.rpc');
    assert.equal((await rpc(a.token, 'can_create_organization')).json(), false);
    assert.ok((await rpc(a.token, 'create_organization', { p_name: 'Nope Ltd', p_display_name: 'Me' })).statusCode >= 400);
    assert.equal((await rpc(a.token, 'super_admin_overview')).statusCode, 403);
    assert.equal((await rpc(a.token, 'super_admin_company_list')).statusCode, 403);
  });

  it('full company flow: access → create → invite → join → shared contacts only', async () => {
    const boss = await superAdmin();
    const ceo = await t.newUser();
    const staff = await t.newUser();
    const outsider = await t.newUser();

    // Super Admin lets the CEO create a company.
    assert.equal((await rpc(boss.token, 'am_i_super_admin')).json(), true);
    const grant = await rpc(boss.token, 'set_company_creation_access', { p_user_id: ceo.id, p_enabled: true, p_reason_code: 'other' });
    assert.equal(grant.statusCode, 200, grant.body);
    assert.equal((await rpc(ceo.token, 'can_create_organization')).json(), true);

    const created = await rpc(ceo.token, 'create_organization', { p_name: 'Test Co', p_display_name: 'The CEO' });
    assert.equal(created.statusCode, 200, created.body);
    const ceoOrg = (await get(ceo.token, '/org/me')).json();
    assert.equal(ceoOrg.role, 'admin');
    assert.equal(ceoOrg.org_name, 'Test Co');

    // Invite code: the admin can see it again later; members can't.
    const invite = await rpc(ceo.token, 'create_org_invite', { p_role: 'member' });
    assert.equal(invite.statusCode, 200, invite.body);
    const active = (await get(ceo.token, `/org/invite?org=${ceoOrg.org_id}`)).json();
    assert.match(active.code, /^[A-Z0-9]{8}$/);

    assert.equal((await rpc(staff.token, 'join_organization', { p_code: 'ZZZZZZZZ', p_display_name: 'Staff' })).statusCode, 400, 'wrong code refused');
    const joined = await rpc(staff.token, 'join_organization', { p_code: active.code, p_display_name: 'Staff' });
    assert.equal(joined.statusCode, 200, joined.body);
    assert.equal((await get(staff.token, '/org/me')).json().role, 'member');
    assert.equal((await get(staff.token, `/org/invite?org=${ceoOrg.org_id}`)).json(), null, 'members never see invite codes');
    assert.equal((await get(outsider.token, '/org/me')).json(), null);

    // Staff saves one shared and one private contact.
    const sharedId = await saveContact(staff.token, 'Shared', true);
    const privateId = await saveContact(staff.token, 'Private', false);

    const seen = await shared(ceo.token, [staff.id]);
    assert.equal(seen.statusCode, 200, seen.body);
    const list = seen.json();
    assert.deepEqual(list.map((c: { id: string }) => c.id), [sharedId], 'CEO sees the shared contact only');
    assert.equal(list[0].phones[0].e164, '+919876543210');
    assert.deepEqual(list[0].emails, ['shared@acme.test']);
    assert.ok(!JSON.stringify(list).includes(privateId));

    assert.deepEqual((await shared(outsider.token, [staff.id])).json(), [], 'other people see nothing');

    // Counts for the CEO; nothing for a member.
    const stats = (await rpc(ceo.token, 'org_member_stats')).json();
    assert.equal(stats.length, 2);
    assert.equal(stats.find((s: { user_id: string }) => s.user_id === staff.id).shared_contacts, '1');
    assert.deepEqual((await rpc(staff.token, 'org_member_stats')).json(), []);

    // Members can't change roles.
    assert.ok((await rpc(staff.token, 'set_org_member_role', { p_user: ceo.id, p_role: 'member' })).statusCode >= 400);

    // Super Admin: company pages and the company's shared contacts.
    const companies = (await rpc(boss.token, 'super_admin_company_list')).json();
    assert.ok(companies.some((c: { name?: string; org_name?: string }) => (c.name ?? c.org_name) === 'Test Co'));
    const members = await rpc(boss.token, 'super_admin_company_members', { p_org: ceoOrg.org_id });
    assert.equal(members.statusCode, 200, members.body);
    assert.equal(members.json().length, 2);
    assert.deepEqual((await shared(boss.token, [staff.id])).json().map((c: { id: string }) => c.id), [sharedId], 'Super Admin: shared only, never private');
    for (const fn of ['super_admin_overview', 'super_admin_users', 'super_admin_audit_feed', 'super_admin_activity_events']) {
      const r = await rpc(boss.token, fn);
      assert.equal(r.statusCode, 200, `${fn}: ${r.body}`);
    }
    assert.equal((await rpc(boss.token, 'super_admin_growth', { p_months: 6 })).statusCode, 200);

    // Leaving the company un-shares the member's contacts.
    assert.equal((await rpc(staff.token, 'leave_organization')).statusCode, 200);
    assert.deepEqual((await shared(ceo.token, [staff.id])).json(), []);
  });

  it('activity: a user can only record their own sync events', async () => {
    const a = await t.newUser();
    const b = await t.newUser();
    assert.equal((await rpc(a.token, 'record_platform_activity', { p_event: 'sync_succeeded', p_source: 'app_sync', p_actor_id: a.id })).statusCode, 200);
    assert.equal((await rpc(a.token, 'record_platform_activity', { p_event: 'sync_succeeded', p_source: 'app_sync', p_actor_id: b.id })).statusCode, 403);
    assert.equal((await rpc(a.token, 'record_platform_activity', { p_event: 'ocr_succeeded', p_source: 'scan-card' })).statusCode, 403);
  });

  it('delete account removes the user, their contacts and their photo files', async () => {
    const a = await t.newUser();
    const id = await saveContact(a.token, 'Gone', false);
    const folder = join(t.uploads, 'cards', a.id);
    mkdirSync(folder, { recursive: true });
    writeFileSync(join(folder, `${id}.jpg`), Buffer.from([0xff, 0xd8, 0xff, 0xe0, 1, 2, 3]));

    const del = await t.app.inject({ method: 'POST', url: '/me/delete-account', headers: auth(a.token) });
    assert.equal(del.statusCode, 200, del.body);
    assert.equal((await t.owner('select count(*)::int as n from auth.users where id = $1', [a.id])).rows[0]!.n, 0);
    assert.equal((await t.owner('select count(*)::int as n from public.contacts where user_id = $1', [a.id])).rows[0]!.n, 0);
    assert.ok(!existsSync(folder), 'photo files removed');

    // Signing in again with the same login starts a fresh, empty account.
    const again = (await get(a.token, '/me')).json();
    assert.notEqual(again.id, a.id);
  });
});
