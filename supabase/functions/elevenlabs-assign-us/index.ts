// ONE-OFF (owner 2026-12-03): assigns the US number (already imported on the NEW ElevenLabs
// account as "PLW USA — Hollywood") to Anna's US agent, then reads back the assignment.
import { createClient } from 'npm:@supabase/supabase-js@2';

const cors = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Methods': 'POST, OPTIONS',
  'Access-Control-Allow-Headers': 'Content-Type, Authorization, Apikey, X-Client-Info',
};
const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), {
    status,
    headers: { ...cors, 'Content-Type': 'application/json' },
  });

Deno.serve(async (req) => {
  if (req.method === 'OPTIONS') return new Response(null, { headers: cors });
  if (req.method !== 'POST') return json({ error: 'Método no permitido.' }, 405);

  const runnerKey = req.headers.get('X-PLW-Runner');
  const db = createClient(
    Deno.env.get('SUPABASE_URL') ?? '',
    Deno.env.get('SUPABASE_SERVICE_ROLE_KEY') ?? ''
  );
  const { data: valid, error } = await db.rpc('dental_runner_key_valid', { p_key: runnerKey });
  if (error || valid !== true) return json({ error: 'No autorizado.' }, 401);

  const apiKey = Deno.env.get('ELEVENLABS_US_API_KEY') ?? '';
  if (!apiKey) return json({ error: 'Falta ELEVENLABS_US_API_KEY.' }, 503);
  const auth = { 'xi-api-key': apiKey, 'Content-Type': 'application/json' };

  const { data: runtime } = await db
    .from('us_dialer_runtime')
    .select('provider_agent_id,phone_number_id')
    .eq('id', 1)
    .maybeSingle();
  const agentId = String(runtime?.provider_agent_id ?? '');
  const phoneNumberId = String(runtime?.phone_number_id ?? '');
  if (!agentId || !phoneNumberId) return json({ error: 'Faltan agent_id o phone_number_id en runtime.' }, 409);

  const out: Record<string, unknown> = { ran_at: new Date().toISOString(), agentId, phoneNumberId };

  const patched = await fetch(`https://api.elevenlabs.io/v1/convai/phone-numbers/${encodeURIComponent(phoneNumberId)}`, {
    method: 'PATCH',
    headers: auth,
    signal: AbortSignal.timeout(20000),
    body: JSON.stringify({ agent_id: agentId }),
  });
  out.patch_status = patched.status;
  if (!patched.ok) out.patch_response = await patched.json().catch(() => null);

  const reread = await fetch(`https://api.elevenlabs.io/v1/convai/phone-numbers/${encodeURIComponent(phoneNumberId)}`, {
    headers: { 'xi-api-key': apiKey },
    signal: AbortSignal.timeout(15000),
  });
  const rereadData = await reread.json().catch(() => null);
  out.assigned_agent = rereadData?.assigned_agent ?? null;

  const { error: saveError } = await db
    .from('settings')
    .upsert({ key: 'elevenlabs_assign_result', value: out }, { onConflict: 'key' });
  if (saveError) return json({ error: 'No se pudo guardar el resultado: ' + saveError.message }, 500);
  return json({ ok: patched.ok, ...out });
});
