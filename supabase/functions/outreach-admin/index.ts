// Outreach Manager admin API (admin screen /admin/outreach). Every call runs the
// public.plw_outreach_admin_* database functions AS the signed-in administrator (PostgREST verifies
// the login) and sends the outreach gateway key, which only this function holds; the database
// checks both. This function has no service-role key.
// Secrets: OUTREACH_ADMIN_GATEWAY_KEY (its SHA-256 is in Vault as outreach_admin_gateway_sha256) and
// INSTANTLY_READ_API_KEY (campaigns:read + leads:read; optional: without it previews show no
// template and reconciliation is refused). Logs carry fixed codes only, never messages or headers.
import { createClient } from 'npm:@supabase/supabase-js@2';
import { GENERIC_ERROR, bearerToken, handleOutreachRequest } from './handlers.js';
import { createInstantlyReader } from './instantly.js';

const cors = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Methods': 'POST, OPTIONS',
  'Access-Control-Allow-Headers': 'Content-Type, Authorization, Apikey, X-Client-Info',
};
const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), {
    status,
    headers: { ...cors, 'Content-Type': 'application/json', 'Cache-Control': 'no-store' },
  });
const MAX_BODY_BYTES = 32 * 1024;

function logCode(action: string, code: string) {
  console.error(JSON.stringify({ fn: 'outreach-admin', action, code }));
}

Deno.serve(async (req) => {
  if (req.method === 'OPTIONS') return new Response(null, { status: 200, headers: cors });
  let action = 'unknown';
  try {
    if (req.method !== 'POST') return json({ error: 'Method not allowed.' }, 405);

    const url = Deno.env.get('SUPABASE_URL') ?? '';
    const anonKey = Deno.env.get('SUPABASE_ANON_KEY') ?? '';
    const gatewayKey = Deno.env.get('OUTREACH_ADMIN_GATEWAY_KEY') ?? '';
    if (!url || !anonKey || gatewayKey.length < 32) {
      logCode(action, 'not_configured');
      return json({ error: 'Outreach Manager is not configured on the server yet.' }, 503);
    }

    const jwt = bearerToken(req.headers.get('Authorization'));
    if (!jwt) return json({ error: 'Session expired. Sign in again.' }, 401);

    const raw = await req.text();
    if (new TextEncoder().encode(raw).length > MAX_BODY_BYTES) return json({ error: 'Request too large.' }, 413);
    let body: unknown;
    try {
      body = JSON.parse(raw);
    } catch {
      return json({ error: 'Invalid request.' }, 400);
    }
    const requested = (body as { action?: unknown } | null)?.action;
    action = typeof requested === 'string' ? requested.slice(0, 40).replace(/[^a-z_]/g, '') : 'unknown';

    const db = createClient(url, anonKey, {
      global: { headers: { Authorization: `Bearer ${jwt}`, 'x-plw-outreach-gateway': gatewayKey } },
      auth: { persistSession: false, autoRefreshToken: false },
    });
    const result = await handleOutreachRequest({
      body,
      rpc: (name: string, args: Record<string, unknown>) => db.rpc(name, args),
      instantly: createInstantlyReader({ apiKey: Deno.env.get('INSTANTLY_READ_API_KEY') ?? '' }),
      log: (code: string) => logCode(action, code),
    });
    return json(result.body, result.status);
  } catch {
    logCode(action, 'unexpected');
    return json({ error: GENERIC_ERROR }, 500);
  }
});
