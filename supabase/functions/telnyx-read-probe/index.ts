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

const fcDataSafe = (d: unknown) => d;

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

  // SIP connections + the US number's connection (for the ElevenLabs re-import), read-only.
  try {
    const conns = await fetch('https://api.telnyx.com/v2/telephony_credentials?page_size=50', {
      headers: auth,
      signal: AbortSignal.timeout(15000),
    });
    const connsData = await conns.json().catch(() => null);
    out.sip_connections_status = conns.status;
    out.sip_connections = Array.isArray(connsData?.data)
      ? (connsData.data as Record<string, unknown>[]).map((c) => ({
          id: c.id,
          connection_name: c.connection_name ?? c.name,
          active: c.active,
          sip_signaling_host: c.sip_signaling_host,
          fqdn: c.fqdn,
          user_name: c.user_name,
          has_password: Boolean(c.password),
          password_field_present: 'password' in c,
          keys: Object.keys(c).join(','),
        }))
      : connsData;
  } catch (e) {
    out.error_sip_connections = String(e).slice(0, 300);
  }

  // The FQDN connection the US number rides on (ElevenLabs re-import needs its host + credentials).
  try {
    const fqdns = await fetch('https://api.telnyx.com/v2/fqdns?page_size=50', {
      headers: auth,
      signal: AbortSignal.timeout(15000),
    });
    const fData = await fqdns.json().catch(() => null);
    out.fqdns_status = fqdns.status;
    out.fqdns = Array.isArray(fData?.data)
      ? (fData.data as Record<string, unknown>[]).map((f) => ({
          id: f.id,
          fqdn: f.fqdn,
          port: f.port,
          connection_id: f.connection_id,
        }))
      : fData;
  } catch (e) {
    out.error_fqdns = String(e).slice(0, 300);
  }

  try {
    const fqdncs = await fetch('https://api.telnyx.com/v2/fqdn_connections?page_size=50', {
      headers: auth,
      signal: AbortSignal.timeout(15000),
    });
    const fcData = await fqdncs.json().catch(() => null);
    out.fqdn_connections_status = fqdncs.status;
    out.fqdn_connections = Array.isArray(fcData?.data) ? fcData.data : fcDataSafe(fcData);
  } catch (e) {
    out.error_fqdn_connections = String(e).slice(0, 300);
  }

  try {
    const nums = await fetch('https://api.telnyx.com/v2/phone_numbers?limit=50', {
      headers: auth,
      signal: AbortSignal.timeout(15000),
    });
    const numsData = await nums.json().catch(() => null);
    out.phone_numbers_status = nums.status;
    out.phone_numbers = Array.isArray(numsData?.data)
      ? (numsData.data as Record<string, unknown>[])
          .filter((n) => String(n.phone_number ?? '').includes('7867330959'))
          .map((n) => ({ id: n.id, phone_number: n.phone_number, connection_id: n.connection_id, status: n.status }))
      : numsData;
  } catch (e) {
    out.error_phone_numbers = String(e).slice(0, 300);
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
