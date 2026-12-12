import { createHmac, randomUUID, timingSafeEqual } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { mkdir, open, rename, stat, unlink, writeFile } from 'node:fs/promises';
import { join, resolve, sep } from 'node:path';
import type { FastifyInstance } from 'fastify';
import type { Config } from '../config.js';
import type { Db } from '../db.js';
import { sendDbError } from '../errors.js';

const BUCKET = 'cards';
const MAX_BYTES = 5 * 1024 * 1024;
const LINK_SECONDS = 120; // same as the Supabase signed URLs the app used
const UUID = '[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}';
/** The ONLY accepted photo names: <user-uuid>/<contact-uuid>[_back].jpg — same as on Supabase. */
const PHOTO_PATH = new RegExp(`^(${UUID})/(${UUID})(_back)?\\.jpg$`);

/** Detects the real image type from the first bytes (never trusts the file name or header). */
export function sniffImage(bytes: Buffer): 'image/jpeg' | 'image/png' | 'image/webp' | null {
  if (bytes.length >= 3 && bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) return 'image/jpeg';
  if (bytes.length >= 8 && bytes.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))) return 'image/png';
  if (bytes.length >= 12 && bytes.toString('ascii', 0, 4) === 'RIFF' && bytes.toString('ascii', 8, 12) === 'WEBP') return 'image/webp';
  return null;
}

export function parsePhotoPath(path: string): { owner: string; contactId: string } | null {
  const m = PHOTO_PATH.exec(path.toLowerCase());
  return m ? { owner: m[1]!, contactId: m[2]! } : null;
}

export function signPhotoLink(secret: string, path: string, expires: number): string {
  return createHmac('sha256', secret).update(`${path}\n${expires}`).digest('base64url');
}

/**
 * Card photos — replaces Supabase Storage. Bytes on the server's disk
 * (<UPLOADS_DIR>/cards/<user>/<contact>[_back].jpg), metadata in
 * storage.objects so the EXISTING database rules decide who may do what:
 *   upload / delete: only into your own folder
 *   view: your own photos, or — for a company admin — photos of contacts
 *         an employee shared (same as before)
 *
 *   PUT    /images/:owner/:file        raw image body (JPEG/PNG/WebP, ≤ 5 MB)
 *   GET    /images/:owner/:file/link   → { url } valid 120 s
 *   GET    /files/:owner/:file?exp&sig the photo itself (no login; the signature is the permission)
 *   DELETE /images/:owner/:file
 */
