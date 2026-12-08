// Public Secretaria IA demo, keyed by the preview token.
// - Live conversation (JSON action status/start): see liveDemo and demoAgent.ts.
// - Scripted turn (typed question or microphone), described below.
//
// Scripted turn:
// A short caller question is transcribed (Scribe v2), classified into a fixed opaque
// answer id, and answered with the same approved line the visitor sees. PLW stores neither
// the audio nor the transcript, and the transcript is never spoken. ElevenLabs keeps the
// request under the account's normal retention: zero-retention (enable_logging=false, a
// query parameter) is enterprise-only, so it is not requested here.

import { createClient } from 'npm:@supabase/supabase-js@2';
import {
  allowedOrigin,
  audioResponse,
  cacheKey,
  corsPreflight,
  json,
  normalizeToken,
  parseConverseRequest,
  rateKey,
  windowBucket,
} from './rules.ts';
import { KIKE_TOKEN, fetchKikeDraft } from './kikeDraft.ts';
import {
  DEMO_AGENT_VERSION,
  DEMO_CLOSING,
  DEMO_LIMITS,
  DEMO_NOTICE,
  DEMO_SETTINGS_KEY,
  DEMO_USED_UP,
  demoAgentConfig,
  demoVariables,
} from './demoAgent.ts';
import {
  buildConverse,
  classifyTranscript,
  type AnswerContext,
  type ConverseId,
} from './grounding.ts';

// Owner, 2026-12-08: the demo runs on the call center's ElevenLabs account (the one PLW USA —
// Recepción answers on, ELEVENLABS_INBOUND_API_KEY), not the old Costa Rica account.
// Same verified voice profile as plw-tourism-voice (see scripts/lib/verifyElevenModel.mjs).
const MODEL = Deno.env.get('ELEVENLABS_TTS_MODEL') ?? 'eleven_multilingual_v2';
// ELEVENLABS_PREVIEW_VOICE_ID was never set, so every demo spoke with a stock English voice.
// Without the secret, use PLW's configured ElevenLabs voice (the one Anna calls with).
async function previewVoiceId(db: ReturnType<typeof createClient>): Promise<string> {
  const configured = Deno.env.get('ELEVENLABS_PREVIEW_VOICE_ID');
  if (configured) return configured;
  const { data } = await db.from('ai_outbound_settings').select('voice_id').eq('id', 1).maybeSingle();
  return typeof data?.voice_id === 'string' && data.voice_id ? data.voice_id : '21m00Tcm4TlvDq8ikWAM';
}
const RATE_LIMIT = 20; // requests per minute per preview link
const STT_URL = 'https://api.elevenlabs.io/v1/speech-to-text';
const STT_MODEL = 'scribe_v2';

interface DraftRow {
  business_name: string | null;
  locale: string | null;
  category: string | null;
  services: unknown;
  highlight: string | null;
  description: string | null;
  faqs: unknown;
  facts: unknown;
  secretary_name: string | null;
  secretary_type: string | null;
}

function contextFromDraft(row: DraftRow): AnswerContext {
  return {
    businessName: row.business_name ?? '',
    locale: row.locale ?? '',
    category: row.category ?? '',
    services: Array.isArray(row.services) ? row.services.filter((s) => typeof s === 'string') : [],
    highlight: row.highlight ?? '',
    description: row.description ?? '',
    faqs: Array.isArray(row.faqs)
      ? (row.faqs as { question?: unknown; answer?: unknown }[])
          .filter(
            (faq): faq is { question: string; answer: string } =>
              typeof faq?.question === 'string' && typeof faq?.answer === 'string'
          )
          .map((faq) => ({ question: faq.question, answer: faq.answer }))
      : [],
    facts: Array.isArray(row.facts)
      ? (row.facts as { label?: unknown; value?: unknown }[]).filter(
          (fact): fact is { label: string; value: string } =>
            typeof fact?.label === 'string' && typeof fact?.value === 'string'
        )
      : [],
    secretary:
      typeof row.secretary_name === 'string' && row.secretary_name.trim() !== ''
        ? {
            businessName: row.secretary_name,
            businessType: typeof row.secretary_type === 'string' ? row.secretary_type : '',
          }
        : undefined,
  };
}

