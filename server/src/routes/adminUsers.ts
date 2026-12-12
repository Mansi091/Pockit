/**
 * POST /admin/user-status { userId, suspend, reasonCode } — Super Admin suspends
 * or re-activates an account. Replaces the Supabase Edge Function
 * `admin-user-status`, same steps and audit trail:
 *
 *  1. request_user_status_change() as the CALLER: the database checks they are
 *     Super Admin, blocks the account's data access at once and writes the audit row.
 *  2. Keycloak Admin API: disable (or enable) the login and end its sessions.
 *  3. complete_user_status_change() as the server: records whether step 2 worked.
 *
 * The Keycloak admin credentials stay in the server environment.
 */
import type { FastifyInstance, preHandlerHookHandler } from 'fastify';
import { z } from 'zod';
import type { Config } from '../config.js';
import type { Db } from '../db.js';
import { sendDbError } from '../errors.js';

const REASONS = ['policy_violation', 'security_risk', 'billing_review', 'legal_request', 'user_requested', 'other'] as const;
const Body = z.object({ userId: z.uuid(), suspend: z.boolean(), reasonCode: z.enum(REASONS) });

/** https://auth.x/realms/pockit → { tokenUrl, adminBase: https://auth.x/admin/realms/pockit } */
export function keycloakAdminUrls(issuer: string) {
  const m = /^(.*)\/realms\/([^/]+)$/.exec(issuer);
  if (!m) throw new Error('KEYCLOAK_ISSUER must end with /realms/<realm>');
  return { tokenUrl: `${issuer}/protocol/openid-connect/token`, adminBase: `${m[1]}/admin/realms/${m[2]}` };
}

export function adminUserRoutes(app: FastifyInstance, db: Db, config: Config, requireUser: preHandlerHookHandler) {
  async function setKeycloakLogin(sub: string, enabled: boolean): Promise<{ ok: boolean; status: number }> {
    const { tokenUrl, adminBase } = keycloakAdminUrls(config.keycloakIssuer);
    const tokenRes = await fetch(tokenUrl, {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({
        grant_type: 'client_credentials',
        client_id: config.keycloakAdminClientId!,
        client_secret: config.keycloakAdminClientSecret!,
      }),
      signal: AbortSignal.timeout(10_000),
    });
    if (!tokenRes.ok) return { ok: false, status: tokenRes.status };
    const { access_token: token } = (await tokenRes.json()) as { access_token?: string };
    if (!token) return { ok: false, status: 0 };
    const headers = { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' };
    const user = `${adminBase}/users/${encodeURIComponent(sub)}`;

    const put = await fetch(user, { method: 'PUT', headers, body: JSON.stringify({ enabled }), signal: AbortSignal.timeout(10_000) });
    await put.body?.cancel().catch(() => {});
    if (!put.ok) return { ok: false, status: put.status };
    if (!enabled) {
      // Signs the user out everywhere now, instead of when their token expires.
      const out = await fetch(`${user}/logout`, { method: 'POST', headers, signal: AbortSignal.timeout(10_000) });
      await out.body?.cancel().catch(() => {});
      if (!out.ok) return { ok: false, status: out.status };
    }
    return { ok: true, status: put.status };
  }

  app.post('/admin/user-status', { preHandler: requireUser }, async (req, reply) => {
    if (!config.keycloakAdminClientId || !config.keycloakAdminClientSecret) {
      return reply.code(503).send({ error: 'Account administration is not configured.', code: 'not_configured' });
    }
    const parsed = Body.safeParse(req.body);
    if (!parsed.success) return reply.code(400).send({ error: 'Choose a valid account, action, and reason.', code: 'invalid_args' });
    const { userId, suspend, reasonCode } = parsed.data;

    // 1. As the caller: the database enforces Super Admin and writes the audit row.
    let operationId: string;
    try {
      operationId = await db.withUser(req.user!.id, async (c) =>
        (await c.query('select public.request_user_status_change($1, $2, $3) as id', [userId, suspend, reasonCode])).rows[0]?.id as string,
      );
    } catch (e) {
      return sendDbError(reply, e, req.log);
    }

    // 2. Keycloak login on/off.
    let auth = { ok: false, status: 0 };
    try {
      const sub = await db.withService(async (c) =>
        (await c.query<{ keycloak_sub: string | null }>('select keycloak_sub from auth.users where id = $1', [userId])).rows[0]?.keycloak_sub,
      );
      if (sub) auth = await setKeycloakLogin(sub, !suspend);
    } catch {
      auth = { ok: false, status: 0 };
    }

    // 3. As the server: record the outcome.
    let finalized = false;
    try {
      await db.withService((c) =>
        c.query('select public.complete_user_status_change($1, $2, $3, $4)', [
          userId, operationId, auth.ok, auth.ok ? null : `auth_http_${auth.status || 'network'}`,
        ]),
      );
      finalized = true;
    } catch {
      finalized = false;
    }

    if (!auth.ok || !finalized) {
      req.log.error({ stage: 'auth_reconciliation', authStatus: auth.status || 'network', finalized }, 'user status reconciliation incomplete');
      return reply.code(502).send({
        success: false,
        error: 'Database access is blocked while this is reconciled, but Keycloak did not confirm the change. Check the server logs and retry.',
        code: 'auth_reconciliation_incomplete',
      });
    }
    return reply.send({ success: true, status: suspend ? 'suspended' : 'active' });
  });
}
