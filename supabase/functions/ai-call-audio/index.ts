import { createClient } from 'npm:@supabase/supabase-js@2';

// Streams the ElevenLabs recording of one AI call (a customer's AI request or one of Anna's
// dental calls) to the agent who owns it, or an admin. Administrators may also request a
// short-lived signed download URL (private storage bucket, 10-minute expiry).
// The API key never leaves the server; nothing about the call is logged.

const corsHeaders = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Methods': 'POST, OPTIONS',
  'Access-Control-Allow-Headers': 'Content-Type, Authorization, X-Client-Info, Apikey',
};
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const EXPORT_BUCKET = 'call-audio-exports';
const SIGN_TTL_SECONDS = 600;

function json(body: unknown, status: number) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { ...corsHeaders, 'Content-Type': 'application/json', 'Cache-Control': 'no-store' },
  });
}

function sessionIdFromJwt(jwt: string): string | null {
  try {
    const payload = JSON.parse(atob(jwt.split('.')[1].replace(/-/g, '+').replace(/_/g, '/')));
    return typeof payload.session_id === 'string' ? payload.session_id : null;
  } catch {
    return null;
  }
}

// Tries each account in order: US calls since 2026-12-03 live on the US account, older ones on
// the original account. "Not in this account" can come back as 404 (deleted/expired recording)
// or as 401/403 (conversation belongs to the other account), so only a 200 stops the search.
async function fetchRecording(apiKeys: string[], conversationId: string) {
  let response!: Response;
  for (const apiKey of apiKeys) {
    response = await fetch(
      `https://api.elevenlabs.io/v1/convai/conversations/${encodeURIComponent(conversationId)}/audio`,
      { headers: { 'xi-api-key': apiKey } }
    );
    if (response.ok) return response;
    await response.body?.cancel();
  }
  return response;
}

