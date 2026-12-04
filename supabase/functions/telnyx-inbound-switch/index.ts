// One write, nothing else: points the inbound side of Telnyx connection PLW-USA-ElevenLabs
// (which owns +1 754-799-1065) at ElevenLabs' RTC endpoint so returning callers reach the AI
// receptionist, or back at the phone server to undo it. Runner key only; billing, channel
// limits and the outbound profile are never touched.
import { createClient } from 'npm:@supabase/supabase-js@2';

const cors = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Methods': 'POST, OPTIONS',
  'Access-Control-Allow-Headers': 'Content-Type, Authorization, Apikey, X-Client-Info',
};
const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { ...cors, 'Content-Type': 'application/json' } });

const CONNECTION_ID = '3101836659704989097'; // PLW-USA-ElevenLabs
const ELEVENLABS_FQDN_ID = '3101836818291623356'; // sip.rtc.elevenlabs.io:5061
const PHONE_SERVER_FQDN_ID = '3101939508954793979'; // phone.professionallatinoworkers.com:5061

Deno.serve(async (req) => {
  if (req.method === 'OPTIONS') return new Response(null, { headers: cors });
  if (req.method !== 'POST') return json({ error: 'Método no permitido.' }, 405);

  const db = createClient(Deno.env.get('SUPABASE_URL') ?? '', Deno.env.get('SUPABASE_SERVICE_ROLE_KEY') ?? '');
  const { data: valid, error } = await db.rpc('dental_runner_key_valid', { p_key: req.headers.get('X-PLW-Runner') });
  if (error || valid !== true) return json({ error: 'No autorizado.' }, 401);

  const apiKey = Deno.env.get('TELNYX_API_KEY') ?? '';
  if (!apiKey) return json({ error: 'Falta TELNYX_API_KEY.' }, 503);

  const body = await req.json().catch(() => null);
  const fqdnId = body?.direction === 'revert' ? PHONE_SERVER_FQDN_ID : ELEVENLABS_FQDN_ID;

  const response = await fetch(`https://api.telnyx.com/v2/fqdn_connections/${CONNECTION_ID}`, {
    method: 'PATCH',
    headers: { Authorization: `Bearer ${apiKey}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({ inbound: { default_primary_fqdn_id: fqdnId } }),
    signal: AbortSignal.timeout(15000),
  });
  const data = await response.json().catch(() => null);
  const applied = data?.data?.inbound?.default_primary_fqdn_id;
  return json({ ok: response.ok, status: response.status, applied_fqdn_id: applied ?? null }, response.ok ? 200 : 502);
});
