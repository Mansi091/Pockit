/**
 * POST /scan-card — card reading for the website (phones read cards on-device).
 * Replaces the Supabase Edge Function with the same request, answers and rules:
 *
 *   { image: <base64, optional data: prefix>, mimeType: "image/jpeg" | "image/png" | "image/webp" }
 *   → { lines, fields: { personName, companyName, designation, phone, email, website, address, phones, addresses } }
 *
 * - Signed-in users only (Keycloak token); suspended accounts refused.
 * - GEMINI_API_KEY lives only in the server's environment.
 * - Daily limit per user (consume_scan_quota, migration 0012), counted before Gemini is paid.
 * - Only Pockit's websites (CORS check in app.ts).
 */
import type { FastifyInstance, FastifyReply, preHandlerHookHandler } from 'fastify';
import type { Config } from '../config.js';
import type { Db } from '../db.js';
import {
  ALLOWED_TYPES, GEMINI_TOTAL_TIMEOUT_MS, MAX_BASE64, PROMPT, SCHEMA,
  createModelPicker, fetchGeminiWith503Retry, fetchWithTimeout, geminiErrorDiagnostics,
  geminiRequestTimeoutMs, geminiRetryDelayMs, normalizeBase64Image, parseGeminiContactResponse, shapeContact,
} from '../scan/gemini.js';

const UNAVAILABLE = { error: 'Card reading is temporarily unavailable. Please wait a moment and try again.', code: 'gemini_unavailable' };