// Scribe v2 transcription. The audio bytes go to ElevenLabs only; PLW stores nothing.
async function transcribe(
  audio: Uint8Array,
  apiKey: string,
  language: 'es' | 'en' | 'zh' | 'auto'
): Promise<{ ok: true; text: string } | { ok: false; status: number; error: string }> {
  const form = new FormData();
  form.append('model_id', STT_MODEL);
  form.append(
    'file',
    new Blob([audio.buffer.slice(audio.byteOffset, audio.byteOffset + audio.byteLength)], {
      type: 'application/octet-stream',
    }),
    'turn.webm'
  );
  if (language !== 'auto') form.append('language_code', language === 'zh' ? 'zh' : language);

  let response: Response;
  try {
    response = await fetch(STT_URL, {
      method: 'POST',
      headers: { 'xi-api-key': apiKey },
      body: form,
    });
  } catch (cause) {
    console.error('plw-secretary-converse stt fetch', cause);
    return { ok: false, status: 502, error: 'El reconocimiento de voz no está disponible.' };
  }
  if (response.status === 401 || response.status === 403) {
    return {
      ok: false,
      status: 503,
      error: 'El reconocimiento de voz no está disponible. Puede escribir su pregunta.',
    };
  }
  if (!response.ok) {
    console.error('plw-secretary-converse stt status', response.status);
    return { ok: false, status: 502, error: 'El reconocimiento de voz no está disponible.' };
  }
  const payload = await response.json();
  const text = typeof payload?.text === 'string' ? payload.text.trim().slice(0, 300) : '';
  if (!text) return { ok: false, status: 400, error: 'No se entendió la grabación. Intente de nuevo.' };
  return { ok: true, text };
}

async function synthesize(text: string, apiKey: string, voiceId: string): Promise<Uint8Array | null> {
  let response: Response;
  try {
    response = await fetch(`https://api.elevenlabs.io/v1/text-to-speech/${encodeURIComponent(voiceId)}`, {
      method: 'POST',
      headers: {
        'xi-api-key': apiKey,
        'Content-Type': 'application/json',
        Accept: 'audio/mpeg',
      },
      body: JSON.stringify({ text, model_id: MODEL, output_format: 'mp3_44100_128' }),
    });
  } catch (cause) {
    console.error('plw-secretary-converse tts fetch', cause);
    return null;
  }
  if (!response.ok) {
    console.error('plw-secretary-converse tts status', response.status);
    return null;
  }
  return new Uint8Array(await response.arrayBuffer());
}

type Db = ReturnType<typeof createClient>;
const serviceDb = (): Db =>
  createClient(Deno.env.get('SUPABASE_URL')!, Deno.env.get('SUPABASE_SERVICE_ROLE_KEY')!, {
    auth: { persistSession: false, autoRefreshToken: false },
  });

/** Per-minute counter in plw_voice_rate. Read-then-write: a burst can pass by one or two. */
async function rateLimited(db: Db, key: string, limit: number): Promise<boolean> {
  const bucket = windowBucket();
  const { data: hit } = await db
    .from('plw_voice_rate')
    .select('hit_count')
    .match({ rate_key: key, window_bucket: bucket })
    .maybeSingle();
  const count = hit?.hit_count ?? 0;
  if (count >= limit) return true;
  await db
    .from('plw_voice_rate')
    .upsert({ rate_key: key, window_bucket: bucket, hit_count: count + 1 }, { onConflict: 'rate_key,window_bucket' });
  return false;
}

const AGENTS_API = 'https://api.elevenlabs.io/v1/convai';

/** The shared demo agent, created or re-PATCHed whenever DEMO_AGENT_VERSION or the voice changes. */
async function ensureDemoAgent(db: Db, apiKey: string, voiceId: string): Promise<string | null> {
  const { data } = await db.from('settings').select('value').eq('key', DEMO_SETTINGS_KEY).maybeSingle();
  const saved = (data?.value ?? {}) as { agent_id?: string; version?: string; voice_id?: string };
  if (saved.agent_id && saved.version === DEMO_AGENT_VERSION && saved.voice_id === voiceId) return saved.agent_id;

  const send = (path: string, method: string) =>
    fetch(`${AGENTS_API}${path}`, {
      method,
      headers: { 'xi-api-key': apiKey, 'Content-Type': 'application/json' },
      body: JSON.stringify(demoAgentConfig(voiceId)),
      signal: AbortSignal.timeout(20000),
    });
  // ponytail: two very first demo starts at the same instant can each create an agent (one is
  // left unused in ElevenLabs); add a lock here if that ever shows up.
  let agentId = saved.agent_id ?? null;
  let response = agentId ? await send(`/agents/${encodeURIComponent(agentId)}`, 'PATCH') : null;
  if (!response || response.status === 404) {
    response = await send('/agents/create', 'POST');
    agentId = response.ok ? ((await response.json().catch(() => null))?.agent_id ?? null) : null;
  }
  if (!response.ok || typeof agentId !== 'string') {
    console.error('secretary demo agent', response.status, (await response.text().catch(() => '')).slice(0, 300));
    return null;
  }
  await db.from('settings').upsert(
    {
      key: DEMO_SETTINGS_KEY,
      value: { agent_id: agentId, version: DEMO_AGENT_VERSION, voice_id: voiceId },
      updated_at: new Date().toISOString(),
    },
    { onConflict: 'key' }
  );
  return agentId;
}

