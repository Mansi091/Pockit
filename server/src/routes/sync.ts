import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import type { Db } from '../db.js';
import { isSyncTable, SYNC_TABLES } from '../syncTables.js';
import { sendDbError } from '../errors.js';

const PULL_MAX = 500;
const PUSH_MAX = 200;
const ZERO_UUID = '00000000-0000-0000-0000-000000000000';

const PullQuery = z.object({
  after: z.string().datetime({ offset: true }).default('1970-01-01T00:00:00Z'),
  afterId: z.string().uuid().default(ZERO_UUID),
  limit: z.coerce.number().int().min(1).max(PULL_MAX).default(PULL_MAX),
});

const PushBody = z.object({
  rows: z.array(z.object({ id: z.string().uuid() }).passthrough()).min(1).max(PUSH_MAX),
});

const ident = (s: string) => `"${s.replace(/"/g, '""')}"`;

/**
 * Offline sync — replaces Supabase's table API (PostgREST) for the 10 synced tables.
 *
 *   GET  /sync/:table?after=<server time>&afterId=<uuid>&limit=500
 *        My rows changed after the cursor, ordered by (server_updated_at, id).
 *        The cursor includes the id, so rows written in the same instant are
 *        never skipped at a page boundary (bug in the Supabase version).
 *   POST /sync/:table  { rows: [...] }
 *        Insert-or-update by id. user_id is always the signed-in user; the
 *        database rules refuse rows that belong to someone else.
 *
 * Everything runs as the user (withUser), so Row Level Security decides.
 */
export async function syncRoutes(app: FastifyInstance, db: Db, requireUser: (req: never, reply: never) => Promise<unknown>) {
  app.get<{ Params: { table: string } }>('/sync/:table', { preHandler: requireUser as never }, async (req, reply) => {
    const { table } = req.params;
    if (!isSyncTable(table)) return reply.code(404).send({ error: 'Unknown table.', code: 'unknown_table' });
    const q = PullQuery.safeParse(req.query);
    if (!q.success) return reply.code(400).send({ error: 'Invalid sync cursor.', code: 'bad_cursor' });

    const cols = SYNC_TABLES[table]!.map(ident).join(', ');
    try {
      const rows = await db.withUser(req.user!.id, async (c) =>
        (
          await c.query(
            `select id, user_id, ${cols},
                    to_char(server_updated_at at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') as server_updated_at
               from public.${ident(table)}
              where user_id = $1 and (server_updated_at, id) > ($2::timestamptz, $3::uuid)
              order by server_updated_at, id
              limit $4`,
            [req.user!.id, q.data.after, q.data.afterId, q.data.limit],
          )
        ).rows,
      );
      return { rows };
    } catch (e) {
      return sendDbError(reply, e, req.log);
    }
  });

  app.post<{ Params: { table: string } }>('/sync/:table', { preHandler: requireUser as never, bodyLimit: 5 * 1024 * 1024 }, async (req, reply) => {
    const { table } = req.params;
    if (!isSyncTable(table)) return reply.code(404).send({ error: 'Unknown table.', code: 'unknown_table' });
    const body = PushBody.safeParse(req.body);
    if (!body.success) return reply.code(400).send({ error: `Send 1–${PUSH_MAX} rows, each with an id.`, code: 'bad_rows' });

    const allowed = SYNC_TABLES[table]!;
    try {
      await db.withUser(req.user!.id, async (c) => {
        for (const row of body.data.rows) {
          // Only known columns that the row actually contains; never user_id from the client.
          const present = allowed.filter((col) => Object.hasOwn(row, col));
          const names = ['id', 'user_id', ...present];
          const values = [row.id, req.user!.id, ...present.map((col) => (row as Record<string, unknown>)[col] ?? null)];
          const placeholders = names.map((_, i) => `$${i + 1}`).join(', ');
          const updates = present.length ? present.map((col) => `${ident(col)} = excluded.${ident(col)}`).join(', ') : 'id = excluded.id';
          await c.query(
            `insert into public.${ident(table)} (${names.map(ident).join(', ')}) values (${placeholders})
             on conflict (id) do update set ${updates}`,
            values,
          );
        }
      });
      return { ok: true, count: body.data.rows.length };
    } catch (e) {
      return sendDbError(reply, e, req.log);
    }
  });
}