export function scanRoutes(app: FastifyInstance, db: Db, config: Config, requireUser: preHandlerHookHandler) {
  const pickModels = createModelPicker(config.geminiApiBase, config.geminiModel);

  /** Best effort, like before: a failed activity record never blocks scanning. */
  async function recordOcr(event: 'ocr_succeeded' | 'ocr_failed', userId: string) {
    await db
      .withService((c) => c.query('select public.record_platform_activity($1, $2, $3)', [event, 'scan-card', userId]))
      .catch(() => app.log.error({ stage: 'activity_log' }, 'scan-card activity logging failed'));
  }

  app.post('/scan-card', { preHandler: requireUser, bodyLimit: MAX_BASE64 + 64 * 1024 }, async (req, reply: FastifyReply) => {
    const uid = req.user!.id;
    const log = req.log;

    // 1. Suspended accounts are refused before the image is read or Gemini is called.
    try {
      const active = await db.withUser(uid, async (c) => (await c.query('select public.is_platform_user_active() as ok')).rows[0]?.ok);
      if (active !== true) return reply.code(403).send({ error: 'This account is suspended. Contact your Pockit administrator.', code: 'account_suspended' });
    } catch {
      log.error({ stage: 'suspension_check' }, 'scan-card account status lookup failed');
      return reply.code(503).send({ error: 'Could not verify account access right now. Please retry shortly.', code: 'account_status_unavailable' });
    }

    // 2. Validate input.
    const geminiKey = config.geminiApiKey;
    if (!geminiKey) return reply.code(500).send({ error: 'Card reading is not configured on the server (GEMINI_API_KEY).' });
    const body = (req.body ?? {}) as { image?: unknown; mimeType?: unknown };
    const imageInput = typeof body.image === 'string' ? body.image : '';
    const mimeType = typeof body.mimeType === 'string' ? body.mimeType.toLowerCase() : '';
    if (!ALLOWED_TYPES.includes(mimeType)) return reply.code(415).send({ error: 'Please use a JPG, PNG or WebP image.' });
    if (!imageInput) return reply.code(400).send({ error: 'No image received.' });
    if (imageInput.length > MAX_BASE64 + 64) return reply.code(413).send({ error: 'Image is too large.' });
    const image = normalizeBase64Image(imageInput, mimeType);
    if (!image) return reply.code(400).send({ error: 'The image is not valid Base64. Please choose the image again.' });

    // 3. Daily limit, counted only for valid requests, before Gemini is paid.
    const limit = config.scanDailyLimit;
    let quota: 'ok' | 'limited' | 'unavailable';
    try {
      const allowed = await db.withUser(uid, async (c) => (await c.query('select public.consume_scan_quota($1) as ok', [limit])).rows[0]?.ok);
      quota = allowed === false ? 'limited' : 'ok';
    } catch {
      quota = 'unavailable';
    }
    if (quota === 'limited') {
      return reply.code(429).send({
        error: `You've reached today's limit of ${limit} card scans on the website. It resets at midnight. You can still add contacts manually.`,
        code: 'daily_limit',
      });
    }
    if (quota === 'unavailable') log.warn({ stage: 'scan_quota' }, 'scan-card daily limit check unavailable');

    // 4. Pick models, send only the normalized image + prompt.
    let models: string[];
    try {
      models = await pickModels(geminiKey);
    } catch {
      log.error({ stage: 'model_selection' }, 'scan-card model selection failed');
      await recordOcr('ocr_failed', uid);
      return reply.code(502).send({ error: 'The card-reading service is unavailable. Please try again later.', code: 'model_unavailable' });
    }
    const requestBody = JSON.stringify({
      contents: [{ role: 'user', parts: [{ inlineData: { mimeType, data: image } }, { text: PROMPT }] }],
      generationConfig: { temperature: 0, responseMimeType: 'application/json', responseSchema: SCHEMA },
    });

    // An overloaded (503) or unavailable (404) model hands over to the next one; anything else is final.
    let res: Response | null = null;
    let model = models[0]!;
    let attempts = 0;
    const deadline = Date.now() + GEMINI_TOTAL_TIMEOUT_MS;
    for (const [i, candidate] of models.entries()) {
      model = candidate;
      try {
        const result = await fetchGeminiWith503Retry(
          () => {
            const timeoutMs = geminiRequestTimeoutMs(deadline);
            if (!timeoutMs) throw new Error('Gemini request budget exhausted.');
            return fetchWithTimeout(`${config.geminiApiBase}/${candidate}:generateContent`, {
              method: 'POST',
              headers: { 'Content-Type': 'application/json', 'x-goog-api-key': geminiKey },
              body: requestBody,
            }, timeoutMs);
          },
          {
            maxRetries: 1, // 2 tries per model; other models are the better retry
            onRetry: async (r, attempt, retryInMs) => {
              log.warn({ stage: 'gemini_http', model: candidate, status: r.status, attempt, retryInMs, providerError: await geminiErrorDiagnostics(r) }, 'scan-card Gemini temporary failure; retrying');
            },
          },
        );
        res = result.response;
        attempts = result.attempts;
      } catch (error) {
        const timedOut = error instanceof Error && error.name === 'TimeoutError';
        if (Date.now() >= deadline) {
          log.warn({ stage: 'gemini_budget' }, 'scan-card Gemini total request budget exhausted');
          await recordOcr('ocr_failed', uid);
          return reply.code(503).send(UNAVAILABLE);
        }
        if (timedOut && i < models.length - 1) {
          log.warn({ stage: 'gemini_timeout', model: candidate, next: models[i + 1] }, 'scan-card Gemini timed out; trying next model');
          continue;
        }
        await recordOcr('ocr_failed', uid);
        if (timedOut) return reply.code(503).send(UNAVAILABLE);
        log.error({ stage: 'gemini_network', model: candidate }, 'scan-card Gemini request failed');
        return reply.code(502).send({ error: 'Could not reach the card-reading service. Check your connection and try again.', code: 'gemini_network' });
      }
      const handOver = (res.status === 503 || res.status === 404) && i < models.length - 1;
      if (!handOver) break;
      log.warn({ stage: 'model_fallback', model: candidate, status: res.status, next: models[i + 1], providerError: await geminiErrorDiagnostics(res) }, 'scan-card Gemini model unavailable; trying the next model');
    }
    if (!res) return reply.code(503).send(UNAVAILABLE);
    if (!res.ok) {
      log.error({ stage: 'gemini_http', model, status: res.status, attempts, providerError: await geminiErrorDiagnostics(res) }, 'scan-card Gemini request rejected');
      await recordOcr('ocr_failed', uid);
      if (res.status === 429) {
        const retryDelayMs = await geminiRetryDelayMs(res);
        if (retryDelayMs !== null) reply.header('Retry-After', String(Math.ceil(retryDelayMs / 1_000)));
        return reply.code(429).send({
          error: 'The card-reading service is limiting requests right now. Please wait briefly and try again. If this keeps happening, the Gemini API quota or billing for the configured key may need attention.',
          code: 'gemini_rate_limited',
        });
      }
      if (res.status === 503) return reply.code(503).send(UNAVAILABLE);
      return reply.code(502).send({ error: 'The card could not be read. Please try again.', code: 'gemini_http' });
    }

    // 5. Read Gemini's answer.
    let out: { candidates?: { content?: { parts?: { text?: string }[] } }[] };
    try {
      out = (await res.json()) as typeof out;
    } catch {
      log.error({ stage: 'gemini_response_json' }, 'scan-card Gemini response was not JSON');
      await recordOcr('ocr_failed', uid);
      return reply.code(502).send({ error: 'The card-reading service returned an invalid response. Please try again.', code: 'gemini_response_json' });
    }
    const parts = out?.candidates?.[0]?.content?.parts;
    const text = Array.isArray(parts) ? parts.map((p) => (p && typeof p.text === 'string' ? p.text : '')).join('') : '';
    const parsed = parseGeminiContactResponse(text);
    if (parsed.kind === 'invalid') {
      log.error({ stage: 'structured_parse' }, 'scan-card Gemini structured response parse failed');
      await recordOcr('ocr_failed', uid);
      return reply.code(502).send({ error: 'The card details could not be interpreted. Please retry or enter them manually.', code: 'structured_parse' });
    }
    if (parsed.kind === 'empty') {
      log.error({ stage: 'empty_extraction' }, 'scan-card Gemini returned no usable card details');
      await recordOcr('ocr_failed', uid);
      return reply.code(502).send({ error: 'No card details could be read. Please retry or enter them manually.', code: 'empty_extraction' });
    }
    await recordOcr('ocr_succeeded', uid);
    return reply.send(shapeContact(parsed.value));
  });
}
