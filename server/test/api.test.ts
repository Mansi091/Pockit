/**
 * End-to-end tests against a REAL PostgreSQL 17 database with all migrations.
 *
 *   TEST_OWNER_URL=postgres://postgres@localhost:55432/pockit_api_test \
 *   TEST_API_URL=postgres://pockit_api:test@localhost:55432/pockit_api_test \
 *   npm test
 *
 * Keycloak is simulated with a local signing key (same token format: RS256,
 * issuer, azp, sub, email). Skipped when the URLs are not set.
 */
import { after, before, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { exportJWK, generateKeyPair, SignJWT } from 'jose';
import pg from 'pg';
import type { FastifyInstance } from 'fastify';
import { buildApp } from '../src/app.js';
import { createDb, type Db } from '../src/db.js';
import { migrate } from '../src/migrate.js';
import { loadConfig } from '../src/config.js';

const OWNER = process.env.TEST_OWNER_URL;
const API = process.env.TEST_API_URL;
const ISSUER = 'http://keycloak.test/realms/pockit';
const CLIENT = 'pockit-app';

describe('Pockit API (real database)', { skip: !OWNER || !API ? 'set TEST_OWNER_URL and TEST_API_URL' : false }, () => {
  let app: FastifyInstance;
  let db: Db;
  let sign: (claims: Record<string, unknown>, opts?: { key?: CryptoKey; iss?: string }) => Promise<string>;
  let otherKey: CryptoKey;

  before(async () => {
    await migrate(OWNER!, () => {});
    const { publicKey, privateKey } = await generateKeyPair('RS256', { extractable: true });
    ({ privateKey: otherKey } = await generateKeyPair('RS256'));
    const jwk = { ...(await exportJWK(publicKey)), kid: 'test', alg: 'RS256', use: 'sig' };
    sign = (claims, opts = {}) =>
      new SignJWT({ azp: CLIENT, typ: 'Bearer', ...claims })
        .setProtectedHeader({ alg: 'RS256', kid: 'test' })
        .setIssuer(opts.iss ?? ISSUER)
        .setIssuedAt()
        .setExpirationTime('5m')
        .sign(opts.key ?? privateKey);
    const config = loadConfig({
      NODE_ENV: 'test',
      DATABASE_URL: API!,
      KEYCLOAK_ISSUER: ISSUER,
      KEYCLOAK_CLIENT_IDS: CLIENT,
      KEYCLOAK_JWKS_JSON: JSON.stringify({ keys: [jwk] }),
      ALLOWED_ORIGINS: 'https://pockit.example.com',
      UPLOADS_DIR: 'unused-in-these-tests',
      FILES_SIGNING_SECRET: 'test-secret-test-secret-test-secret-42',
    });
    db = createDb(config.databaseUrl);
    app = await buildApp(config, db);
  });

  after(async () => {
    await app?.close();
    await db?.close();
  });

  const user = () => ({ sub: randomUUID(), email: `${randomUUID().slice(0, 8)}@test.example`, email_verified: true });
  const call = async (method: 'GET' | 'POST', url: string, token?: string, payload?: unknown, headers: Record<string, string> = {}) =>
    app.inject({ method, url, payload: payload as never, headers: { ...(token ? { authorization: `Bearer ${token}` } : {}), ...headers } });

  it('refuses requests without a valid Keycloak token', async () => {
    assert.equal((await call('GET', '/me')).statusCode, 401);
    assert.equal((await call('GET', '/me', 'not-a-jwt')).statusCode, 401);
    assert.equal((await call('GET', '/me', await sign(user(), { key: otherKey }))).statusCode, 401, 'wrong signing key');
    assert.equal((await call('GET', '/me', await sign(user(), { iss: 'https://evil/realms/x' }))).statusCode, 401, 'wrong issuer');
    assert.equal((await call('GET', '/me', await sign({ ...user(), azp: 'some-other-app' }))).statusCode, 401, 'token for another client');
  });

  it('creates a Pockit user on first sign-in and keeps the same id after', async () => {
    const t = await sign(user());
    const first = (await call('GET', '/me', t)).json();
    const second = (await call('GET', '/me', t)).json();
    assert.match(first.id, /^[0-9a-f-]{36}$/);
    assert.equal(second.id, first.id);
    assert.equal(first.superAdmin, false);
    assert.equal(first.active, true);
  });

  it('links a migrated Supabase user by verified email (keeps the old UUID)', async () => {
    const oldId = randomUUID();
    const email = `migrated-${oldId.slice(0, 6)}@test.example`;
    const owner = new pg.Client({ connectionString: OWNER });
    await owner.connect();
    await owner.query('insert into auth.users (id, email) values ($1, $2)', [oldId, email]);
    await owner.end();
    const me = (await call('GET', '/me', await sign({ sub: randomUUID(), email, email_verified: true }))).json();
    assert.equal(me.id, oldId);
  });

  it('does NOT link by email when Keycloak has not verified it', async () => {
    const oldId = randomUUID();
    const email = `unverified-${oldId.slice(0, 6)}@test.example`;
    const owner = new pg.Client({ connectionString: OWNER });
    await owner.connect();
    await owner.query('insert into auth.users (id, email) values ($1, $2)', [oldId, email]);
    await owner.end();
    const me = (await call('GET', '/me', await sign({ sub: randomUUID(), email, email_verified: false }))).json();
    assert.notEqual(me.id, oldId);
  });

  it('sync: each user sees only their own rows; nobody can overwrite another user\'s row', async () => {
    const a = await sign(user());
    const b = await sign(user());
    const contactId = randomUUID();
    const now = new Date().toISOString();
    const push = await call('POST', '/sync/contacts', a, { rows: [{ id: contactId, person_name: 'Private of A', created_at: now, updated_at: now }] });
    assert.equal(push.statusCode, 200, push.body);

    const mine = (await call('GET', '/sync/contacts', a)).json().rows;
    assert.equal(mine.length, 1);
    assert.equal(mine[0].person_name, 'Private of A');
    assert.match(mine[0].server_updated_at, /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{6}Z$/);

    assert.equal((await call('GET', '/sync/contacts', b)).json().rows.length, 0, 'B must not see A');

    const steal = await call('POST', '/sync/contacts', b, { rows: [{ id: contactId, person_name: 'hacked', created_at: now, updated_at: now }] });
    assert.equal(steal.statusCode, 403);
    assert.equal((await call('GET', '/sync/contacts', a)).json().rows[0].person_name, 'Private of A');
  });

  it('sync: user_id from the client is ignored', async () => {
    const a = await sign(user());
    const b = await sign(user());
    const bId = (await call('GET', '/me', b)).json().id;
    const id = randomUUID();
    const now = new Date().toISOString();
    await call('POST', '/sync/categories', a, { rows: [{ id, user_id: bId, name: 'mine', created_at: now, updated_at: now }] });
    assert.equal((await call('GET', '/sync/categories', b)).json().rows.length, 0);
    assert.equal((await call('GET', '/sync/categories', a)).json().rows.length, 1);
  });

  it('sync: paging never skips rows written in the same instant (old Supabase bug)', async () => {
    const a = await sign(user());
    const contactId = randomUUID();
    const now = new Date().toISOString();
    await call('POST', '/sync/contacts', a, { rows: [{ id: contactId, person_name: 'Paging', created_at: now, updated_at: now }] });
    const phones = Array.from({ length: 7 }, (_, i) => ({
      id: randomUUID(), contact_id: contactId, label: 'mobile', national_number: `98765432${i}0`, raw_input: `98765432${i}0`,
      needs_review: false, position: i, created_at: now, updated_at: now,
    }));
    assert.equal((await call('POST', '/sync/contact_phones', a, { rows: phones })).statusCode, 200);

    const seen: string[] = [];
    let after = '1970-01-01T00:00:00Z';
    let afterId = '00000000-0000-0000-0000-000000000000';
    for (let page = 0; page < 10; page++) {
      const rows = (await call('GET', `/sync/contact_phones?limit=3&after=${encodeURIComponent(after)}&afterId=${afterId}`, a)).json().rows;
      rows.forEach((r: { id: string }) => seen.push(r.id));
      if (rows.length < 3) break;
      after = rows.at(-1).server_updated_at;
      afterId = rows.at(-1).id;
    }
    assert.equal(seen.length, 7);
    assert.equal(new Set(seen).size, 7);
  });

  it('rejects unknown tables and bad input', async () => {
    const a = await sign(user());
    assert.equal((await call('GET', '/sync/platform_admins', a)).statusCode, 404);
    assert.equal((await call('GET', '/sync/auth.users', a)).statusCode, 404);
    assert.equal((await call('POST', '/sync/contacts', a, { rows: [] })).statusCode, 400);
    assert.equal((await call('GET', '/sync/contacts?after=yesterday', a)).statusCode, 400);
  });

  it('CORS: only Pockit websites', async () => {
    assert.equal((await call('GET', '/health', undefined, undefined, { origin: 'https://evil.example' })).statusCode, 403);
    const ok = await call('GET', '/health', undefined, undefined, { origin: 'https://pockit.example.com' });
    assert.equal(ok.statusCode, 200);
    assert.equal(ok.headers['access-control-allow-origin'], 'https://pockit.example.com');
  });
});
