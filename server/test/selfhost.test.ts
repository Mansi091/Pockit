/**
 * Self-hosted deployment options:
 *   - KEYCLOAK_JWKS_URL: Keycloak keys fetched from an internal address, issuer still the public one
 *   - MIGRATE_UNTIL:     migrations stop at a given number (Supabase data migration)
 *   - /rpc single text values are always sent as JSON
 */
import { after, before, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { randomUUID } from 'node:crypto';
import pg from 'pg';
import { loadConfig } from '../src/config.js';
import { jwksUrlFor } from '../src/auth.js';
import { migrate, migrationFiles, parseUntil } from '../src/migrate.js';
import { OWNER, setup, SKIP, type TestEnv } from './helpers.js';

const BASE = {
  DATABASE_URL: 'postgres://u:p@localhost:5432/db',
  KEYCLOAK_ISSUER: 'https://auth.example.com/realms/pockit',
  KEYCLOAK_CLIENT_IDS: 'pockit-app',
  FILES_SIGNING_SECRET: 'x'.repeat(40),
};

describe('KEYCLOAK_JWKS_URL setting', () => {
  it('is optional; empty means "use the issuer address"', () => {
    assert.equal(loadConfig(BASE).keycloakJwksUrl, undefined);
    assert.equal(loadConfig({ ...BASE, KEYCLOAK_JWKS_URL: '' }).keycloakJwksUrl, undefined);
    assert.equal(loadConfig({ ...BASE, KEYCLOAK_JWKS_URL: '   ' }).keycloakJwksUrl, undefined);
    assert.equal(jwksUrlFor(loadConfig(BASE)), 'https://auth.example.com/realms/pockit/protocol/openid-connect/certs');
  });

  it('uses the internal address when set', () => {
    const c = loadConfig({ ...BASE, KEYCLOAK_JWKS_URL: 'http://keycloak:8080/realms/pockit/protocol/openid-connect/certs' });
    assert.equal(jwksUrlFor(c), 'http://keycloak:8080/realms/pockit/protocol/openid-connect/certs');
  });

  it('refuses values that are not http(s) addresses', () => {
    assert.throws(() => loadConfig({ ...BASE, KEYCLOAK_JWKS_URL: 'not a url' }), /KEYCLOAK_JWKS_URL/);
    assert.throws(() => loadConfig({ ...BASE, KEYCLOAK_JWKS_URL: 'file:///etc/passwd' }), /KEYCLOAK_JWKS_URL/);
  });
});

describe('internal Keycloak key lookup (real API, stand-in Keycloak)', { skip: SKIP }, () => {
  let t: TestEnv;
  let keyServer: Server;
  let keyRequests = 0;
  const PUBLIC_ISSUER = 'https://auth.pockit.example.com/realms/pockit';

  before(async () => {
    // Stand-in for http://keycloak:8080/...certs — serves the test key once setup() has made it.
    keyServer = createServer((req, res) => {
      if (req.url === '/realms/pockit/protocol/openid-connect/certs' && t) {
        keyRequests++;
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ keys: [t.jwk] }));
      } else {
        res.writeHead(404).end();
      }
    });
    await new Promise<void>((resolve) => keyServer.listen(0, '127.0.0.1', resolve));
    const { port } = keyServer.address() as AddressInfo;
    t = await setup({
      KEYCLOAK_ISSUER: PUBLIC_ISSUER,
      KEYCLOAK_JWKS_JSON: '', // switch off the fixed test key: keys must be fetched
      KEYCLOAK_JWKS_URL: `http://127.0.0.1:${port}/realms/pockit/protocol/openid-connect/certs`,
    });
  });
  after(async () => {
    await t?.close();
    await new Promise<void>((resolve) => keyServer.close(() => resolve()));
  });

  it('accepts a token from the public issuer, with keys fetched internally', async () => {
    const token = await t.sign({ sub: randomUUID(), email: `${randomUUID().slice(0, 8)}@test.example`, email_verified: true });
    const res = await t.app.inject({ method: 'GET', url: '/me', headers: { authorization: `Bearer ${token}` } });
    assert.equal(res.statusCode, 200, res.body);
    assert.ok(keyRequests >= 1, 'the internal key address was used');
  });

  it('still checks the issuer: a correctly signed token "from" the internal address is rejected', async () => {
    const internal = await t.sign({ sub: randomUUID() }, { issuer: 'http://keycloak:8080/realms/pockit' });
    const res = await t.app.inject({ method: 'GET', url: '/me', headers: { authorization: `Bearer ${internal}` } });
    assert.equal(res.statusCode, 401);
  });

  it('rejects a token signed with a key Keycloak does not publish', async () => {
    const { SignJWT, generateKeyPair } = await import('jose');
    const stranger = (await generateKeyPair('RS256')).privateKey;
    const forged = await new SignJWT({ azp: 'pockit-app', sub: randomUUID() })
      .setProtectedHeader({ alg: 'RS256', kid: 'test' })
      .setIssuer(PUBLIC_ISSUER)
      .setIssuedAt()
      .setExpirationTime('5m')
      .sign(stranger);
    const res = await t.app.inject({ method: 'GET', url: '/me', headers: { authorization: `Bearer ${forged}` } });
    assert.equal(res.statusCode, 401);
  });
});

