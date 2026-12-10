type RetryModule = {
  fetchWithTimeout: (
    input: RequestInfo | URL,
    init: RequestInit,
    timeoutMs: number,
    fetcher?: typeof fetch,
  ) => Promise<Response>;
  normalizeBase64Image: (image: string, mimeType: string) => string | null;
  geminiRequestTimeoutMs: (deadline: number, now?: number) => number;
  parseGeminiContactResponse: (text: string) =>
    | { kind: 'ok'; value: Record<string, unknown> }
    | { kind: 'empty' }
    | { kind: 'invalid' };
  fetchGeminiWith503Retry: (
    send: () => Promise<Response>,
    options?: {
      maxRetries?: number;
      baseDelayMs?: number;
      maxDelayMs?: number;
      jitterMs?: number;
      random?: () => number;
      sleep?: (ms: number) => Promise<void>;
      onRetry?: (response: Response, attempt: number, retryInMs: number) => void | Promise<void>;
    },
  ) => Promise<{ response: Response; attempts: number }>;
  geminiErrorDiagnostics: (response: Response) => Promise<Record<string, unknown>>;
  geminiUnavailableResponse: () => Response;
  orderGeminiModels: (models: { name: string; supportedGenerationMethods?: string[] }[], limit?: number) => string[];
};

let edge: RetryModule;

beforeAll(() => {
  Object.defineProperty(globalThis, 'Deno', {
    configurable: true,
    value: { serve: jest.fn(), env: { get: jest.fn() } },
  });
  edge = require('../index') as RetryModule;
});

afterAll(() => {
  delete (globalThis as typeof globalThis & { Deno?: unknown }).Deno;
});

