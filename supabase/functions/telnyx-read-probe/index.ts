// One-off read-only probe of the Telnyx account: outbound voice profiles and account balance.
// Writes the result into settings so the operator can read it. No writes to Telnyx.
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

  const apiKey = Deno.env.get('TELNYX_API_KEY') ?? '';
  if (!apiKey) return json({ error: 'Falta TELNYX_API_KEY.' }, 503);
  const auth = { Authorization: `Bearer ${apiKey}` };

  const out: Record<string, unknown> = { probed_at: new Date().toISOString() };

  try {
    const profiles = await fetch('https://api.telnyx.com/v2/outbound_voice_profiles', {
      headers: auth,
      signal: AbortSignal.timeout(15000),
    });
    const profilesData = await profiles.json().catch(() => null);
    out.ovp_lookup_status = profiles.status;
    out.outbound_voice_profiles = Array.isArray(profilesData?.data)
      ? (profilesData.data as Record<string, unknown>[]).map((p) => ({
          id: p.id,
          name: p.name,
          daily_spend_limit: p.daily_spend_limit,
          enabled: p.enabled,
          service_plan: p.service_plan,
        }))
      : profilesData;
  } catch (e) {
    out.error_profiles = String(e).slice(0, 300);
  }

  try {
    const balance = await fetch('https://api.telnyx.com/v2/balance', {
      headers: auth,
      signal: AbortSignal.timeout(15000),
    });
    const balanceData = await balance.json().catch(() => null);
    out.balance_lookup_status = balance.status;
    out.balance = balanceData?.data
      ? {
          balance: balanceData.data.balance,
          currency: balanceData.data.currency,
          credit_type: balanceData.data.credit_type,
        }
      : balanceData;
  } catch (e) {
    out.error_balance = String(e).slice(0, 300);
  }

  const body = await req.json().catch(() => ({}) as Record<string, unknown>);
  const conversationId = typeof body.conversationId === 'string' ? body.conversationId : '';

  const { error: upsertError } = await db.from('settings').upsert({ key: 'telnyx_probe_result', value: out }, { onConflict: 'key' });
  if (upsertError) return json({ error: 'No se pudo guardar el resultado: ' + upsertError.message }, 500);

  if (conversationId) {
    const elevenKey = Deno.env.get('ELEVENLABS_API_KEY') ?? '';
    if (!elevenKey) return json({ error: 'Falta ELEVENLABS_API_KEY.' }, 503);
    const convo = await fetch(`https://api.elevenlabs.io/v1/convai/conversations/${encodeURIComponent(conversationId)}`, {
      headers: { 'xi-api-key': elevenKey },
      signal: AbortSignal.timeout(15000),
    });
    const convoData = await convo.json().catch(() => null);
    const raw = convoData as Record<string, unknown> | null;
    const transcriptRaw = raw?.transcript;
    // Transcript entries carry the text under `content` (the `text` field is often empty).
    const transcript = Array.isArray(transcriptRaw)
      ? (transcriptRaw as Record<string, unknown>[])
          .map((t) =>
            `${t.role === 'agent' ? 'Anna' : 'Persona'}: ${String(t.content ?? t.text ?? '').trim()}`
          )
          .filter((line) => !line.endsWith(': '))
          .join('\n')
          .slice(0, 4000)
      : typeof transcriptRaw === 'string'
        ? transcriptRaw.slice(0, 4000)
        : null;
    const { error: convoError } = await db.from('settings').upsert(
      {
        key: 'us_convo_probe_result',
        value: {
          conversation_id: conversationId,
          lookup_status: convo.status,
          agent_name: convoData?.agent_name ?? null,
          transcript: transcript,
          raw_keys: convoData ? Object.keys(convoData as Record<string, unknown>).join(',') : null,
        },
      },
      { onConflict: 'key' }
    );
    if (convoError) return json({ error: 'No se pudo guardar la conversación: ' + convoError.message }, 500);
  }
  return json({ ok: true });
});