describe('MIGRATE_UNTIL stopping point', () => {
  it('parses only four-digit numbers', () => {
    assert.equal(parseUntil(undefined), undefined);
    assert.equal(parseUntil(''), undefined);
    assert.equal(parseUntil(' 0012 '), '0012');
    assert.throws(() => parseUntil('12'), /four-digit/);
    assert.throws(() => parseUntil('0012_x'), /four-digit/);
    assert.throws(() => parseUntil('abcd'), /four-digit/);
  });

  it('lists files up to and including the stopping point, always with the compatibility layer', () => {
    const all = migrationFiles();
    const upTo5 = migrationFiles('0005');
    assert.equal(upTo5[0]!.name, '0000_selfhost_compat.sql');
    assert.equal(upTo5.at(-1)!.name.slice(0, 4), '0005');
    assert.ok(upTo5.every((f) => f.name.slice(0, 4) <= '0005'));
    assert.ok(all.length > upTo5.length);
    assert.deepEqual(migrationFiles('9999'), all);
  });
});

// Needs a login that may create databases (local test cluster: the postgres superuser).
const ADMIN = process.env.TEST_SUPERUSER_URL;
describe('MIGRATE_UNTIL on a fresh database', { skip: !OWNER || !ADMIN ? 'set TEST_OWNER_URL and TEST_SUPERUSER_URL' : false }, () => {
  const dbName = `pockit_until_${randomUUID().slice(0, 8)}`;
  let ownerUrl: string;
  const admin = () => new pg.Client({ connectionString: ADMIN });

  before(async () => {
    const c = admin();
    await c.connect();
    await c.query(`create database ${dbName} owner pockit_owner`);
    await c.end();
    const u = new URL(OWNER!);
    u.pathname = `/${dbName}`;
    ownerUrl = u.toString();
  });
  after(async () => {
    const c = admin();
    await c.connect();
    await c.query(`drop database if exists ${dbName} with (force)`);
    await c.end();
  });

  const appliedNames = async () => {
    const c = new pg.Client({ connectionString: ownerUrl });
    await c.connect();
    const r = await c.query<{ name: string }>('select name from public._pockit_migrations order by name');
    await c.end();
    return r.rows.map((x) => x.name);
  };

  it('stops at the given migration, then continues on a later run', async () => {
    const first = await migrate(ownerUrl, () => {}, { until: '0005' });
    assert.equal(first.at(-1)!.slice(0, 4), '0005');
    assert.deepEqual(await appliedNames(), migrationFiles('0005').map((f) => f.name).sort());

    // Same stopping point again: nothing to do.
    assert.deepEqual(await migrate(ownerUrl, () => {}, { until: '0005' }), []);

    // No stopping point: the rest is applied.
    const rest = await migrate(ownerUrl, () => {});
    assert.ok(rest.length > 0 && rest.every((n) => n.slice(0, 4) > '0005'));
    assert.deepEqual(await appliedNames(), migrationFiles().map((f) => f.name).sort());
  });

  it('refuses a stopping point older than what is already applied, changing nothing', async () => {
    const before = await appliedNames();
    await assert.rejects(migrate(ownerUrl, () => {}, { until: '0003' }), /older than migrations already applied/);
    assert.deepEqual(await appliedNames(), before);
  });

  it('refuses a malformed stopping point before connecting', async () => {
    await assert.rejects(migrate(ownerUrl, () => {}, { until: '3' }), /four-digit/);
  });
});

describe('/rpc single values are JSON', { skip: SKIP }, () => {
  let t: TestEnv;
  before(async () => {
    t = await setup();
  });
  after(async () => t?.close());

  it('a function returning one uuid is sent as a JSON string', async () => {
    const boss = await t.newUser();
    await t.owner('insert into public.platform_admins (user_id) values ($1)', [boss.id]);
    const ceo = await t.newUser();
    const auth = (token: string) => ({ authorization: `Bearer ${token}` });
    const grant = await t.app.inject({
      method: 'POST', url: '/rpc/set_company_creation_access', headers: auth(boss.token),
      payload: { p_user_id: ceo.id, p_enabled: true, p_reason_code: 'other' },
    });
    assert.equal(grant.statusCode, 200, grant.body);
    const res = await t.app.inject({
      method: 'POST', url: '/rpc/create_organization', headers: auth(ceo.token),
      payload: { p_name: `Json Co ${randomUUID().slice(0, 4)}`, p_display_name: 'CEO' },
    });
    assert.equal(res.statusCode, 200, res.body);
    assert.match(String(res.headers['content-type']), /^application\/json/);
    assert.match(res.json() as string, /^[0-9a-f-]{36}$/);
  });
});