describe('scan-card Gemini resilience', () => {
  it('retries temporary 503s with bounded exponential backoff and jitter, then succeeds', async () => {
    const send = jest.fn()
      .mockResolvedValueOnce(new Response(JSON.stringify({ error: { code: 503, status: 'UNAVAILABLE', message: 'try again' } }), { status: 503 }))
      .mockResolvedValueOnce(new Response(JSON.stringify({ error: { code: 503, status: 'UNAVAILABLE', message: 'try again' } }), { status: 503 }))
      .mockResolvedValueOnce(new Response('{}', { status: 200 }));
    const delays: number[] = [];
    const retries = jest.fn();

    const result = await edge.fetchGeminiWith503Retry(send, {
      baseDelayMs: 100,
      maxDelayMs: 500,
      jitterMs: 100,
      random: () => 0.5,
      sleep: async (ms) => { delays.push(ms); },
      onRetry: retries,
    });

    expect(result.response.status).toBe(200);
    expect(result.attempts).toBe(3);
    expect(send).toHaveBeenCalledTimes(3);
    expect(delays).toEqual([150, 250]);
    expect(retries).toHaveBeenCalledTimes(2);
  });

  it('stops after three total attempts when Gemini remains unavailable', async () => {
    const send = jest.fn().mockResolvedValue(new Response('{}', { status: 503 }));
    const delays: number[] = [];

    const result = await edge.fetchGeminiWith503Retry(send, {
      sleep: async (ms) => { delays.push(ms); },
      random: () => 0,
    });

    expect(result.response.status).toBe(503);
    expect(result.attempts).toBe(3);
    expect(send).toHaveBeenCalledTimes(3);
    expect(delays).toHaveLength(2);
  });

  it('does not retry permanent errors or rate limits', async () => {
    const send = jest.fn().mockResolvedValue(new Response('{}', { status: 400 }));
    const result = await edge.fetchGeminiWith503Retry(send, { sleep: jest.fn() });

    expect(result.response.status).toBe(400);
    expect(result.attempts).toBe(1);
    expect(send).toHaveBeenCalledTimes(1);
  });

  it('logs only non-sensitive Gemini error metadata', async () => {
    const response = new Response(JSON.stringify({
      error: {
        code: 503,
        status: 'UNAVAILABLE',
        message: 'key AIza123456789012345678901234567890 email jane@example.com phone +1 202-555-0123 Bearer secret-token ' + 'A'.repeat(100),
      },
      authorization: 'secret-token',
      image: 'sensitive-image-data',
    }), { status: 503, headers: { 'content-type': 'application/json' } });

    const details = await edge.geminiErrorDiagnostics(response);
    const serialized = JSON.stringify(details);

    expect(details.code).toBe(503);
    expect(details.providerStatus).toBe('UNAVAILABLE');
    expect(serialized).not.toContain('AIza');
    expect(serialized).not.toContain('jane@example.com');
    expect(serialized).not.toContain('202-555-0123');
    expect(serialized).not.toContain('secret-token');
    expect(serialized).not.toContain('A'.repeat(80));
    expect(serialized).not.toContain('sensitive-image-data');
  });

  it('aborts requests that exceed the configured timeout', async () => {
    let receivedSignal: AbortSignal | undefined;
    const fetcher: typeof fetch = (_input, init) => new Promise((_resolve, reject) => {
      receivedSignal = init?.signal as AbortSignal;
      receivedSignal.addEventListener('abort', () => reject(receivedSignal?.reason), { once: true });
    });

    await expect(edge.fetchWithTimeout('https://example.test', {}, 5, fetcher))
      .rejects.toMatchObject({ name: 'TimeoutError' });
    expect(receivedSignal?.aborted).toBe(true);
  });

  it('keeps the timeout active while reading the response body', async () => {
    let receivedSignal: AbortSignal | undefined;
    const fetcher: typeof fetch = (_input, init) => {
      receivedSignal = init?.signal as AbortSignal;
      return Promise.resolve(new Response(new ReadableStream({
        start(controller) {
          receivedSignal?.addEventListener('abort', () => controller.error(receivedSignal?.reason), { once: true });
        },
      })));
    };

    await expect(edge.fetchWithTimeout('https://example.test', {}, 5, fetcher))
      .rejects.toMatchObject({ name: 'TimeoutError' });
    expect(receivedSignal?.aborted).toBe(true);
  });

  it('caps individual Gemini requests by the remaining total request budget', () => {
    expect(edge.geminiRequestTimeoutMs(60_000, 0)).toBe(30_000);
    expect(edge.geminiRequestTimeoutMs(10_000, 7_000)).toBe(3_000);
    expect(edge.geminiRequestTimeoutMs(10_000, 10_000)).toBe(0);
  });

  it('accepts canonical padded Base64 and matching JPEG data URLs', () => {
    expect(edge.normalizeBase64Image('SGVsbG8=', 'image/jpeg')).toBe('SGVsbG8=');
    expect(edge.normalizeBase64Image('data:image/jpeg;base64,SGVsbG8=', 'image/jpeg')).toBe('SGVsbG8=');
  });

  it.each([
    ['SGVsbG8', 'image/jpeg'],
    ['SGVsbG8===', 'image/jpeg'],
    ['data:image/jpeg;base64,SGVsbG8=', 'image/png'],
    ['SGVsbG8_', 'image/jpeg'],
  ])('rejects invalid Base64 input %s', (image, mimeType) => {
    expect(edge.normalizeBase64Image(image, mimeType)).toBeNull();
  });

  const completeContactJson = (overrides: Record<string, unknown> = {}) => JSON.stringify({
    lines: ['Ada Lovelace', 'Analytical Engines'],
    personName: 'Ada Lovelace',
    companyName: 'Analytical Engines',
    designation: '',
    phones: [],
    emails: [],
    website: '',
    websites: [],
    addresses: [],
    ...overrides,
  });

  it('parses complete JSON inside Markdown fences and surrounding text', () => {
    const result = edge.parseGeminiContactResponse(`Result:\n\`\`\`json\n${completeContactJson()}\n\`\`\`\nDone.`);

    expect(result.kind).toBe('ok');
    if (result.kind === 'ok') expect(result.value.personName).toBe('Ada Lovelace');
  });

  it('rejects missing, incomplete, and malformed contact output', () => {
    expect(edge.parseGeminiContactResponse('')).toEqual({ kind: 'invalid' });
    expect(edge.parseGeminiContactResponse('{"personName":"Ada"}')).toEqual({ kind: 'invalid' });
    expect(edge.parseGeminiContactResponse('{"personName": }')).toEqual({ kind: 'invalid' });
  });

  it('distinguishes a complete but empty extraction from malformed output', () => {
    expect(edge.parseGeminiContactResponse(completeContactJson({
      lines: [],
      personName: '',
      companyName: '',
      designation: '',
    }))).toEqual({ kind: 'empty' });
  });

  it('returns a clear temporary-unavailable response to the frontend', async () => {
    const response = edge.geminiUnavailableResponse();
    const body = await response.json();

    expect(response.status).toBe(503);
    expect(body.code).toBe('gemini_unavailable');
    expect(body.error).toMatch(/temporarily unavailable/i);
  });

  it('falls back across stable models: newest Flash first, then older Flash, then Flash-Lite; never previews', () => {
    const gen = ['generateContent'];
    const order = edge.orderGeminiModels([
      { name: 'models/gemini-2.5-flash-lite', supportedGenerationMethods: gen },
      { name: 'models/gemini-3.8-flash', supportedGenerationMethods: gen },
      { name: 'models/gemini-3.7-flash', supportedGenerationMethods: gen }, // redirected to 3.8
      { name: 'models/gemini-3.6-flash', supportedGenerationMethods: gen },
      { name: 'models/gemini-3.5-flash', supportedGenerationMethods: gen }, // redirected to 3.6
      { name: 'models/gemini-3.5-flash-lite', supportedGenerationMethods: gen },
      { name: 'models/gemini-3.5-flash-preview-11-2026', supportedGenerationMethods: gen },
      { name: 'models/gemini-3.5-pro', supportedGenerationMethods: gen },
      { name: 'models/gemini-3.0-flash', supportedGenerationMethods: ['embedContent'] },
    ]);
    expect(order).toEqual([
      'models/gemini-3.8-flash',
      'models/gemini-3.6-flash',
      'models/gemini-3.5-flash-lite',
    ]);
  });
});
