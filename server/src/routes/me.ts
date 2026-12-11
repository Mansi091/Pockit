import type { FastifyInstance } from 'fastify';
import type { Db } from '../db.js';
import { sendDbError } from '../errors.js';

/** GET /me — who am I, what can I do. Replaces reading the Supabase session + role checks. */
export async function meRoutes(app: FastifyInstance, db: Db, requireUser: (req: never, reply: never) => Promise<unknown>) {
  app.get('/me', { preHandler: requireUser as never }, async (req, reply) => {
    try {
      return await db.withUser(req.user!.id, async (c) => {
        const me = await c.query(
          `select auth.uid() as id,
                  public.is_platform_user_active() as active,
                  public.am_i_super_admin() as super_admin,
                  public.can_create_organization() as can_create_company`,
        );
        const org = await c.query(
          `select m.org_id, m.role, m.display_name, o.name
             from public.organization_members m join public.organizations o on o.id = m.org_id
            where m.user_id = auth.uid()`,
        );
        const row = me.rows[0]!;
        return {
          id: row.id,
          email: req.user!.email,
          active: row.active === true,
          superAdmin: row.super_admin === true,
          canCreateCompany: row.can_create_company === true,
          organization: org.rows[0]
            ? { id: org.rows[0].org_id, name: org.rows[0].name, role: org.rows[0].role, displayName: org.rows[0].display_name }
            : null,
        };
      });
    } catch (e) {
      return sendDbError(reply, e, req.log);
    }
  });
}
