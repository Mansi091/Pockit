import pg from 'pg';

/**
 * Database access. The pool logs in as `pockit_api`, which has NO table rights
 * of its own. Every query runs inside a transaction that first switches into:
 *
 *   withUser(userId, fn)  → role `authenticated` + the user's id as auth.uid():
 *                            every existing Row Level Security rule applies.
 *   withService(fn)       → role `service_role`: trusted server work only
 *                            (user lookup at sign-in, activity logging…).
 *
 * SET LOCAL / set_config(..., true) last only until COMMIT/ROLLBACK, so a
 * pooled connection never carries one user's identity into another request.
 */
export type Db = {
  pool: pg.Pool;
  withUser<T>(userId: string, fn: (client: pg.PoolClient) => Promise<T>): Promise<T>;
  withService<T>(fn: (client: pg.PoolClient) => Promise<T>): Promise<T>;
  close(): Promise<void>;
};

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

async function inTransaction<T>(pool: pg.Pool, setup: (c: pg.PoolClient) => Promise<void>, fn: (c: pg.PoolClient) => Promise<T>): Promise<T> {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    await setup(client);
    const result = await fn(client);
    await client.query('COMMIT');
    return result;
  } catch (e) {
    await client.query('ROLLBACK').catch(() => {});
    throw e;
  } finally {
    client.release();
  }
}

export function createDb(databaseUrl: string): Db {
  const pool = new pg.Pool({ connectionString: databaseUrl, max: 10, idleTimeoutMillis: 30_000 });

  return {
    pool,
    withUser(userId, fn) {
      if (!UUID.test(userId)) throw new Error('Invalid user id.');
      return inTransaction(pool, async (c) => {
        await c.query('SET LOCAL ROLE authenticated');
        await c.query("SELECT set_config('request.jwt.claims', $1, true)", [JSON.stringify({ sub: userId, role: 'authenticated' })]);
      }, fn);
    },
    withService(fn) {
      return inTransaction(pool, async (c) => {
        await c.query('SET LOCAL ROLE service_role');
        await c.query("SELECT set_config('request.jwt.claims', $1, true)", [JSON.stringify({ role: 'service_role' })]);
      }, fn);
    },
    close: () => pool.end(),
  };
}
