// plw-outreach-api: the n8n gateway to the email_outreach database functions (Workflows 01–04, 06).
// Auth: X-PLW-Outreach-Token, compared in constant time with PLW_OUTREACH_API_TOKEN. The database is
// called with the project's server key; every rule (eligibility, batches, content validation) is in
// the database. Request and answer checks are in handlers.js. Nothing here sends email.
import { handleApiRequest } from './handlers.js';

const reply = (data: unknown, status = 200) =>
  new Response(JSON.stringify(data), { status, headers: { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' } });

async function same(a: string, b: string): Promise<boolean> {
  const encoder = new TextEncoder();
  const [x, y] = await Promise.all([a, b].map((v) => crypto.subtle.digest('SHA-256', encoder.encode(v))));
  const u = new Uint8Array(x), v = new Uint8Array(y);
  let mismatch = 0;
  for (let i = 0; i < u.length; i++) mismatch |= u[i] ^ v[i];
  return mismatch === 0;
}

Deno.serve(async (req: Request) => {
  try {
    const expected = Deno.env.get('PLW_OUTREACH_API_TOKEN');
    if (!expected || expected.length < 32) return reply({ status: 'error', error: 'Service not configured' }, 503);
    const supplied = req.headers.get('X-PLW-Outreach-Token');
    if (!supplied || supplied.length > 512 || !(await same(supplied, expected))) return reply({ status: 'error', error: 'Unauthorized' }, 401);

    const url = Deno.env.get('SUPABASE_URL');
    let secret: string | undefined;
    try { secret = JSON.parse(Deno.env.get('SUPABASE_SECRET_KEYS') || '{}').default; } catch { /* legacy fallback */ }
    const key = secret || Deno.env.get('SUPABASE_SERVICE_ROLE_KEY');

    const result = await handleApiRequest({
      method: req.method,
      pathname: new URL(req.url).pathname,
      contentType: req.headers.get('content-type'),
      contentLength: req.headers.get('content-length'),
      readBody: () => req.text(),
      rpc: async (name: string, args: Record<string, unknown>) => {
        if (!url || !key) throw new Error('not_configured');
        const headers: Record<string, string> = { apikey: key, 'Content-Type': 'application/json', 'Accept-Profile': 'public', 'Content-Profile': 'public' };
        if (!secret) headers.Authorization = 'Bearer ' + key;
        const res = await fetch(url.replace(/\/$/, '') + '/rest/v1/rpc/' + name, {
          method: 'POST', headers, body: JSON.stringify(args), signal: AbortSignal.timeout(10000),
        });
        return res.ok ? { ok: true, data: await res.json() } : { ok: false };
      },
    });
    return reply(result.body, result.status);
  } catch (e) {
    if (e instanceof Error && e.message === 'not_configured') return reply({ status: 'error', error: 'Database not configured' }, 503);
    return reply({ status: 'error', error: 'Internal service error' }, 500);
  }
});
