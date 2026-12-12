/** Gemini helpers — the same checks as supabase/functions/scan-card/__tests__/retry.test.ts. No database needed. */
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import {
  fetchGeminiWith503Retry, fetchWithTimeout, geminiErrorDiagnostics, geminiRequestTimeoutMs,
  normalizeBase64Image, orderGeminiModels, parseGeminiContactResponse,
} from '../src/scan/gemini.js';

/** Returns the given responses in order (repeating the last). */
function sequence(...responses: (() => Response)[]) {
  let calls = 0;
  const send = async () => responses[Math.min(calls++, responses.length - 1)]!();
  return { send, calls: () => calls };
}
const r503 = () => new Response(JSON.stringify({ error: { code: 503, status: 'UNAVAILABLE', message: 'try again' } }), { status: 503 });

describe('scan-card Gemini resilience', () => {
  it('retries temporary 503s with bounded exponential backoff and jitter, then succeeds', async () => {
    const s = sequence(r503, r503, () => new Response('{}', { status: 200 }));
    const delays: number[] = [];
    let retries = 0;
    const result = await fetchGeminiWith503Retry(s.send, {
      baseDelayMs: 100, maxDelayMs: 500, jitterMs: 100, random: () => 0.5,
      sleep: async (ms) => { delays.push(ms); },
      onRetry: () => { retries++; },
    });
    assert.equal(result.response.status, 200);
    assert.equal(result.attempts, 3);
    assert.equal(s.calls(), 3);
    assert.deepEqual(delays, [150, 250]);
    assert.equal(retries, 2);
  });

  it('stops after three total attempts when Gemini remains unavailable', async () => {
    const s = sequence(() => new Response('{}', { status: 503 }));
    const delays: number[] = [];
    const result = await fetchGeminiWith503Retry(s.send, { sleep: async (ms) => { delays.push(ms); }, random: () => 0 });
    assert.equal(result.response.status, 503);
    assert.equal(result.attempts, 3);
    assert.equal(s.calls(), 3);
    assert.equal(delays.length, 2);
  });

  it('does not retry permanent errors', async () => {
    const s = sequence(() => new Response('{}', { status: 400 }));
    const result = await fetchGeminiWith503Retry(s.send, { sleep: async () => {} });
    assert.equal(result.response.status, 400);
    assert.equal(result.attempts, 1);
  });

  it('logs only non-sensitive Gemini error metadata', async () => {
    const response = new Response(JSON.stringify({
      error: { code: 503, status: 'UNAVAILABLE', message: 'key AIza123456789012345678901234567890 email jane@example.com phone +1 202-555-0123 Bearer secret-token ' + 'A'.repeat(100) },
      authorization: 'secret-token',
      image: 'sensitive-image-data',
    }), { status: 503, headers: { 'content-type': 'application/json' } });
    const details = await geminiErrorDiagnostics(response);
    const serialized = JSON.stringify(details);
    assert.equal(details.code, 503);
    assert.equal(details.providerStatus, 'UNAVAILABLE');
    for (const secret of ['AIza', 'jane@example.com', '202-555-0123', 'secret-token', 'A'.repeat(80), 'sensitive-image-data']) {
      assert.ok(!serialized.includes(secret), secret);
    }
  });

  it('aborts requests that exceed the configured timeout', async () => {
    let signal: AbortSignal | undefined;
    const fetcher = ((_input: unknown, init?: RequestInit) => new Promise<Response>((_resolve, reject) => {
      signal = init?.signal as AbortSignal;
      signal.addEventListener('abort', () => reject(signal?.reason), { once: true });
    })) as typeof fetch;
    await assert.rejects(fetchWithTimeout('https://example.test', {}, 5, fetcher), { name: 'TimeoutError' });
    assert.equal(signal?.aborted, true);
  });

  it('keeps the timeout active while reading the response body', async () => {
    let signal: AbortSignal | undefined;
    const fetcher = ((_input: unknown, init?: RequestInit) => {
      signal = init?.signal as AbortSignal;
      return Promise.resolve(new Response(new ReadableStream({
        start(controller) {
          signal?.addEventListener('abort', () => controller.error(signal?.reason), { once: true });
        },
      })));
    }) as typeof fetch;
    await assert.rejects(fetchWithTimeout('https://example.test', {}, 5, fetcher), { name: 'TimeoutError' });
    assert.equal(signal?.aborted, true);
  });

  it('caps individual Gemini requests by the remaining total request budget', () => {
    assert.equal(geminiRequestTimeoutMs(60_000, 0), 30_000);
    assert.equal(geminiRequestTimeoutMs(10_000, 7_000), 3_000);
    assert.equal(geminiRequestTimeoutMs(10_000, 10_000), 0);
  });

  it('accepts canonical padded Base64 and matching data URLs; rejects the rest', () => {
    assert.equal(normalizeBase64Image('SGVsbG8=', 'image/jpeg'), 'SGVsbG8=');
    assert.equal(normalizeBase64Image('data:image/jpeg;base64,SGVsbG8=', 'image/jpeg'), 'SGVsbG8=');
    for (const [image, type] of [['SGVsbG8', 'image/jpeg'], ['SGVsbG8===', 'image/jpeg'], ['data:image/jpeg;base64,SGVsbG8=', 'image/png'], ['SGVsbG8_', 'image/jpeg']] as const) {
      assert.equal(normalizeBase64Image(image, type), null, image);
    }
  });

  const card = (overrides: Record<string, unknown> = {}) => JSON.stringify({
    lines: ['Ada Lovelace', 'Analytical Engines'], personName: 'Ada Lovelace', companyName: 'Analytical Engines',
    designation: '', phones: [], emails: [], website: '', websites: [], addresses: [], ...overrides,
  });

  it('parses JSON inside Markdown fences; rejects broken output; spots empty results', () => {
    const ok = parseGeminiContactResponse(`Result:\n\`\`\`json\n${card()}\n\`\`\`\nDone.`);
    assert.equal(ok.kind, 'ok');
    assert.deepEqual(parseGeminiContactResponse(''), { kind: 'invalid' });
    assert.deepEqual(parseGeminiContactResponse('{"personName":"Ada"}'), { kind: 'invalid' });
    assert.deepEqual(parseGeminiContactResponse('{"personName": }'), { kind: 'invalid' });
    assert.deepEqual(parseGeminiContactResponse(card({ lines: [], personName: '', companyName: '' })), { kind: 'empty' });
  });

  it('falls back across stable models: newest Flash, older Flash, then Flash-Lite; never previews', () => {
    const gen = ['generateContent'];
    assert.deepEqual(orderGeminiModels([
      { name: 'models/gemini-2.5-flash-lite', supportedGenerationMethods: gen },
      { name: 'models/gemini-3.8-flash', supportedGenerationMethods: gen },
      { name: 'models/gemini-3.7-flash', supportedGenerationMethods: gen },
      { name: 'models/gemini-3.6-flash', supportedGenerationMethods: gen },
      { name: 'models/gemini-3.5-flash', supportedGenerationMethods: gen },
      { name: 'models/gemini-3.5-flash-lite', supportedGenerationMethods: gen },
      { name: 'models/gemini-3.5-flash-preview-11-2026', supportedGenerationMethods: gen },
      { name: 'models/gemini-3.5-pro', supportedGenerationMethods: gen },
      { name: 'models/gemini-3.0-flash', supportedGenerationMethods: ['embedContent'] },
    ]), ['models/gemini-3.8-flash', 'models/gemini-3.6-flash', 'models/gemini-3.5-flash-lite']);
  });
});