export async function imageRoutes(app: FastifyInstance, db: Db, config: Config, requireUser: (req: never, reply: never) => Promise<unknown>) {
  const base = resolve(config.uploadsDir, BUCKET);

  /** Absolute file path, guaranteed to stay inside the uploads folder. */
  const fileFor = (path: string) => {
    const full = resolve(base, ...path.split('/'));
    if (!full.startsWith(base + sep)) throw new Error('path outside uploads');
    return full;
  };

  app.addContentTypeParser(['image/jpeg', 'image/png', 'image/webp', 'application/octet-stream'], { parseAs: 'buffer', bodyLimit: MAX_BYTES }, (_req, body, done) =>
    done(null, body),
  );

  const pathOf = (p: { owner: string; file: string }) => `${p.owner}/${p.file}`.toLowerCase();

  app.put<{ Params: { owner: string; file: string } }>('/images/:owner/:file', { preHandler: requireUser as never, bodyLimit: MAX_BYTES }, async (req, reply) => {
    const path = pathOf(req.params);
    if (!parsePhotoPath(path)) return reply.code(400).send({ error: 'Invalid photo name.', code: 'bad_path' });
    const bytes = req.body;
    if (!Buffer.isBuffer(bytes) || bytes.length === 0) return reply.code(400).send({ error: 'No photo received.', code: 'no_body' });
    const mime = sniffImage(bytes);
    if (!mime) return reply.code(415).send({ error: 'Please upload a JPG, PNG or WebP photo.', code: 'bad_type' });

    const target = fileFor(path);
    try {
      await db.withUser(req.user!.id, async (c) => {
        // The database decides first (own folder only); the file is written only if allowed.
        await c.query(
          `insert into storage.objects (bucket_id, name, owner, size, mime_type) values ($1, $2, auth.uid(), $3, $4)
           on conflict (bucket_id, name) do update set size = excluded.size, mime_type = excluded.mime_type, updated_at = now()`,
          [BUCKET, path, bytes.length, mime],
        );
        await mkdir(join(target, '..'), { recursive: true });
        const tmp = `${target}.${randomUUID()}.tmp`;
        await writeFile(tmp, bytes, { mode: 0o640 });
        await rename(tmp, target); // atomic: readers never see half a file
      });
      return { path };
    } catch (e) {
      return sendDbError(reply, e, req.log);
    }
  });

  app.get<{ Params: { owner: string; file: string } }>('/images/:owner/:file/link', { preHandler: requireUser as never }, async (req, reply) => {
    const path = pathOf(req.params);
    if (!parsePhotoPath(path)) return reply.code(400).send({ error: 'Invalid photo name.', code: 'bad_path' });
    try {
      const visible = await db.withUser(req.user!.id, async (c) =>
        (await c.query('select 1 from storage.objects where bucket_id = $1 and name = $2', [BUCKET, path])).rowCount === 1,
      );
      // Not allowed and not existing look the same, so nobody can probe for photos.
      if (!visible) return reply.code(404).send({ error: 'Photo not found.', code: 'not_found' });
      const exp = Math.floor(Date.now() / 1000) + LINK_SECONDS;
      const sig = signPhotoLink(config.filesSigningSecret, path, exp);
      const rel = `/files/${path}?exp=${exp}&sig=${sig}`;
      return { url: config.publicApiUrl ? `${config.publicApiUrl}${rel}` : rel, expiresAt: new Date(exp * 1000).toISOString() };
    } catch (e) {
      return sendDbError(reply, e, req.log);
    }
  });

  app.get<{ Params: { owner: string; file: string }; Querystring: { exp?: string; sig?: string } }>('/files/:owner/:file', async (req, reply) => {
    const path = pathOf(req.params);
    const exp = Number(req.query.exp);
    const sig = String(req.query.sig ?? '');
    if (!parsePhotoPath(path) || !Number.isInteger(exp) || !sig) return reply.code(403).send({ error: 'Invalid link.', code: 'bad_link' });
    if (exp < Math.floor(Date.now() / 1000)) return reply.code(403).send({ error: 'This photo link has expired.', code: 'expired' });
    const expected = Buffer.from(signPhotoLink(config.filesSigningSecret, path, exp));
    const given = Buffer.from(sig);
    if (given.length !== expected.length || !timingSafeEqual(given, expected)) return reply.code(403).send({ error: 'Invalid link.', code: 'bad_link' });

    const file = fileFor(path);
    try {
      const info = await stat(file);
      const head = Buffer.alloc(12);
      const fh = await open(file, 'r');
      await fh.read(head, 0, 12, 0);
      await fh.close();
      reply.header('Content-Type', sniffImage(head) ?? 'application/octet-stream');
      reply.header('Content-Length', String(info.size));
      reply.header('Cache-Control', 'private, max-age=60');
      reply.header('X-Content-Type-Options', 'nosniff');
      return reply.send(createReadStream(file));
    } catch {
      return reply.code(404).send({ error: 'Photo not found.', code: 'not_found' });
    }
  });

  app.delete<{ Params: { owner: string; file: string } }>('/images/:owner/:file', { preHandler: requireUser as never }, async (req, reply) => {
    const path = pathOf(req.params);
    if (!parsePhotoPath(path)) return reply.code(400).send({ error: 'Invalid photo name.', code: 'bad_path' });
    try {
      const removed = await db.withUser(req.user!.id, async (c) =>
        (await c.query('delete from storage.objects where bucket_id = $1 and name = $2 returning name', [BUCKET, path])).rowCount === 1,
      );
      if (!removed) return reply.code(404).send({ error: 'Photo not found.', code: 'not_found' });
      await unlink(fileFor(path)).catch(() => {});
      return { ok: true };
    } catch (e) {
      return sendDbError(reply, e, req.log);
    }
  });
}