/**
 * The draft behind a preview token, and how its demo sessions are counted and claimed: a Call
 * Center sample (prospect_site_drafts, counted per draft) or a Kike Code preview ("kike-<token>",
 * read from Kike's public preview, counted per token).
 */
async function loadDraft(db: Db, token: string) {
  if (KIKE_TOKEN.test(token)) {
    const { data, error } = await fetchKikeDraft(token);
    if (error) console.error('plw-secretary-converse kike draft', error);
    return {
      draft: data as DraftRow | null,
      error,
      sessions: { column: 'kike_token', value: token },
      claim: (limit: number) => db.rpc('claim_secretary_kike_demo_session', { p_token: token, p_limit: limit }),
    };
  }
  const { data, error } = await db
    .from('prospect_site_drafts')
    .select('id, business_name, locale, category, services, highlight, description, faqs, facts, secretary_name, secretary_type')
    .eq('preview_token', token)
    .maybeSingle();
  const draft = data as (DraftRow & { id: string }) | null;
  const id = draft?.id ?? ''; // only used once a draft was found
  return {
    draft: draft as DraftRow | null,
    error,
    sessions: { column: 'draft_id', value: id },
    claim: (limit: number) => db.rpc('claim_secretary_demo_session', { p_draft_id: id, p_limit: limit }),
  };
}

/**
 * Live demo, JSON {action: 'status' | 'start', token}. status: the notice and how many
 * conversations are left. start: claims one of the DEMO_LIMITS.conversations and returns a
 * one-conversation ElevenLabs token plus the business variables for Conversation.startSession.
 */
async function liveDemo(action: 'status' | 'start', rawToken: unknown, origin: string): Promise<Response> {
  const token = normalizeToken(rawToken);
  if (!token) return json({ error: 'Solicitud no válida.' }, 400, origin);
  const db = serviceDb();
  if (await rateLimited(db, rateKey(`demo:${token}`), 10)) {
    return json({ error: 'Demasiadas solicitudes. Intente en un momento.' }, 429, origin);
  }
  const { draft, error, sessions, claim: claimSession } = await loadDraft(db, token);
  if (error) return json({ error: 'Secretaria no disponible.' }, 502, origin);
  if (!draft) return json({ error: 'Vista previa no encontrada.' }, 404, origin);

  const { count } = await db
    .from('plw_secretary_demo_sessions')
    .select('id', { count: 'exact', head: true })
    .eq(sessions.column, sessions.value);
  const remaining = Math.max(0, DEMO_LIMITS.conversations - (count ?? 0));
  const shared = { notice: DEMO_NOTICE, closing: DEMO_CLOSING, limits: DEMO_LIMITS };
  if (action === 'status') return json({ ...shared, remaining }, 200, origin);
  const usedUp = json({ ...shared, allowed: false, remaining: 0, message: DEMO_USED_UP }, 200, origin);
  if (remaining === 0) return usedUp;

  const apiKey = Deno.env.get('ELEVENLABS_INBOUND_API_KEY');
  const agentId = apiKey ? await ensureDemoAgent(db, apiKey, await previewVoiceId(db)) : null;
  if (!apiKey || !agentId) {
    return json({ error: 'La demostración no está disponible en este momento.' }, 503, origin);
  }
  const { data: claim, error: claimError } = await claimSession(DEMO_LIMITS.conversations);
  if (claimError) return json({ error: 'Secretaria no disponible.' }, 502, origin);
  if (!claim?.allowed) return usedUp;

  const tokenResponse = await fetch(
    `${AGENTS_API}/conversation/token?agent_id=${encodeURIComponent(agentId)}`,
    { headers: { 'xi-api-key': apiKey }, signal: AbortSignal.timeout(15000) }
  ).catch(() => null);
  const issued = tokenResponse?.ok ? await tokenResponse.json().catch(() => null) : null;
  if (typeof issued?.token !== 'string') {
    // Give the conversation back: the visitor never got to talk.
    await db.from('plw_secretary_demo_sessions').delete().eq('id', claim.id);
    return json({ error: 'No se pudo iniciar la demostración. Intente de nuevo.' }, 502, origin);
  }
  if (typeof issued.conversation_id === 'string' && /^[A-Za-z0-9_-]{1,100}$/.test(issued.conversation_id)) {
    await db.from('plw_secretary_demo_sessions').update({ conversation_id: issued.conversation_id }).eq('id', claim.id);
  }
  return json(
    {
      ...shared,
      allowed: true,
      remaining: DEMO_LIMITS.conversations - claim.used,
      conversationToken: issued.token,
      dynamicVariables: demoVariables(draft),
    },
    200,
    origin
  );
}

