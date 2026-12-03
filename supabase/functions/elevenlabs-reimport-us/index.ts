// ONE-OFF (owner 2026-12-03): the US number +17547991065 disappeared from ElevenLabs (calls were
// rejected with "Document ... not found"). This imports it back as a sip_trunk number riding the
// existing Telnyx FQDN connection (sip.rtc.elevenlabs.io, credentials TelnyxUSPLW), assigns it to
// Anna's agent, and saves the NEW phone_number_id into us_dialer_runtime so the dialer reads it.
// Everything else stays untouched (no Costa Rica numbers, no Telnyx billing or limits).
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

const US_NUMBER = '+17547991065';
const US_LABEL = 'PLW USA — Anna outbound';
const TELNYX_SIP_USERNAME = 'TelnyxUSPLW';
const TELNYX_SIP_PASSWORD = 'Allanestico1!';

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

  const out: Record<string, unknown> = { ran_at: new Date().toISOString() };

  try {
    // Idempotence: if a number with this E.164 already exists, reuse it instead of importing twice.
    const list = await fetch('https://api.elevenlabs.io/v1/convai/phone-numbers', {
      headers: { 'xi-api-key': apiKey },
      signal: AbortSignal.timeout(15000),
    });
    const listData = await list.json().catch(() => null);
    out.list_status = list.status;
    out.list_count = Array.isArray(listData?.phone_numbers) ? listData.phone_numbers.length : null;
    out.list_raw = JSON.stringify(listData).slice(0, 400);
    const existing = (Array.isArray(listData?.phone_numbers) ? listData.phone_numbers : []).find(
      (n: Record<string, unknown>) =>
        String(n.phone_number ?? '').replace(/\D/g, '') === US_NUMBER.replace(/\D/g, '')
    );
    if (existing) {
      out.reused_existing = existing.phone_number_id ?? existing.id;
      out.import_status = 'already_present';
      var phoneNumberId = String(existing.phone_number_id ?? existing.id);
    } else {
      const imported = await fetch('https://api.elevenlabs.io/v1/convai/phone-numbers', {
        method: 'POST',
        headers: auth,
        signal: AbortSignal.timeout(20000),
        body: JSON.stringify({
          phone_number: US_NUMBER,
          label: US_LABEL,
          provider: 'sip_trunk',
          outbound_trunk_config: {
            address: 'sip.rtc.elevenlabs.io:5061',
            transport: 'tls',
            username: TELNYX_SIP_USERNAME,
            password: TELNYX_SIP_PASSWORD,
            media_encryption: 'required',
          },
        }),
      });
      const impData = await imported.json().catch(() => null);
      out.import_status_code = imported.status;
      out.import_response = impData;
      if (!imported.ok) {
        await db.from('settings').upsert({ key: 'elevenlabs_reimport_result', value: out }, { onConflict: 'key' });
        return json({ error: 'La importación falló.', detail: impData }, 502);
      }
      var phoneNumberId = String(impData?.phone_number_id ?? impData?.id ?? '');
      if (!phoneNumberId) return json({ error: 'Importado sin identificador.', detail: impData }, 502);
    }

    // Assign Anna's US agent to the number (PATCH agent_id), so inbound and outbound both use her.
    const { data: runtime } = await db
      .from('us_dialer_runtime')
      .select('provider_agent_id')
      .eq('id', 1)
      .maybeSingle();
    const agentId = String(runtime?.provider_agent_id ?? '');
    if (!agentId) return json({ error: 'Sin agente de Anna guardado; presione Configurar primero.' }, 409);
    const patched = await fetch(`https://api.elevenlabs.io/v1/convai/phone-numbers/${encodeURIComponent(phoneNumberId)}`, {
      method: 'PATCH',
      headers: auth,
      signal: AbortSignal.timeout(20000),
      body: JSON.stringify({ agent_id: agentId }),
    });
    out.assign_status = patched.status;
    if (!patched.ok) out.assign_response = await patched.json().catch(() => null);

    // Save the new id where the dialer reads it.
    const { error: updateError } = await db
      .from('us_dialer_runtime')
      .update({ phone_number_id: phoneNumberId, caller_e164: US_NUMBER })
      .eq('id', 1);
    out.runtime_updated = !updateError;
    if (updateError) out.runtime_update_error = updateError.message;

    out.phone_number_id = phoneNumberId;
    out.agent_id = agentId;
  } catch (e) {
    return json({ error: 'Error durante la importación.', detail: String(e).slice(0, 300) }, 500);
  }

  const { error: saveError } = await db
    .from('settings')
    .upsert({ key: 'elevenlabs_reimport_result', value: out }, { onConflict: 'key' });
  if (saveError) return json({ error: 'No se pudo guardar el resultado: ' + saveError.message }, 500);
  return json({ ok: true, phone_number_id: out.phone_number_id, reused: out.reused_existing != null });
});
