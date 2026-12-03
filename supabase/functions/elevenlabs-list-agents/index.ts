// ONE-OFF (owner 2026-12-03): the owner moved the US campaign to a NEW ElevenLabs account
// (ELEVENLABS_US_API_KEY). The number +17547991065 is already imported there as
// "PLW USA — Hollywood" (sip trunk via Telnyx) but has no assigned agent, and the stored
// agent id (agent_5001...) belongs to the OLD account. This lists agents read-only so the
// operator can decide whether to reuse one or rebuild Anna with script c4. No writes.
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
  const auth = { 'xi-api-key': apiKey };

  const out: Record<string, unknown> = { ran_at: new Date().toISOString() };

  const agents = await fetch('https://api.elevenlabs.io/v1/convai/agents?page_size=100', {
    headers: auth,
    signal: AbortSignal.timeout(15000),
  });
  const agentsData = await agents.json().catch(() => null);
  out.agents_status = agents.status;
  out.agents = Array.isArray(agentsData?.agents)
    ? (agentsData.agents as Record<string, unknown>[]).map((a) => ({
        agent_id: a.agent_id,
        name: a.name,
      }))
    : agentsData;

  const { error: saveError } = await db
    .from('settings')
    .upsert({ key: 'elevenlabs_agents_result', value: out }, { onConflict: 'key' });
  if (saveError) return json({ error: 'No se pudo guardar el resultado: ' + saveError.message }, 500);
  return json({ ok: true });
});
