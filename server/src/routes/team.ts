/**
 * Company reads that the app did with `supabase.from(...)`, plus account deletion.
 * Everything runs as the signed-in user: Row Level Security decides what comes
 * back (an admin only receives contacts a member SHARED; private contacts,
 * notes and follow-ups never leave the database).
 */
import { rm } from 'node:fs/promises';
import { join } from 'node:path';
import type { FastifyInstance, preHandlerHookHandler } from 'fastify';
import { z } from 'zod';
import type { Config } from '../config.js';
import type { Db } from '../db.js';
import { sendDbError } from '../errors.js';

const MAX_MEMBERS = 2000;

export function teamRoutes(
  app: FastifyInstance,
  db: Db,
  config: Config,
  requireUser: preHandlerHookHandler,
  forgetLogin: (sub: string) => void,
) {
  /** My company membership (or null). Was: organization_members + organizations(name). */
  app.get('/org/me', { preHandler: requireUser }, async (req, reply) => {
    try {
      const row = await db.withUser(req.user!.id, async (c) => {
        const r = await c.query(
          `select m.org_id, m.role, m.display_name, o.name as org_name
             from public.organization_members m
             left join public.organizations o on o.id = m.org_id
            where m.user_id = auth.uid()
            limit 1`,
        );
        return r.rows[0] ?? null;
      });
      return reply.send(row);
    } catch (e) {
      return sendDbError(reply, e, req.log);
    }
  });

  /** Newest working member invite code of a company. RLS: admins only (members get null). */
  app.get<{ Querystring: { org?: string } }>('/org/invite', { preHandler: requireUser }, async (req, reply) => {
    const org = z.uuid().safeParse(req.query.org);
    if (!org.success) return reply.code(400).send({ error: 'Invalid company.', code: 'invalid_args' });
    try {
      const row = await db.withUser(req.user!.id, async (c) => {
        const r = await c.query(
          `select code, expires_at from public.organization_invites
            where org_id = $1 and role = 'member' and revoked_at is null and expires_at > now()
            order by created_at desc limit 1`,
          [org.data],
        );
        return r.rows[0] ?? null;
      });
      return reply.send(row);
    } catch (e) {
      return sendDbError(reply, e, req.log);
    }
  });

  /**
   * Shared contacts of the given members, newest first, with phones, emails,
   * addresses, events and categories. Always filtered on shared_with_org, so an
   * admin's own private contacts never appear. Used by the CEO dashboard and
   * the Super Admin company page (RLS allows each only what it allowed before).
   */
  const body = z.object({ memberIds: z.array(z.uuid()).max(MAX_MEMBERS) });
  app.post('/team/shared-contacts', { preHandler: requireUser }, async (req, reply) => {
    const parsed = body.safeParse(req.body);
    if (!parsed.success) return reply.code(400).send({ error: 'Invalid request.', code: 'invalid_args' });
    const memberIds = [...new Set(parsed.data.memberIds)];
    if (memberIds.length === 0) return reply.send([]);
    try {
      const result = await db.withUser(req.user!.id, async (c) => {
        const contacts = (
          await c.query(
            `select id, user_id, person_name, company_name, designation, website, created_at
               from public.contacts
              where user_id = any($1::uuid[]) and shared_with_org = true and deleted_at is null
              order by created_at desc, id`,
            [memberIds],
          )
        ).rows;
        if (contacts.length === 0) return [];
        const ids = contacts.map((r) => r.id as string);
        const q = async (sql: string) => (await c.query(sql, [ids])).rows;
        const [phones, emails, addresses, events, categories] = [
          await q(`select contact_id, label, e164, raw_input, national_number, extension
                     from public.contact_phones where contact_id = any($1::uuid[]) and deleted_at is null order by position`),
          await q(`select contact_id, address from public.contact_emails
                    where contact_id = any($1::uuid[]) and deleted_at is null order by position`),
          await q(`select contact_id, label, full_address from public.contact_addresses
                    where contact_id = any($1::uuid[]) and deleted_at is null order by position`),
          await q(`select l.contact_id, e.name from public.event_contacts l
                     join public.events e on e.id = l.event_id
                    where l.contact_id = any($1::uuid[]) and l.deleted_at is null`),
          await q(`select l.contact_id, k.id, k.name, k.color from public.contact_categories l
                     join public.categories k on k.id = l.category_id
                    where l.contact_id = any($1::uuid[]) and l.deleted_at is null
                    order by k.name`),
        ];
        const group = (rows: Record<string, unknown>[]) => {
          const m = new Map<string, Record<string, unknown>[]>();
          for (const r of rows) {
            const k = r.contact_id as string;
            const list = m.get(k) ?? [];
            list.push(r);
            m.set(k, list);
          }
          return m;
        };
        const [byPhone, byEmail, byAddress, byEvent, byCategory] = [phones, emails, addresses, events, categories].map(group);
        return contacts.map((ct) => {
          const id = ct.id as string;
          return {
            id,
            ownerId: ct.user_id,
            personName: ct.person_name || '(no name)',
            companyName: ct.company_name ?? null,
            designation: ct.designation ?? null,
            website: ct.website ?? null,
            phones: (byPhone!.get(id) ?? []).map((p) => ({
              label: p.label, e164: p.e164 ?? null, rawInput: p.raw_input ?? null,
              nationalNumber: p.national_number ?? '', extension: p.extension ?? null,
            })),
            emails: (byEmail!.get(id) ?? []).map((e) => e.address),
            addresses: (byAddress!.get(id) ?? []).map((a) => ({ label: a.label, fullAddress: a.full_address })),
            events: (byEvent!.get(id) ?? []).map((e) => e.name),
            categories: (byCategory!.get(id) ?? []).map((k) => ({ id: k.id, name: k.name, color: k.color || '#687C58' })),
            savedAt: ct.created_at,
          };
        });
      });
      return reply.send(result);
    } catch (e) {
      return sendDbError(reply, e, req.log);
    }
  });

  /**
   * Deletes my account: card photo records, contacts (cascade), company
   * membership and the Pockit user (existing `delete_my_account()`), then the
   * photo files on disk. Removing the Keycloak login itself is done in the
   * Keycloak phase.
   */
  app.post('/me/delete-account', { preHandler: requireUser }, async (req, reply) => {
    const uid = req.user!.id;
    try {
      await db.withUser(uid, async (c) => {
        await c.query(`delete from storage.objects where bucket_id = 'cards' and (storage.foldername(name))[1] = $1`, [uid]);
        await c.query('select public.delete_my_account()');
      });
    } catch (e) {
      return sendDbError(reply, e, req.log);
    }
    forgetLogin(req.user!.sub);
    // uid is a validated UUID (db.withUser checks it), so this stays inside the uploads folder.
    await rm(join(config.uploadsDir, 'cards', uid), { recursive: true, force: true }).catch((err) =>
      req.log.warn({ err: (err as Error).message }, 'photo folder cleanup failed'),
    );
    return reply.send({ deleted: true });
  });
}
