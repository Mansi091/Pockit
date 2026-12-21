import { createLocalJWKSet, createRemoteJWKSet, jwtVerify, type JWTPayload } from 'jose';
import type { FastifyReply, FastifyRequest } from 'fastify';
import type { Config } from './config.js';
import type { Db } from './db.js';

export type AuthUser = {
  /** Pockit user UUID (auth.users.id) — what every table's user_id holds. */
  id: string;
  /** Keycloak account id (token `sub`). */
  sub: string;
  email: string | null;
};

declare module 'fastify' {
  interface FastifyRequest {
    user?: AuthUser;
  }
}

export class AuthError extends Error {
  constructor(message: string, readonly status = 401) {
    super(message);
  }
}

type KeycloakClaims = JWTPayload & {
  azp?: string;
  email?: string;
  email_verified?: boolean;
  name?: string;
  preferred_username?: string;
};

/**
 * Verifies Keycloak access tokens and maps them to Pockit users.
 *
 * Mapping rules (in order):
 *  1. auth.users.keycloak_sub = token sub            → that user
 *  2. a not-yet-linked user with the same VERIFIED email → link it (migrated
 *     Supabase users keep their UUID, contacts and photos)
 *  3. otherwise a brand-new Pockit user is created
 */
/** Where Keycloak's signing keys are fetched: KEYCLOAK_JWKS_URL, or the issuer's standard address. */
export function jwksUrlFor(config: Pick<Config, 'keycloakIssuer' | 'keycloakJwksUrl'>): string {
  return config.keycloakJwksUrl ?? `${config.keycloakIssuer}/protocol/openid-connect/certs`;
}

export function createAuth(config: Config, db: Db) {
  // Keys may come from an internal address; the issuer check below always uses the public issuer.
  const jwks = config.keycloakJwksJson
    ? createLocalJWKSet(JSON.parse(config.keycloakJwksJson))
    : createRemoteJWKSet(new URL(jwksUrlFor(config)));

  // sub → Pockit id, so the database isn't asked on every request.
  const cache = new Map<string, { id: string; until: number }>();
  const lastSeen = new Map<string, number>();

  async function verify(token: string): Promise<KeycloakClaims> {
    let payload: KeycloakClaims;
    try {
      ({ payload } = await jwtVerify<KeycloakClaims>(token, jwks, {
        issuer: config.keycloakIssuer,
        algorithms: ['RS256', 'RS384', 'RS512', 'ES256', 'ES384', 'PS256'],
        clockTolerance: 30,
      }));
    } catch {
      throw new AuthError('Your sign-in has expired. Please sign in again.');
    }
    const audiences = Array.isArray(payload.aud) ? payload.aud : payload.aud ? [payload.aud] : [];
    const forUs = (payload.azp && config.keycloakClientIds.includes(payload.azp)) || audiences.some((a) => config.keycloakClientIds.includes(a));
    if (!forUs || !payload.sub) throw new AuthError('This sign-in is not valid for Pockit.');
    return payload;
  }

  async function resolveUser(claims: KeycloakClaims): Promise<AuthUser> {
    const sub = claims.sub!;
    const email = claims.email?.trim().toLowerCase() ?? null;
    const cached = cache.get(sub);
    if (cached && cached.until > Date.now()) return { id: cached.id, sub, email };

    const id = await db.withService(async (c) => {
      const bySub = await c.query<{ id: string }>('select id from auth.users where keycloak_sub = $1', [sub]);
      if (bySub.rows[0]) return bySub.rows[0].id;

      if (email && claims.email_verified === true) {
        const linked = await c.query<{ id: string }>(
          `update auth.users set keycloak_sub = $1, updated_at = now(), email_confirmed_at = coalesce(email_confirmed_at, now())
             where lower(email) = $2 and keycloak_sub is null returning id`,
          [sub, email],
        );
        if (linked.rows[0]) return linked.rows[0].id;
      }

      const name = (claims.name ?? '').trim();
      const created = await c.query<{ id: string }>(
        `insert into auth.users (email, keycloak_sub, raw_user_meta_data, email_confirmed_at)
         values ($1, $2, $3::jsonb, case when $4 then now() end) returning id`,
        [email, sub, JSON.stringify(name ? { full_name: name } : {}), claims.email_verified === true],
      );
      return created.rows[0]!.id;
    });

    cache.set(sub, { id, until: Date.now() + 5 * 60_000 });
    return { id, sub, email };
  }

  /** At most every 10 minutes per user: keeps "last sign-in" for the Super Admin pages. */
  async function touchLastSeen(user: AuthUser) {
    const prev = lastSeen.get(user.id) ?? 0;
    if (Date.now() - prev < 10 * 60_000) return;
    lastSeen.set(user.id, Date.now());
    await db.withService((c) => c.query('update auth.users set last_sign_in_at = now() where id = $1', [user.id])).catch(() => {});
  }

  /** Fastify preHandler: requires a valid Keycloak token. */
  async function requireUser(req: FastifyRequest, reply: FastifyReply) {
    const header = req.headers.authorization ?? '';
    const token = /^Bearer\s+(\S+)$/i.exec(header)?.[1];
    if (!token) return reply.code(401).send({ error: 'Please sign in.', code: 'not_signed_in' });
    try {
      const user = await resolveUser(await verify(token));
      req.user = user;
      void touchLastSeen(user);
    } catch (e) {
      const status = e instanceof AuthError ? e.status : 401;
      return reply.code(status).send({ error: e instanceof Error ? e.message : 'Please sign in.', code: 'not_signed_in' });
    }
  }

  /** After account deletion: the next sign-in with this Keycloak login starts a fresh account. */
  function forget(sub: string) {
    cache.delete(sub);
  }

  return { verify, resolveUser, requireUser, forget };
}