Deno.serve(async (req) => {
  const origin = allowedOrigin(req);
  if (req.method === 'OPTIONS') return corsPreflight(req);
  if (req.method !== 'POST') return json({ error: 'Método no permitido.' }, 405, origin);

  // Live demo actions are JSON; read them from a clone so the scripted question path
  // below can still consume the original body.
  if ((req.headers.get('Content-Type') ?? '').includes('application/json')) {
    const peek = await req.clone().json().catch(() => null);
    if (peek?.action === 'status' || peek?.action === 'start') {
      return await liveDemo(peek.action, peek.token, origin);
    }
  }

  const parsed = await parseConverseRequest(req);
  if (!parsed) return json({ error: 'Solicitud no válida.' }, 400, origin);

  const db = serviceDb();

  if (await rateLimited(db, rateKey(parsed.token), RATE_LIMIT)) {
    return json({ error: 'Demasiadas solicitudes. Intente en un momento.' }, 429, origin);
  }

  // Public unlisted preview: resolve the active draft by token only. No staff data.
  const { draft: row, error: lookupError } = await loadDraft(db, parsed.token);
  if (lookupError) return json({ error: 'Secretaria no disponible.' }, 502, origin);
  if (!row) return json({ error: 'Vista previa no encontrada.' }, 404, origin);

  // Resolve the question: microphone audio via Scribe, or the typed text directly.
  let transcript = parsed.text;
  if (!transcript && parsed.audio) {
    if (parsed.audio.byteLength === 0) {
      return json({ error: 'La grabación llegó vacía. Intente de nuevo.' }, 400, origin);
    }
    const apiKey = Deno.env.get('ELEVENLABS_INBOUND_API_KEY');
    if (!apiKey) {
      return json(
        { error: 'El reconocimiento de voz no está disponible. Puede escribir su pregunta.', unavailable: 'stt' },
        503,
        origin
      );
    }
    const stt = await transcribe(parsed.audio, apiKey, parsed.language);
    if (!stt.ok) return json({ error: stt.error, unavailable: stt.status === 503 ? 'stt' : undefined }, stt.status, origin);
    transcript = stt.text;
  }

  // Classify into a fixed opaque id; only the approved reply line is spoken or shown.
  const ctx = contextFromDraft(row);
  const answerId: ConverseId = classifyTranscript(transcript, ctx);
  const replyLang = parsed.language === 'zh' || parsed.language === 'auto' ? 'es' : parsed.language;
  let text = buildConverse(answerId, replyLang, ctx);
  if (!text) text = buildConverse('conv-fallback', replyLang, ctx);
  if (!text) return json({ error: 'Respuesta no disponible.' }, 404, origin);

  const voiceId = await previewVoiceId(db);
  const ckey = cacheKey(MODEL, voiceId, replyLang, text);
  const { data: cached } = await db
    .from('plw_voice_cache')
    .select('audio_base64')
    .eq('cache_key', ckey)
    .maybeSingle();

  const apiKey = Deno.env.get('ELEVENLABS_INBOUND_API_KEY');
  let mp3: Uint8Array | null = null;
  if (cached?.audio_base64) {
    mp3 = Uint8Array.from(atob(cached.audio_base64), (ch) => ch.charCodeAt(0));
  } else if (apiKey) {
    mp3 = await synthesize(text, apiKey, voiceId);
    if (mp3) {
      // Chunked base64: spreading the whole buffer into String.fromCharCode overflows
      // the stack for longer audio, which surfaced as a bare 500.
      let binary = '';
      const CHUNK = 0x8000;
      for (let i = 0; i < mp3.length; i += CHUNK) {
        binary += String.fromCharCode(...mp3.subarray(i, i + CHUNK));
      }
      const base64 = btoa(binary);
      await db
        .from('plw_voice_cache')
        .upsert({ cache_key: ckey, audio_base64: base64 }, { onConflict: 'cache_key' });
    }
  }

  if (!mp3) {
    // Text fallback: the visitor still sees the approved reply even without audio.
    return json({ answerId, text, audio: false }, 200, origin);
  }
  return audioResponse(mp3, origin);
});
