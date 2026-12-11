import type { FastifyBaseLogger, FastifyReply } from 'fastify';

/**
 * Turns PostgreSQL errors into safe API answers. Messages raised on purpose by
 * Pockit's SQL functions (e.g. "This invite code is not valid…") are shown to
 * the user; everything else gets a generic message and is logged without data.
 */
export function sendDbError(reply: FastifyReply, error: unknown, log: FastifyBaseLogger) {
  const e = error as { code?: string; message?: string };
  const code = e.code ?? '';

  // Row Level Security / permission refused.
  if (code === '42501') return reply.code(403).send({ error: e.message?.startsWith('new row violates') ? 'Not allowed.' : e.message ?? 'Not allowed.', code: 'forbidden' });
  // Raised by Pockit functions (RAISE EXCEPTION ...) — written for users.
  if (code === 'P0001') return reply.code(400).send({ error: e.message, code: 'rejected' });
  if (code === 'P0002') return reply.code(404).send({ error: e.message, code: 'not_found' });
  if (code === '22023' || code === '40001') return reply.code(400).send({ error: e.message, code: 'invalid' });
  // Bad input (wrong type, too long, broken constraint).
  if (/^(22|23)/.test(code)) return reply.code(400).send({ error: 'Some details are not valid.', code: 'invalid_data' });
  // Table or column missing: database older than the app.
  if (code === '42P01' || code === '42703') return reply.code(409).send({ error: 'The server database needs an update.', code: 'schema_outdated' });

  log.error({ dbCode: code || 'unknown' }, 'database request failed');
  return reply.code(500).send({ error: 'Something went wrong on the server. Please try again.', code: 'server_error' });
}
