// One-off read-only probe of ElevenLabs: phone numbers, agents, and one outbound-call
// attempt with a known agent and a deliberately invalid phone id. Writes the result into
// settings so the operator can read it. No writes to ElevenLabs.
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
  const get = async (path: string) => {
    try {
      const res = await fetch(`https://api.elevenlabs.io/v1${path}`, {
        headers: auth,
        signal: AbortSignal.timeout(15000),
      });
      return { status: res.status, data: await res.json().catch(() => null) };
    } catch (e) {
      return { status: 0, data: String(e).slice(0, 200) };
    }
  };

  const out: Record<string, unknown> = { probed_at: new Date().toISOString() };

  const numbers = await get('/convai/phone-numbers');
  out.phone_numbers_status = numbers.status;
  out.phone_numbers = Array.isArray(numbers.data?.phone_numbers)
    ? (numbers.data.phone_numbers as Record<string, unknown>[]).map((n) => ({
        id: n.phone_number_id ?? n.id,
        number: n.phone_number,
        label: n.label,
        provider: n.provider,
        assigned_agent: n.assigned_agent,
      }))
    : numbers.data;
  out.stored_us_number_id = 'phnum_9001m8cer0wheacv283zgz91gx3p';

  const { data: runtime } = await db
    .from('us_dialer_runtime')
    .select('provider_agent_id,caller_e164,phone_number_id')
    .eq('id', 1)
    .maybeSingle();
  out.runtime = runtime;

  // Read-only dispatch test: a real agent id (Anna) with a phone id that never exists, so the
  // API returns 400/404 about the PHONE first if the agent is fine — the error text tells us
  // which object ElevenLabs considers missing.
  const agentId = String(runtime?.provider_agent_id ?? 'agent_5001m8csqnrrezqs5bbvg6stt4g8');
  // c7 probe: read the LIVE agent's turn/interruption config so we patch the exact fields.
  const agentRead = await get(`/convai/agents/${encodeURIComponent(agentId)}`);
  out.agent_read_status = agentRead.status;
  if (agentRead.status === 200 && agentRead.data) {
    const c = agentRead.data.conversation_config ?? {};
    out.agent_conversation_keys = Object.keys(c);
    out.agent_keys = Object.keys(agentRead.data.agent ?? {});
    out.agent_turn = c.turn ?? null;
    // ElevenLabs only reads client_events under `conversation`; a top-level list is dropped.
    out.anna_conversation_client_events = c.conversation?.client_events ?? null;
  }
  // Same read-back for PLW USA — Recepción (id in settings key us_reception_agent).
  const { data: reception } = await db
    .from('settings')
    .select('value')
    .eq('key', 'us_reception_agent')
    .maybeSingle();
  const receptionId = String(reception?.value?.agent_id ?? '');
  out.reception_agent_id = receptionId;
  if (receptionId) {
    const receptionRead = await get(`/convai/agents/${encodeURIComponent(receptionId)}`);
    out.reception_read_status = receptionRead.status;
    out.reception_conversation_client_events =
      receptionRead.data?.conversation_config?.conversation?.client_events ?? null;
    out.reception_turn = receptionRead.data?.conversation_config?.turn ?? null;
  }
  const test = await fetch('https://api.elevenlabs.io/v1/convai/sip-trunk/outbound-call', {
    method: 'POST',
    headers: { ...auth, 'Content-Type': 'application/json' },
    signal: AbortSignal.timeout(20000),
    body: JSON.stringify({
      agent_id: agentId,
      agent_phone_number_id: 'phnum_probe_nonexistent',
      to_number: '+13055550100',
    }),
  });
  out.outbound_probe = { status: test.status, body: JSON.stringify(await test.json().catch(() => null)).slice(0, 500) };

  const { error: upsertError } = await db
    .from('settings')
    .upsert({ key: 'elevenlabs_probe_result', value: out }, { onConflict: 'key' });
  if (upsertError) return json({ error: 'No se pudo guardar el resultado: ' + upsertError.message }, 500);
  return json({ ok: true });
});
