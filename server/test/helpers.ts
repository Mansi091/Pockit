import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { exportJWK, generateKeyPair, SignJWT } from 'jose';
import pg from 'pg';
import type { FastifyInstance } from 'fastify';
import { buildApp } from '../src/app.js';
import { createDb, type Db } from '../src/db.js';
import { migrate } from '../src/migrate.js';
import { loadConfig, type Config } from '../src/config.js';

export const OWNER = process.env.TEST_OWNER_URL;
export const API = process.env.TEST_API_URL;
export const SKIP = !OWNER || !API ? 'set TEST_OWNER_URL and TEST_API_URL' : false;
export const ISSUER = 'http://keycloak.test/realms/pockit';
export const CLIENT = 'pockit-app';

export type TestEnv = {
  app: FastifyInstance;
  db: Db;
  config: Config;
  uploads: string;
  /** The public signing key (JWK) matching sign() — e.g. to serve from a stand-in Keycloak. */
  jwk: Record<string, unknown>;
  /** A signed Keycloak-style access token (issuer can be overridden to test rejection). */
  sign(claims: Record<string, unknown>, opts?: { issuer?: string }): Promise<string>;
  /** A new random user's token and Pockit id (created on first call). */
  newUser(): Promise<{ token: string; id: string }>;
  /** Run SQL as the database owner (test setup only). */
  owner<T extends pg.QueryResultRow = pg.QueryResultRow>(sql: string, params?: unknown[]): Promise<pg.QueryResult<T>>;
  close(): Promise<void>;
};

/** extra: more settings (e.g. GEMINI_API_BASE pointing at a stand-in server). */
export async function setup(extra: Record<string, string> = {}): Promise<TestEnv> {
  const issuer = extra.KEYCLOAK_ISSUER ?? ISSUER;
  await migrate(OWNER!, () => {});
  const { publicKey, privateKey } = await generateKeyPair('RS256', { extractable: true });
  const jwk = { ...(await exportJWK(publicKey)), kid: 'test', alg: 'RS256', use: 'sig' };
  const uploads = mkdtempSync(join(tmpdir(), 'pockit-uploads-'));
  const config = loadConfig({
    NODE_ENV: 'test',
    DATABASE_URL: API!,
    KEYCLOAK_ISSUER: issuer,
    KEYCLOAK_CLIENT_IDS: CLIENT,
    KEYCLOAK_JWKS_JSON: JSON.stringify({ keys: [jwk] }),
    ALLOWED_ORIGINS: 'https://pockit.example.com',
    UPLOADS_DIR: uploads,
    FILES_SIGNING_SECRET: 'test-secret-test-secret-test-secret-42',
    ...extra,
  });
  const db = createDb(config.databaseUrl);
  const app = await buildApp(config, db);
  const ownerClient = new pg.Client({ connectionString: OWNER });
  await ownerClient.connect();

  const sign = (claims: Record<string, unknown>, opts: { issuer?: string } = {}) =>
    new SignJWT({ azp: CLIENT, typ: 'Bearer', ...claims })
      .setProtectedHeader({ alg: 'RS256', kid: 'test' })
      .setIssuer(opts.issuer ?? issuer)
      .setIssuedAt()
      .setExpirationTime('5m')
      .sign(privateKey);

  return {
    app,
    db,
    config,
    uploads,
    jwk,
    sign,
    async newUser() {
      const token = await sign({ sub: randomUUID(), email: `${randomUUID().slice(0, 8)}@test.example`, email_verified: true });
      const res = await app.inject({ method: 'GET', url: '/me', headers: { authorization: `Bearer ${token}` } });
      return { token, id: res.json().id as string };
    },
    owner: (sql, params) => ownerClient.query(sql, params as never),
    async close() {
      await app.close();
      await db.close();
      await ownerClient.end();
      rmSync(uploads, { recursive: true, force: true });
    },
  };
}
