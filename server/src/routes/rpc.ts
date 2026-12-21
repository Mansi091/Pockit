/**
 * Company, team and Super Admin actions: the same SQL functions the app called
 * through Supabase (`supabase.rpc(name, args)`), now `POST /rpc/<name>`.
 *
 * Safety:
 * - Only the functions listed here can be called, and only with the listed
 *   argument names and types (anything else → 400). Internal helpers
 *   (`_leave_org`, `_write_platform_audit`, `complete_user_status_change`, …)
 *   are not reachable.
 * - Every call runs as the signed-in user (`auth.uid()`), role `authenticated`.
 *   The functions' own checks and the database grants decide (e.g. a
 *   `super_admin_*` call by a normal user fails inside the function with
 *   "not authorized" → 403), exactly as before.
 */
import type { FastifyInstance, preHandlerHookHandler } from 'fastify';
import { z } from 'zod';
import type { Db } from '../db.js';
import { sendDbError } from '../errors.js';

type Arg = { sql: string; schema: z.ZodType };

const uuid: Arg = { sql: 'uuid', schema: z.uuid() };
const uuidOrNull: Arg = { sql: 'uuid', schema: z.uuid().nullable() };
const text = (max = 200): Arg => ({ sql: 'text', schema: z.string().max(max) });
const bool: Arg = { sql: 'boolean', schema: z.boolean() };
const int = (min: number, max: number): Arg => ({ sql: 'integer', schema: z.number().int().min(min).max(max) });
const timeOrNull: Arg = { sql: 'timestamptz', schema: z.iso.datetime({ offset: true }).nullable() };

/** name → allowed arguments (all optional at this layer; the SQL function decides defaults / errors). */
export const RPC_FUNCTIONS: Record<string, Record<string, Arg>> = {
  // who am I
  am_i_super_admin: {},
  am_i_org_admin: {},
  can_create_organization: {},
  is_platform_user_active: {},
  my_org_id: {},
  // company (0005)
  create_organization: { p_name: text(), p_display_name: text() },
  join_organization: { p_code: text(32), p_display_name: text() },
  leave_organization: {},
  create_org_invite: { p_role: text(20) },
  revoke_org_invite: { p_code: text(32) },
  org_member_stats: {},
  set_org_member_role: { p_user: uuid, p_role: text(20) },
  remove_org_member: { p_user: uuid },
  rename_organization: { p_name: text() },
  update_my_display_name: { p_display_name: text() },
  // activity (the function itself only accepts sync events for the caller)
  record_platform_activity: { p_event: text(40), p_source: text(40), p_actor_id: uuidOrNull },
  // Super Admin (0010 / 0011) — each function checks _require_super_admin()
  super_admin_overview: {},
  super_admin_growth: { p_months: int(1, 36) },
  super_admin_companies: {},
  super_admin_users: {},
  super_admin_audit_events: { p_before_at: timeOrNull, p_before_id: uuidOrNull, p_limit: int(1, 200) },
  super_admin_activity_events: { p_since: timeOrNull },
  set_company_creation_access: { p_user_id: uuid, p_enabled: bool, p_reason_code: text(40) },
  set_company_suspension: { p_org_id: uuid, p_suspend: bool, p_reason_code: text(40) },
  super_admin_company_list: {},
  super_admin_company_members: { p_org: uuid },
  super_admin_remove_member: { p_org: uuid, p_user: uuid },
  super_admin_set_member_role: { p_org: uuid, p_user: uuid, p_role: text(20) },
  super_admin_rename_company: { p_org: uuid, p_name: text() },
  super_admin_audit_feed: { p_before_at: timeOrNull, p_before_id: uuidOrNull, p_limit: int(1, 200) },
};

export function rpcRoutes(app: FastifyInstance, db: Db, requireUser: preHandlerHookHandler) {
  app.post<{ Params: { fn: string } }>('/rpc/:fn', { preHandler: requireUser }, async (req, reply) => {
    const spec = Object.hasOwn(RPC_FUNCTIONS, req.params.fn) ? RPC_FUNCTIONS[req.params.fn] : undefined;
    if (!spec) return reply.code(404).send({ error: 'Unknown action.', code: 'unknown_function' });

    const body = (req.body ?? {}) as Record<string, unknown>;
    if (typeof body !== 'object' || Array.isArray(body)) return reply.code(400).send({ error: 'Invalid request.', code: 'invalid_args' });

    const names: string[] = [];
    const values: unknown[] = [];
    for (const [key, value] of Object.entries(body)) {
      const arg = Object.hasOwn(spec, key) ? spec[key] : undefined;
      if (!arg) return reply.code(400).send({ error: `Unknown argument "${key}".`, code: 'invalid_args' });
      const parsed = arg.schema.safeParse(value);
      if (!parsed.success) return reply.code(400).send({ error: `Invalid value for "${key}".`, code: 'invalid_args' });
      names.push(`${key} => $${values.length + 1}::${arg.sql}`);
      values.push(parsed.data);
    }

    // Function and argument names come from the allow-list above, never from the client.
    const sql = `select * from public.${req.params.fn}(${names.join(', ')})`;
    try {
      const res = await db.withUser(req.user!.id, async (c) => c.query(sql, values));
      // Like supabase.rpc: functions returning one value (boolean, uuid, void…) give
      // that value; functions returning a table give the list of rows.
      const scalar = res.fields.length === 1 && res.fields[0]!.name === req.params.fn;
      // Always JSON, even for a single text value (Fastify would otherwise send a bare
      // string as text/plain, which the app's JSON parsing cannot read).
      return reply
        .type('application/json; charset=utf-8')
        .send(JSON.stringify(scalar ? (res.rows[0]?.[req.params.fn] ?? null) : res.rows));
    } catch (err) {
      return sendDbError(reply, err, req.log);
    }
  });
}
