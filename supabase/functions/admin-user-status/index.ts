// Privileged account suspension/re-activation. The service-role key stays in
// the Edge Function environment and is never returned to the app.
const CORS = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Headers': 'authorization, x-client-info, apikey, content-type',
  'Access-Control-Allow-Methods': 'POST, OPTIONS',
};

const REASONS = new Set([
  'policy_violation', 'security_risk', 'billing_review', 'legal_request', 'user_requested', 'other',
]);

const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { ...CORS, 'Content-Type': 'application/json' } });

/**
 * The server's own admin key. Works with both Supabase key systems:
 *  • legacy JWT service-role key (SUPABASE_SERVICE_ROLE_KEY), or
 *  • new secret key (SUPABASE_SECRET_KEY on self-hosted, SUPABASE_SECRET_KEYS JSON on Supabase Cloud).
 */
export function resolveServerKey(get: (name: string) => string | undefined): string {
  const legacy = get('SUPABASE_SERVICE_ROLE_KEY');
  if (legacy) return legacy;
  const single = get('SUPABASE_SECRET_KEY');
  if (single) return single;
  try {
    const all = JSON.parse(get('SUPABASE_SECRET_KEYS') ?? '{}') as Record<string, unknown>;
    const key = all.default ?? Object.values(all)[0];
    if (typeof key === 'string') return key;
  } catch {
    // not set / not JSON
  }
  return '';
}

/** New secret keys (sb_secret_…) go in the apikey header only; legacy JWT keys also as Bearer. */
export function serverKeyHeaders(key: string): Record<string, string> {
  return key.startsWith('sb_') ? { apikey: key } : { apikey: key, Authorization: `Bearer ${key}` };
}

async function postRpc<T>(url: string, headers: Record<string, string>, name: string, body: unknown): Promise<{ ok: boolean; status: number; data: T | null }> {
  const response = await fetch(`${url}/rest/v1/rpc/${name}`, {
    method: 'POST',
    headers: { ...headers, 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(10_000),
  });
  let data: T | null = null;
  try { data = await response.json() as T; } catch { /* no response body */ }
  return { ok: response.ok, status: response.status, data };
}

export function authBanAttributes(suspend: boolean): { ban_duration: string } {
  return { ban_duration: suspend ? '876000h' : 'none' };
}

Deno.serve(async (req) => {
  if (req.method === 'OPTIONS') return new Response('ok', { headers: CORS });
  if (req.method !== 'POST') return json({ error: 'Method not allowed.' }, 405);

  const url = Deno.env.get('SUPABASE_URL') ?? '';
  const serviceKey = resolveServerKey((name) => Deno.env.get(name));
  const anonKey = req.headers.get('apikey') ?? '';
  const bearer = req.headers.get('Authorization') ?? '';
  if (!url || !serviceKey) return json({ error: 'Account administration is not configured.' }, 503);
  if (!/^Bearer\s+\S+/i.test(bearer) || !anonKey) return json({ error: 'Please sign in again.' }, 401);

  let request: { userId?: unknown; suspend?: unknown; reasonCode?: unknown };
  try { request = await req.json(); } catch { return json({ error: 'Invalid request.' }, 400); }
  const userId = typeof request.userId === 'string' ? request.userId : '';
  const suspend = request.suspend;
  const reasonCode = typeof request.reasonCode === 'string' ? request.reasonCode : '';
  if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(userId)
    || typeof suspend !== 'boolean' || !REASONS.has(reasonCode)) {
    return json({ error: 'Choose a valid account, action, and reason.' }, 400);
  }

  // Verify the caller with Auth, then make the audited DB request under the
  // caller JWT. The database independently enforces the Super Admin role.
  let caller: Response;
  try {
    caller = await fetch(`${url}/auth/v1/user`, {
      headers: { apikey: anonKey, Authorization: bearer }, signal: AbortSignal.timeout(10_000),
    });
  } catch {
    return json({ error: 'Could not verify your sign-in. Try again.' }, 503);
  }
  if (!caller.ok) return json({ error: 'Please sign in again.' }, 401);

  let operation: { ok: boolean; status: number; data: unknown };
  try {
    operation = await postRpc<unknown>(url, { apikey: anonKey, Authorization: bearer }, 'request_user_status_change', {
      p_user_id: userId, p_suspend: suspend, p_reason_code: reasonCode,
    });
  } catch {
    return json({ error: 'Could not record the administrative request. No Auth change was attempted.' }, 503);
  }
  if (!operation.ok || typeof operation.data !== 'string') {
    console.error('admin-user-status request rejected', { stage: 'database_request', status: operation.status });
    return json({ error: operation.status === 42501 ? 'Only a Super Admin can change account access.' : 'Could not record the account status request.' }, operation.status === 42501 ? 403 : 502);
  }
  const operationId = operation.data;

  let authSucceeded = false;
  let authStatus = 0;
  try {
    const response = await fetch(`${url}/auth/v1/admin/users/${encodeURIComponent(userId)}`, {
      method: 'PUT',
      headers: { ...serverKeyHeaders(serviceKey), 'Content-Type': 'application/json' },
      body: JSON.stringify(authBanAttributes(suspend)),
      signal: AbortSignal.timeout(10_000),
    });
    authStatus = response.status;
    authSucceeded = response.ok;
    // Discard the body; user/Auth response data is not needed and must not be logged.
    await response.body?.cancel().catch(() => {});
  } catch {
    authStatus = 0;
  }

  let finalized: { ok: boolean; status: number };
  try {
    const result = await postRpc<unknown>(url, serverKeyHeaders(serviceKey), 'complete_user_status_change', {
      p_user_id: userId, p_operation_id: operationId, p_success: authSucceeded,
      p_failure_code: authSucceeded ? null : `auth_http_${authStatus || 'network'}`,
    });
    finalized = { ok: result.ok, status: result.status };
  } catch {
    finalized = { ok: false, status: 0 };
  }

  if (!authSucceeded || !finalized.ok) {
    console.error('admin-user-status reconciliation incomplete', {
      stage: 'auth_reconciliation', authStatus: authStatus || 'network', finalized: finalized.ok,
    });
    return json({
      success: false,
      error: 'Database access is blocked while this is reconciled, but Supabase Auth did not confirm the change. Check Edge Function logs and retry.',
      code: 'auth_reconciliation_incomplete',
    }, 502);
  }

  return json({ success: true, status: suspend ? 'suspended' : 'active' });
});