Deno.serve(async (req) => {
  if (req.method === 'OPTIONS') return new Response(null, { status: 200, headers: corsHeaders });
  if (req.method !== 'POST') return json({ error: 'Método no permitido.' }, 405);

  const apiKey = Deno.env.get('ELEVENLABS_API_KEY') ?? '';
  if (!apiKey) return json({ error: 'La grabación no está configurada todavía.' }, 503);
  const authorization = req.headers.get('Authorization') ?? '';
  if (!authorization.startsWith('Bearer ')) return json({ error: 'Sesión no válida.' }, 401);
  const token = authorization.slice(7);
  const body = await req.json().catch(() => null);
  const usKey = Deno.env.get('ELEVENLABS_US_API_KEY') ?? '';
  // Third account (2026-12-07): PLW USA — Recepción answers the US number's overflow there.
  const inboundKey = Deno.env.get('ELEVENLABS_INBOUND_API_KEY') ?? '';

  // One call from a prospect's file (2026-12-04): the agent who owns the prospect hears Anna's
  // outbound and remarcador calls too. us_calls is admin-only and remarcador calls are not in
  // it, so the lookup asked "Llamada no encontrada." Access is prospect_ai_calls' own check
  // (owner or administrator) under the caller's session: the call must be on that list.
  if (typeof body?.prospectId === 'string' || typeof body?.conversationId === 'string') {
    const prospectId = String(body?.prospectId ?? '');
    const conversationId = String(body?.conversationId ?? '');
    if (!UUID.test(prospectId) || !/^[A-Za-z0-9_-]{1,100}$/.test(conversationId)) {
      return json({ error: 'Solicitud no válida.' }, 400);
    }
    const userDb = createClient(Deno.env.get('SUPABASE_URL')!, Deno.env.get('SUPABASE_ANON_KEY')!, {
      global: { headers: { Authorization: authorization } },
      auth: { persistSession: false, autoRefreshToken: false },
    });
    const { data: calls, error } = await userDb.rpc('prospect_ai_calls', { p_prospect_id: prospectId });
    // Same answer for "does not exist" and "not yours".
    if (error) {
      return /No autorizado/.test(error.message ?? '')
        ? json({ error: 'Llamada no encontrada.' }, 404)
        : json({ error: 'Sesión no válida.' }, 401);
    }
    const call = (Array.isArray(calls) ? calls : []).find(
      (row: { conversation_id?: string }) => row.conversation_id === conversationId
    ) as { kind?: string } | undefined;
    if (!call) return json({ error: 'Llamada no encontrada.' }, 404);
    // Anna's outbound and remarcador calls live on the US account; inbound ones may be on either.
    const keys = (call.kind === 'entrante' ? [inboundKey, apiKey, usKey] : [usKey, apiKey]).filter(Boolean);
    const upstream = await fetchRecording(keys, conversationId);
    if (!upstream.ok || !upstream.body) {
      console.error('ai-call-audio upstream', upstream.status);
      return upstream.status === 404
        ? json({ error: 'ElevenLabs no tiene grabación de esta llamada.' }, 404)
        : json({ error: 'No se pudo obtener la grabación. Intente de nuevo.' }, 502);
    }
    return new Response(upstream.body, {
      headers: {
        ...corsHeaders,
        'Content-Type': upstream.headers.get('Content-Type') ?? 'audio/mpeg',
        'Cache-Control': 'private, no-store',
      },
    });
  }

  // A customer's AI request, one of Anna's dental calls, one of Anna's US dialer calls,
  // or an admin download request.
  const dental = typeof body?.dentalCallId === 'string';
  const usCall = typeof body?.usCallId === 'string';
  const adminExport = body?.adminExport === true && (dental || usCall);
  const id = dental ? body.dentalCallId : usCall ? body.usCallId : typeof body?.requestId === 'string' ? body.requestId : '';
  if (!UUID.test(id)) return json({ error: 'Solicitud no válida.' }, 400);
  // Anna's US calls start on the US account; everything else (and PLW USA — Recepción's
  // requests, which can be on any of the three) starts on the original one.
  const apiKeys = (usCall ? [usKey, apiKey] : [apiKey, usKey, inboundKey]).filter(Boolean);

  // The caller's own session: row-level security returns the call only to the customer's
  // agent (or, for a dental call, the agent who owns it) or an administrator, and rejects
  // revoked sessions. US dialer calls are admin-only, enforced by the same row-level rules.
  const db = createClient(Deno.env.get('SUPABASE_URL')!, Deno.env.get('SUPABASE_ANON_KEY')!, {
    global: { headers: { Authorization: authorization } },
    auth: { persistSession: false, autoRefreshToken: false },
  });
  const table = dental ? 'dental_calls' : usCall ? 'us_calls' : 'ai_call_requests';
  const { data, error } = await db
    .from(table)
    .select('conversation_id')
    .eq('id', id)
    .maybeSingle();
  if (error) return json({ error: 'Sesión no válida.' }, 401);
  // Same answer for "does not exist" and "not yours".
  if (!data) return json({ error: 'Llamada no encontrada.' }, 404);
  if (!data.conversation_id) return json({ error: 'Esta llamada no tiene grabación.' }, 404);

  if (adminExport) {
    // Only an administrator's current session may mint a download link: the same session
    // resolution the admin console actions use, checked against the service-role view.
    const admin = createClient(
      Deno.env.get('SUPABASE_URL')!,
      Deno.env.get('SUPABASE_SERVICE_ROLE_KEY')!,
      { auth: { persistSession: false, autoRefreshToken: false } }
    );
    const { data: userData } = await admin.auth.getUser(token);
    const sessionId = sessionIdFromJwt(token);
    const { data: resolved } = sessionId
      ? await admin.rpc('resolve_staff_session', {
          p_session_id: sessionId,
          p_auth_user_id: userData?.user?.id ?? '',
        })
      : { data: null };
    const row = Array.isArray(resolved) ? resolved[0] : resolved;
    if (row?.staff_role !== 'admin') return json({ error: 'No autorizado.' }, 403);

    const upstream = await fetchRecording(apiKeys, data.conversation_id);
    if (!upstream.ok || !upstream.body) {
      console.error('ai-call-audio export upstream', upstream.status);
      return upstream.status === 404
        ? json({ error: 'ElevenLabs no tiene grabación de esta llamada.' }, 404)
        : json({ error: 'No se pudo obtener la grabación. Intente de nuevo.' }, 502);
    }
    // Private bucket: objects are only reachable through the short-lived signed URL returned
    // here. Re-exporting the same call replaces its object; nothing about the audio is edited.
    const path = `${id}/original.mp3`;
    const { error: uploadError } = await admin.storage
      .from(EXPORT_BUCKET)
      .upload(path, upstream.body, {
        contentType: upstream.headers.get('Content-Type') ?? 'audio/mpeg',
        upsert: true,
      });
    if (uploadError) {
      console.error('ai-call-audio upload', uploadError.message);
      return json({ error: 'No se pudo preparar la descarga. Intente de nuevo.' }, 500);
    }
    const { data: signed, error: signError } = await admin.storage
      .from(EXPORT_BUCKET)
      .createSignedUrl(path, SIGN_TTL_SECONDS);
    if (signError || !signed) {
      console.error('ai-call-audio sign', signError?.message);
      return json({ error: 'No se pudo preparar la descarga. Intente de nuevo.' }, 500);
    }
    // Housekeeping: drop yesterday's leftovers so the bucket holds at most one file per call.
    const { data: stale } = await admin.storage.from(EXPORT_BUCKET).list(id, { limit: 10 });
    const old = (stale ?? []).filter((f) => f.name !== 'original.mp3');
    if (old.length) {
      await admin.storage.from(EXPORT_BUCKET).remove(old.map((f) => `${id}/${f.name}`));
    }
    return json({ url: signed.signedUrl, expiresIn: SIGN_TTL_SECONDS });
  }

  const upstream = await fetchRecording(apiKeys, data.conversation_id);
  if (!upstream.ok || !upstream.body) {
    console.error('ai-call-audio upstream', upstream.status);
    return upstream.status === 404
      ? json({ error: 'ElevenLabs no tiene grabación de esta llamada.' }, 404)
      : json({ error: 'No se pudo obtener la grabación. Intente de nuevo.' }, 502);
  }
  return new Response(upstream.body, {
    headers: {
      ...corsHeaders,
      'Content-Type': upstream.headers.get('Content-Type') ?? 'audio/mpeg',
      'Cache-Control': 'private, no-store',
    },
  });
});
