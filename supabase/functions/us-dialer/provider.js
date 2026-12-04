// US campaign ElevenLabs agent config. Copies the verified tourism agent shape (no shared
// imports between edge functions) with the bilingual US prompt, US timezone. Since 2026-11-27
// there is NO transfer_to_number on the US agent: the only next step after interest is a
// 10-minute PLW call, agreed on any future day up to 45 days out (owner, 2026-12-02), so no
// live-agent availability is ever needed.
import {
  US_FIRST_MESSAGE,
  US_VOICE_MODEL,
  US_LLM,
  US_REASONING_EFFORT,
  US_VOICE_ES,
  US_VOICE_EN,
  US_SCRIPT_VERSION,
  usPrompt,
} from './usScript.js';

const LEAD_SOURCES = {
  'elclasificado.com': 'El Clasificado',
  'usdirectory.com': 'un directorio de negocios en internet',
};

/**
 * What Anna says about where she found the business, from us_leads.consent_ref /
 * consent_ref_note ("elclasificado.com · Los Angeles, CA"). Empty when unknown: the prompt
 * then falls back to "vi su negocio en línea". Never claims a source the lead does not have.
 */
export function usLeadSource(ref, note) {
  const haystack = `${ref ?? ''} ${note ?? ''}`.toLowerCase();
  for (const [site, label] of Object.entries(LEAD_SOURCES)) if (haystack.includes(site)) return label;
  return '';
}

/**
 * Why Anna calls, as the end of "Le llamo porque …", from where the lead was found
 * (us_leads.consent_ref_note starts with the site: "elclasificado.com · Los Angeles, CA").
 * Never empty: ElevenLabs needs every variable the prompt names.
 */
// Anna's greeting names the lead's REAL trade (owner, 2026-12-02): the lead's
// business_type wins; otherwise it is guessed from the business name; empty means Anna asks
// "¿Qué tipo de servicio ofrecen?" instead of guessing (never a default "plomería").
const TRADES = [
  ['plomer', 'plomería'],
  ['handyman', 'handyman'],
  ['rootor', 'reparación de techos'],
  ['roof', 'reparación de techos'],
  ['techos', 'reparación de techos'],
  ['electr', 'electricidad'],
  ['air cond', 'aire acondicionado'],
  ['hvac', 'clima'],
  ['ac repair', 'aire acondicionado'],
  ['heating', 'calefacción'],
  ['landscap', 'jardinería'],
  ['lawn', 'jardinería'],
  ['jardin', 'jardinería'],
  ['gardening', 'jardinería'],
  ['pintur', 'pintura'],
  ['paint', 'pintura'],
  ['clean', 'limpieza'],
  ['limp', 'limpieza'],
  ['maid', 'limpieza'],
  ['construc', 'construcción'],
  ['remodel', 'remodelación'],
  ['reparac', 'reparaciones'],
  ['repair', 'reparaciones'],
  ['lock', 'cerrajería'],
  ['garage', 'puertas de garaje'],
  ['moving', 'mudanzas'],
  ['mudan', 'mudanzas'],
  ['tree', 'poda de árboles'],
  ['pest', 'control de plagas'],
  ['plaga', 'control de plagas'],
  ['fumig', 'fumigación'],
  ['tile', 'azulejos'],
  ['drywall', 'drywall'],
  ['floor', 'pisos'],
  ['piso', 'pisos'],
  ['glass', 'vidrios'],
  ['auto', 'taller automotriz'],
  ['mecan', 'taller automotriz'],
  ['taller', 'taller automotriz'],
  ['llanter', 'llantas'],
  ['tire', 'llantas'],
  ['tow', 'grúas'],
  ['grua', 'grúas'],
  ['carpinter', 'carpintería'],
  ['carpentr', 'carpintería'],
  ['herrer', 'herrería'],
  ['soldad', 'soldadura'],
  ['weld', 'soldadura'],
  ['pool', 'piscinas'],
  ['piscina', 'piscinas'],
  ['albañil', 'albañilería'],
];
export function usBusinessType(businessType, businessName = '') {
  const declared = String(businessType ?? '').trim();
  if (declared && declared.toLowerCase() !== 'servicios') return declared;
  const name = String(businessName ?? '').toLowerCase();
  for (const [needle, trade] of TRADES) if (name.includes(needle)) return trade;
  return '';
}

export function usCallReason(source, businessType) {
  // The lead's REAL source only (owner 2026-12-03): "El Clasificado" is said ONLY when the lead
  // really came from there; anything else stays generic ("vi su negocio en línea"). Spaces are
  // stripped before matching so the label "El Clasificado" matches the site "elclasificado.com".
  const key = String(source ?? '').toLowerCase().replace(/\s+/g, '');
  const type = String(businessType ?? '').trim().toLowerCase();
  if (key.includes('elclasificado'))
    return `vi su anuncio${type ? ` de ${type}` : ''} en El Clasificado`;
  if (key.includes('usdirectory') || key.includes('directorio'))
    return `vi su negocio${type ? ` de ${type}` : ''} en un directorio de negocios en internet`;
  return 'quería hacerle una pregunta rápida sobre las llamadas de su negocio';
}

const ELEVENLABS_ROOT = 'https://api.elevenlabs.io/v1/convai';

export async function providerRequest(
  apiKey,
  path,
  body,
  fetchImpl = fetch,
  method = body ? 'POST' : 'GET',
  timeoutMs = 18000
) {
  const response = await fetchImpl(ELEVENLABS_ROOT + path, {
    method,
    headers: { 'xi-api-key': apiKey, 'Content-Type': 'application/json' },
    signal: AbortSignal.timeout(timeoutMs),
    ...(body ? { body: JSON.stringify(body) } : {}),
  });
  return {
    ok: response.ok,
    status: response.status,
    data: await response.json().catch(() => null),
  };
}

export function sanitizeProviderError(data) {
  const detail = data?.detail;
  if (typeof detail === 'string') return [{ field: '', type: '', message: detail.slice(0, 160) }];
  if (detail && typeof detail === 'object' && !Array.isArray(detail))
    return [
      {
        field: '',
        type: String(detail.status ?? '').slice(0, 80),
        message: String(detail.message ?? JSON.stringify(detail)).slice(0, 300),
      },
    ];
  if (!detail && typeof data?.message === 'string')
    return [{ field: '', type: '', message: data.message.slice(0, 300) }];
  if (!Array.isArray(detail)) return [];
  return detail.slice(0, 8).map((item) => ({
    field: (Array.isArray(item?.loc) ? item.loc : [])
      .filter((part) => typeof part === 'string' || typeof part === 'number')
      .slice(0, 6)
      .map(String)
      .join('.')
      .slice(0, 160),
    type: String(item?.type ?? '').slice(0, 80),
    message: String(item?.msg ?? '').slice(0, 160),
  }));
}

// Full NANP normalization for the US campaign: optional 1 country code, exactly 10 valid
// digits, area and exchange not starting with 0/1. Returns E.164 or null.
export function normalizeUsPhone(input) {
  const digits = String(input ?? '').replace(/\D/g, '');
  const national = digits.length === 11 && digits.startsWith('1') ? digits.slice(1) : digits;
  return /^[2-9]\d{2}[2-9]\d{6}$/.test(national) ? `+1${national}` : null;
}

// The ElevenLabs id of an imported number. ElevenLabs keeps the number as typed at import
// ("+1 213 555 0100", "12135550100"...), so both sides are normalized before comparing.
export function findPhoneNumberId(list, e164) {
  const wanted = normalizeUsPhone(e164);
  const match = wanted && (Array.isArray(list) ? list : []).find((n) => normalizeUsPhone(n?.phone_number) === wanted);
  return typeof match?.phone_number_id === 'string' ? match.phone_number_id : null;
}

// True when the raw digits already carry the US country code exactly once (11 digits).
export function looksLikeUsWithCountryCode(input) {
  const digits = String(input ?? '').replace(/\D/g, '');
  return digits.length === 11 && digits.startsWith('1') && /^[2-9]/.test(digits.slice(1));
}

// Our side refused the call, not the business: Telnyx SIP 403 (account frozen, channel limit) or
// ElevenLabs closing with "agent not available" (no credits, 12-01). Two daily refusals in a row
// pause the campaign; a channel refusal never does (owner 2026-12-02).
export function isLineRefusal(message) {
  return (
    typeof message === 'string' &&
    /SIP 403|403 Forbidden|AI agent you are trying to reach is not available/i.test(message)
  );
}

// Which side refused us: 'channel' = every Telnyx line is busy (403 "channel limit exceeded",
// D2/D3) — the runner waits 30 s and retries with fewer lines, never a pause; 'daily' = the
// outbound profile hit its daily limit (D7) or ElevenLabs ran out of credits — two in a row
// pause the campaign and the alert names the cause. Anything else is the lead's own line.
export function usRefusalKind(message) {
  const text = String(message ?? '');
  // D24: that number's per-minute price is above the outbound profile's max destination rate.
  // It is the lead's own line, not ours: it never pauses the campaign (it still says SIP 403).
  if (/destination rate limit/i.test(text)) return '';
  if (/channel limit/i.test(text)) return 'channel';
  if (/SIP 403|403 Forbidden|Daily OB profile limit|AI agent you are trying to reach is not available/i.test(text))
    return 'daily';
  return '';
}

export function providerReason(result, timeoutSeconds) {
  if (!result?.status) return ` (sin respuesta del proveedor en ${timeoutSeconds} s)`;
  const message =
    typeof result.data?.message === 'string'
      ? result.data.message
      : sanitizeProviderError(result.data)
          .map((item) => [item.field, item.message].filter(Boolean).join(': '))
          .join('; ');
  const text = message.replace(/\s+/g, ' ').trim().slice(0, 200);
  return ` (HTTP ${result.status}${text ? `: ${text}` : ''})`;
}


const LANGUAGE_TOOL = {
  type: 'system',
  name: 'language_detection',
  description:
    'Cambia el idioma solo cuando la persona hable otro idioma o pida cambiar, y vuelve al español cuando hable español. Nunca cambies por el menú automático ni por una sola palabra.',
  params: { system_tool_type: 'language_detection' },
};

const SKIP_TURN_TOOL = {
  type: 'system',
  name: 'skip_turn',
  description:
    'Quédate en silencio sin decir nada: esperas, música de espera, grabaciones o menús automáticos, y mientras te dictan un correo o un número que aún no termina.',
  params: { system_tool_type: 'skip_turn' },
};
const KEYPAD_TOOL = {
  type: 'system',
  name: 'play_keypad_touch_tone',
  description:
    'Marca una opción de un menú automático en inglés o español: ventas, reservaciones, operadora o recepción, según lo que pida el menú.',
  params: { system_tool_type: 'play_keypad_touch_tone' },
};
// No transfer_to_number: the US flow never hands the call to a live agent.
const BUILT_IN_TOOLS = ['end_call', 'voicemail_detection', 'language_detection', 'skip_turn', 'play_keypad_touch_tone'];

// Owner 2026-12-04 c6 (point 4): with 'eager' Anna restarted the greeting on every
// "hola/¿aló?/sí" — she now waits for a fuller answer before jumping in ('patient').
// c10 cost pass (2026-12-04): speculative start is OFF. ElevenLabs: it "starts generating LLM
// responses during silence before full turn confidence is reached ... May increase LLM costs",
// and with 'patient' every pause drafted a reply that was then thrown away. The model was ~43%
// of the credits on 12-03. The first sentence is precomputed (c9), so the opening stays instant.
// c10 silence cutoff (owner, 2026-12-04: 45 s, same as the call-screener wait in the prompt):
// ElevenLabs hangs up itself 45 s after the other side last spoke — dead air, hold music, a
// line nobody picked up. ElevenLabs' field is turn.silence_end_call_timeout, in SECONDS (default
// -1 = never). It is NOT under `conversation`: a `conversation.silence_end_call_timeout_ms` sent
// on 12-04 was silently dropped by ElevenLabs, like the c7 top-level client_events.
// c10-3 (owner, 2026-12-04): 'patient' → 'normal' (ElevenLabs' default, between eager and
// patient). With 'patient' Anna only acted once a voicemail greeting had ENDED: the greeting
// starts ~3 s in and says "leave a message" / "buzón de voz" in its first words, yet she hung
// up 12 s later (voicemails = 55% of answered calls, 38% of credits on 12-03/04). 'normal' ends
// the turn at the greeting's first sentence pause, so voicemail_detection fires sooner. 'eager'
// stays out: it made Anna restart the greeting on every "hola/¿aló?/sí" (c6). To roll back,
// set 'patient' again and bump US_SCRIPT_VERSION.
export const SILENCE_END_CALL_S = 45;
const BASIC_TURN = { turn_eagerness: 'normal', speculative_turn: false, silence_end_call_timeout: SILENCE_END_CALL_S };
const IGNORED_REPLIES = [
  'sí', 'si', 'ajá', 'aja', 'mhm', 'ujum', 'ok', 'okey', 'ya', 'bueno', 'claro', 'listo',
  'perfecto', 'gracias', 'muchas gracias', 'yes', 'yeah', 'sure', 'uh-huh',
];
const TURN = { ...BASIC_TURN, turn_timeout: 10, interruption_ignore_terms: IGNORED_REPLIES };

// Owner 2026-12-04 c7 (point 3): Anna was cut off every time the person spoke over her. With only
// an on/off switch, interruptions are DISABLED (the 'interruption' client event is removed — the
// docs' own advice when completing the sentence is critical), and transcribe_on_disabled_interruptions
// keeps whatever the person said while she speaks, so she answers it right after finishing the
// sentence instead of ignoring it. "No me llame más" is answered as soon as the sentence ends.
export const CLIENT_EVENTS_WITHOUT_INTERRUPTION = [
  'conversation_initiation_metadata',
  'asr_initiation_metadata',
  'ping',
  'audio',
  'user_transcript',
  'tentative_user_transcript',
  'agent_response',
  'agent_response_correction',
  'client_tool_call',
  'mcp_tool_call',
  'mcp_connection_status',
  'agent_tool_request',
  'agent_tool_response',
  'agent_tool_response_full_payload',
  'agent_response_metadata',
  'vad_score',
  'agent_chat_response_part',
  'client_error',
  'guardrail_triggered',
  'dtmf_request',
  'agent_response_complete',
  'context_usage',
  'agent_speaker',
  'internal_turn_probability',
  'internal_tentative_agent_response',
];
const INTERRUPTION_OFF_TURN = { ...TURN, transcribe_on_disabled_interruptions: true };

const isTrue = (value) => value === true || String(value).trim().toLowerCase() === 'true';
const EMAIL_PATTERN = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

const detail = (description) => ({
  type: 'string',
  description: `${description} Write it in the language the person used. Leave empty if it was not said in the call; never guess.`,
});
const DETAIL_FIELDS = {
  plw_contact_name: detail('Name of the person Anna spoke with.'),
  plw_contact_role: detail('Their role, e.g. owner, manager, receptionist.'),
  plw_email_requested: detail("Return the string true only when the person explicitly asked for material by email. Otherwise leave empty."),
  plw_contact_email: {
    type: 'string',
    description: "Email the person agreed PLW should send the presentation and free-website proposal to, lowercase, with @ and dots. Use the version confirmed letter by letter; empty if they never gave one or it was not confirmed.",
  },
  plw_callback_phone: detail('Phone number the person asked PLW to call back, digits only.'),
  plw_interest: detail('What the person showed interest in, one short sentence.'),
  plw_objections: detail('Objections raised, short list.'),
  plw_notes: detail('Other important notes for the PLW specialist, briefly.'),
  plw_language: detail("Language the conversation settled on: 'es' for Spanish, 'en' for English, empty if unclear."),
  plw_callback_date: {
    type: 'string',
    description: 'Callback day as YYYY-MM-DD, only if the person confirmed that exact day for an authorized business callback, any future day up to 45 days out. Anna repeats the weekday, day and month when confirming: use that day and month. Empty if only suggested or unknown.',
  },
  plw_callback_clock: {
    type: 'string',
    description: 'Callback time as HH:MM (24 hours, business local time), only if confirmed in this call. Empty if only suggested or unknown.',
  },
  plw_callback_confirmed: {
    type: 'string',
    description: "'true' only if both day and time were confirmed by the person; 'false' otherwise.",
  },
  // Owner 2026-12-04 c8 (point 8): when the person accepts the small close, the demo number is
  // TEXTED, not emailed — the SQL turns this into the 'Mandar texto con el número de demo' task.
  plw_text_requested: detail(
    "Return the string true only when the person accepted Anna's text with the demo number ('¿Le mando un texto...?'). Otherwise leave empty."
  ),
};
const OUTCOME_FIELD = {
  plw_outcome: {
    type: 'string',
    description:
      'Exactly one code for how the call ended: APPOINTMENT_CONFIRMED, ' +
      'INTERESTED_FOLLOW_UP, EMAIL_INFO_REQUESTED, CALLBACK_REQUESTED, RECEPTIONIST_CONTACT, ' +
      'DECISION_MAKER_UNAVAILABLE, NOT_INTERESTED, DO_NOT_CALL, WRONG_NUMBER, NO_ANSWER, ' +
      'VOICEMAIL, SCREENED, IVR_NO_HUMAN, TECHNICAL_FAILURE. ' +
      // 2026-12-04 c10-2: c6 replaced VOICEMAIL with SCREENED in this list, so from 12-04 02h UTC
      // voicemails were labeled NO_ANSWER or IVR_NO_HUMAN (and one IVR_NO_HUMAN stops a lead for good).
      "Use VOICEMAIL when a voicemail box or answering machine answered (a recorded greeting such as 'leave a message', " +
      "'not available', 'at the tone', 'mailbox is full', 'forwarded to an automated voice messaging system') and no person spoke. " +
      "Use SCREENED only for a call screener (Google/iPhone: 'state your name and the reason for your call') where no person came on. " +
      'Use NO_ANSWER only when nothing answered at all. ' +
      'Use CALLBACK_REQUESTED only when a PLW callback ' +
      'on a confirmed future day (up to 45 days out) was explicitly agreed by the person. Use DEMO_SCHEDULED only when the person confirmed ' +
      'both day and time for the demo. Use DO_NOT_CALL whenever the person asked not to be called again. ' +
      "A person who clearly declines — for example says 'no me interesa' more than once — and gives no email, no callback time and no yes is NOT_INTERESTED, never INTERESTED_FOLLOW_UP. " +
      'Use NOT_SPANISH_SPEAKER when the person answered in English and said they do NOT speak Spanish (Anna says goodbye and hangs up). ' +
      'IVR_NO_HUMAN only when the call stayed inside a phone menu of options with no human; a voicemail greeting is VOICEMAIL, never IVR_NO_HUMAN. A recording is never NOT_INTERESTED. ' +
      'HUNG_UP when a person answered but the call ended before any of the other results (they hung up or the line dropped).',
  },
};

export const US_OUTCOMES = [
  'APPOINTMENT_CONFIRMED', 'INTERESTED_FOLLOW_UP', 'EMAIL_INFO_REQUESTED', 'CALLBACK_REQUESTED',
  'DEMO_SCHEDULED', 'RECEPTIONIST_CONTACT', 'DECISION_MAKER_UNAVAILABLE', 'NOT_INTERESTED',
  'DO_NOT_CALL', 'NOT_SPANISH_SPEAKER', 'WRONG_NUMBER', 'NO_ANSWER', 'VOICEMAIL', 'SCREENED',
  'IVR_NO_HUMAN', 'TECHNICAL_FAILURE', 'HUNG_UP',
];

// What one client line says, matched on its plain words (lowercase, no accents, no punctuation),
// so "No, gracias." and "no gracias" read the same. Kept identical to public.us_turn_kind (SQL).
// A clear decline is never interest, even if a warm word slipped in (owner 2026-12-04 c7-fix:
// Servicio de Fumigacion said "no me interesa" three times and was still booked as interested;
// 12-04: "No, está bien, gracias" and "no, muchas gracias" were still landing in Interesados).
const DECLINE =
  / (no (me|nos) interesa|no (estoy|estamos) interesad[oa]s?|no gracias|no muchas gracias|no esta bien|no por ahora|por ahora no|por el momento no|ahorita no|no (lo |la )?(necesito|necesitamos|ocupo|ocupamos)|no (me|nos) hace falta|no (me|nos) llamen?|no (vuelva|vuelvan) a llamar|quite(me|nos)? de (su|la) lista|not interested|no thank you|no thanks) /;
// Clear interest (owner, 2026-12-04 c6). A bare "claro" is not here: it is how people say "go on".
const WARM =
  / (me interesa|nos interesa|suena bien|me parece bien|cuanto cuesta|cuanto es|cuanto cobran?|el precio|a que hora|claro que si|si claro|mandeme|mandemelo|mandemela) /;
// A maybe: enough to rescue a call with no "no" in it (owner c6), never enough to undo a "no".
const WEAK = / (esta bien|en la manana|en la tarde|doscientos|doscientas) /;
const plainWords = (text) =>
  ` ${String(text ?? '')
    .toLowerCase()
    .normalize('NFD')
    .replace(/[̀-ͯ]/g, '')
    .replace(/[^a-z0-9]+/g, ' ')
    .trim()} `;

/** 'decline', 'warm' (clear interest), 'weak' (a maybe) or null for one client line. */
export function usTurnKind(message) {
  const said = plainWords(message);
  if (DECLINE.test(said)) return 'decline';
  if (WARM.test(said)) return 'warm';
  return WEAK.test(said) ? 'weak' : null;
}
const clientKinds = (transcript) =>
  (Array.isArray(transcript) ? transcript : [])
    .filter((turn) => turn?.role === 'user')
    .map((turn) => usTurnKind(turn.message));
const spoke = (turn) => turn?.role === 'user' && String(turn.message ?? '').replace(/[\s.…]/g, '') !== '';

/**
 * Every finished call gets an outcome (2026-11-30: 68 of 314 had none). Used only when the
 * provider's analysis returned no code: the line's own result first, then whether a person spoke.
 * HUNG_UP = a person answered and the call ended with no result (hung up or the line dropped;
 * details.ended_by tells which, when the provider says).
 */
export function usFallbackOutcome(callResult, transcript) {
  if (callResult === 'voicemail') return 'SCREENED';
  if (callResult === 'busy' || callResult === 'no_answer') return 'NO_ANSWER';
  if (callResult === 'failed') return 'TECHNICAL_FAILURE';
  return (Array.isArray(transcript) ? transcript : []).some(spoke) ? 'HUNG_UP' : 'SCREENED';
}

/**
 * ElevenLabs' own line result wins over the model's label for machines (2026-12-04 c10-2): when
 * call_result is 'voicemail' (its voicemail detection hung up), a NO_ANSWER / IVR_NO_HUMAN /
 * TECHNICAL_FAILURE label is a voicemail. It matters for redials: one IVR_NO_HUMAN stops a lead
 * for good, while VOICEMAIL keeps its later-day retries. Every other label (SCREENED, WRONG_NUMBER,
 * DO_NOT_CALL, a real conversation...) is more specific and stays.
 */
const MACHINE_MISLABELS = new Set(['NO_ANSWER', 'IVR_NO_HUMAN', 'TECHNICAL_FAILURE']);
export function usVoicemailOutcome(outcome, details) {
  return details?.call_result === 'voicemail' && MACHINE_MISLABELS.has(outcome) ? 'VOICEMAIL' : outcome;
}

/**
 * Owner 2026-12-04 c6 (point 10): a warm signal in the transcript rescues the call as
 * INTERESTED_FOLLOW_UP even when Anna marked HUNG_UP or NOT_INTERESTED (price) — the prospect
 * lands in “Interesado” with a human follow-up instead of being lost.
 */
export function usRescuedOutcome(outcome, transcript) {
  if (outcome !== 'HUNG_UP' && outcome !== 'NOT_INTERESTED') return outcome;
  const kinds = clientKinds(transcript);
  // A clear decline ("no me interesa", even once) blocks the rescue: no warm word undoes a no.
  if (kinds.includes('decline')) return outcome;
  return kinds.some((kind) => kind === 'warm' || kind === 'weak')
    ? 'INTERESTED_FOLLOW_UP'
    : outcome;
}

/** The client agreed to something concrete: an email, a callback day and time, the demo text. */
export function usAgreedToSomething(details) {
  if (String(details?.contact_email ?? '').trim() !== '') return true;
  return ['callback_confirmed', 'text_requested', 'email_requested'].some(
    (key) => String(details?.[key] ?? '') === 'true'
  );
}

/**
 * 2026-12-04: a soft INTERESTED_FOLLOW_UP whose client's last clear word was a "no" (and who agreed
 * to nothing concrete) is NOT_INTERESTED: it must land in Perdido, not in Interesados. A "no"
 * followed later by real interest ("no gracias… ¿y cuánto cuesta?") keeps the interest. Same rule
 * as public.us_client_said_no (SQL).
 */
export function usDeclinedOutcome(outcome, transcript, details) {
  if (outcome !== 'INTERESTED_FOLLOW_UP' || usAgreedToSomething(details)) return outcome;
  const decisive = clientKinds(transcript).filter((kind) => kind === 'decline' || kind === 'warm');
  return decisive[decisive.length - 1] === 'decline' ? 'NOT_INTERESTED' : outcome;
}

/** How the provider says the call ended, kept in us_calls.details (values are undocumented). */
export function usEndDetails(metadata) {
  const out = {};
  const reason = String(metadata?.termination_reason ?? '').trim();
  if (reason) out.ended_by = reason.slice(0, 200);
  if (Number.isFinite(Number(metadata?.call_duration_secs)) && metadata?.call_duration_secs !== null)
    out.duration_secs = Number(metadata.call_duration_secs);
  const result = String(metadata?.phone_call?.call_result ?? '').trim();
  if (result) out.call_result = result.slice(0, 40);
  // What ElevenLabs charged for this call (2026-12-04: the credits ran out in days and nothing
  // said which calls spent them). Kept under ElevenLabs' own names: metadata.cost and
  // metadata.charging.call_charge / llm_charge; is_burst marks a call over the plan's concurrency.
  const number = (value) => (value !== null && value !== undefined && value !== '' && Number.isFinite(Number(value)) ? Number(value) : null);
  const charging = metadata?.charging ?? {};
  const costs = { cost: number(metadata?.cost), call_charge: number(charging.call_charge), llm_charge: number(charging.llm_charge) };
  for (const [key, value] of Object.entries(costs)) if (value !== null) out[key] = value;
  if (charging.is_burst === true) out.is_burst = true;
  // Prompt trial (2026-12-04): the model's tokens for the call, summed over every model it used
  // (a workflow edge may use another one). ElevenLabs bills charging.llm_usage.initiated_generation;
  // `cached` are prompt tokens re-read from the provider's cache (billed at the cached rate), so a
  // high cached share means the prompt re-read on every turn is already mostly discounted.
  const models = charging.llm_usage?.initiated_generation?.model_usage;
  if (models && typeof models === 'object' && !Array.isArray(models)) {
    const tokens = { input: 0, cached: 0, cache_write: 0, output: 0 };
    const parts = { input: 'input', cached: 'input_cache_read', cache_write: 'input_cache_write', output: 'output_total' };
    for (const usage of Object.values(models))
      for (const [key, part] of Object.entries(parts)) tokens[key] += number(usage?.[part]?.tokens) ?? 0;
    out.llm_tokens = tokens;
    out.llm_models = Object.keys(models).slice(0, 5).map((model) => String(model).slice(0, 60));
  }
  const llmUsd = number(charging.llm_price);
  if (llmUsd !== null) out.llm_usd = llmUsd;
  return out;
}

export function usAgentConfig(staffName, route, { basicTurn = false } = {}) {
  return {
    name: `PLW EE. UU. · Anna · ${staffName} · ${US_SCRIPT_VERSION}`,
    tags: ['plw-us'],
    conversation_config: {
      agent: {
        language: 'es',
        first_message: US_FIRST_MESSAGE,
        prompt: {
          prompt: usPrompt() + `\nVersión: ${US_SCRIPT_VERSION}.`,
          llm: US_LLM,
          reasoning_effort: US_REASONING_EFFORT,
          tool_ids: [],
          mcp_server_ids: [],
          knowledge_base: [],
          timezone: 'America/Los_Angeles',
          built_in_tools: {
            end_call: { type: 'system', name: 'end_call', params: { system_tool_type: 'end_call' } },
            // Owner 2026-12-03 night: no voicemails, only people. Without a voicemail_message
            // ElevenLabs hangs up as soon as it detects voicemail (same as the dental dialer).
            // null, not omitted: the PATCH must clear the old message on the live agent.
            voicemail_detection: {
              type: 'system',
              name: 'voicemail_detection',
              params: { system_tool_type: 'voicemail_detection', voicemail_message: null },
            },
            language_detection: LANGUAGE_TOOL,
            skip_turn: SKIP_TURN_TOOL,
            play_keypad_touch_tone: KEYPAD_TOOL,
          },
        },
      },
      // Spanish by default (Melissa); English is the only other language, spoken by Siren.
      language_presets: {
        en: { overrides: { agent: {}, tts: { voice_id: US_VOICE_EN } } },
      },
      tts: { voice_id: US_VOICE_ES, model_id: US_VOICE_MODEL, expressive_mode: false },
      vad: { background_voice_detection: true },
      turn: basicTurn ? BASIC_TURN : INTERRUPTION_OFF_TURN,
      // Owner 2026-12-02: 6-minute cap; ElevenLabs ends the call itself at the limit. c7-fix:
      // client events are only read under `conversation` (a top-level list is silently dropped —
      // Anna was still cut off on 13 of 92 lines on the night of 12-04).
      conversation: { max_duration_seconds: 360, client_events: CLIENT_EVENTS_WITHOUT_INTERRUPTION },
    },
    platform_settings: {
      data_collection: {
        ...OUTCOME_FIELD,
        ...DETAIL_FIELDS,
        plw_opt_out: {
          type: 'boolean',
          description:
            'True only if the person requests no more calls or removal from the calling list, in any language.',
        },
      },
      overrides: { conversation_config_override: { asr: { keywords: true } } },
    },
  };
}

// ASR boost: business name words plus common US English/Spanish email dictation terms.
const ASR_EMAIL_WORDS = [
  'arroba', 'at', 'punto com', 'dot com', 'gmail', 'hotmail', 'outlook', 'yahoo',
  'info', 'sales', 'office', 'reservas', 'ventas', 'gerencia', 'management',
];
export function usAsrKeywords(businessName) {
  const name = String(businessName ?? '').replace(/\s+/g, ' ').trim().slice(0, 80);
  const words = name.split(/[^\p{L}\p{N}]+/u).filter((word) => word.length >= 4);
  return [...new Set([name, ...words, ...ASR_EMAIL_WORDS].filter(Boolean))].slice(0, 50);
}

// Owner 2026-12-04 c8 (point 1): the greeting follows the LEAD'S local hour — Anna said
// "buenas tardes" at 10 AM on 139 of 251 Dec-3 calls. Same hour bands as the prompt states.
export function greetingFor(timezone, at = new Date()) {
  const format = (tz, options) => new Intl.DateTimeFormat('es-US', { timeZone: tz, ...options });
  let tz = timezone || 'America/Los_Angeles';
  try {
    format(tz, {});
  } catch {
    tz = 'America/Los_Angeles';
  }
  const hour = Number(format(tz, { hour: 'numeric', hour12: false }).format(at));
  if (hour < 12) return 'Buenos días';
  if (hour < 19) return 'Buenas tardes';
  return 'Buenas noches';
}

// Owner 2026-12-04 c9: the SHORT business name Anna opens with — legal suffixes (LLC, Inc...),
// generic tail words (Services/Servicios) and everything after " - ", "|", "&" are dropped, and
// at most 3 words are kept: "Lions Construction Services LLC" → "Lions Construction". c9-fix2:
// a result left with ONE word ("VICTORIA SERVICES & REPAIR INC" → "VICTORIA" heard as a bare
// first name and answered with "¡No!") is padded back with the first ORIGINAL words that are
// not legal suffixes: "Victoria Services". Never fewer than two words when the name has them.
const LEGAL_TAIL_WORDS = new Set(['llc', 'inc', 'corp', 'corporation', 'co', 'ltd', 'services', 'service', 'servicios']);
export function usNegocioCorto(businessName) {
  const original = String(businessName ?? '').replace(/\s+/g, ' ').trim();
  if (!original) return '';
  const head = original.split(/\s+[-&|]\s+/)[0].trim() || original;
  const words = head.split(' ');
  while (words.length > 1 && LEGAL_TAIL_WORDS.has(words[words.length - 1].toLowerCase().replace(/[.,]/g, ''))) words.pop();
  const short = words.slice(0, 3).join(' ');
  if (short && short.includes(' ')) return short;
  // One-word result (or only legal tails before it): the first TWO original words that are
  // not LEGAL suffixes (generic tails like "Services" stay — they make the name natural;
  // bare "&"/"-"/"|" tokens dropped), e.g. "VICTORIA SERVICES & REPAIR INC" → "Victoria Services".
  const clean = (w) => w.toLowerCase().replace(/[.,]/g, '');
  const LEGAL_ONLY = new Set(['llc', 'inc', 'corp', 'corporation', 'co', 'ltd']);
  const kept = original
    .split(' ')
    .filter((w) => w.replace(/[^\p{L}\p{N}]/gu, '') !== '' && !LEGAL_ONLY.has(clean(w)));
  return kept.slice(0, 2).join(' ') || original;
}

// The c7 NOMBRE VÁLIDO rule as code (c9): a contact name is a person only when it has no
// business words, is not a role (Owner/info/sales...), an email or just digits. Returns the
// FIRST name, or '' so the opening falls back to the business.
const NON_PERSON_WORDS = new Set([
  'servicios', 'servicio', 'services', 'service', 'llantas', 'roofing', 'painting', 'construccion',
  'construction', 'grupo', 'group', 'company', 'llc', 'inc', 'clinic', 'auto', 'taller', 'shop',
  'store', 'handyman', 'cleaning', 'plumbing', 'remodeling', 'landscaping', 'repair', 'repairs',
  'roof', 'paint', 'owner', 'dueño', 'dueno', 'contact', 'info', 'sales', 'office',
]);
export function usPersonName(contactName) {
  const name = String(contactName ?? '').replace(/\s+/g, ' ').trim();
  if (!name || name.includes('@') || /^[+\d\s().-]+$/.test(name)) return '';
  const words = name.split(' ');
  if (words.some((w) => NON_PERSON_WORDS.has(w.toLowerCase().replace(/[.,]/g, '')))) return '';
  return words[0];
}

// Anna's first sentence, precomputed per call and spoken as the agent's first_message — the
// caller hears it at once, with no model latency before it (owner c9, initial silence <1 s).
export function usFirstLine(greeting, negocioCorto, contactFirstName) {
  const saludo = String(greeting ?? '').trim() || 'Buenas tardes';
  return contactFirstName
    ? `¡Hola, ${saludo}! ¿Hablo con ${contactFirstName}?`
    : `¡Hola, ${saludo}! ¿Es ${String(negocioCorto ?? '').trim() || 'su negocio'}?`;
}

// The business's own date and time for Anna's prompt: its US zone, never UTC or the office clock.
export function businessNow(timezone, at = new Date()) {
  const format = (tz, options) => new Intl.DateTimeFormat('es-US', { timeZone: tz, ...options });
  let tz = timezone || 'America/Los_Angeles';
  try {
    format(tz, {});
  } catch {
    tz = 'America/Los_Angeles';
  }
  const zone = format(tz, { timeZoneName: 'long' }).formatToParts(at).find((p) => p.type === 'timeZoneName')?.value;
  return `${format(tz, { dateStyle: 'full', timeStyle: 'short' }).format(at)} (${zone})`;
}

export function usCallResults(analysis, callDay) {
  const values = new Map();
  const map = analysis?.data_collection_results;
  const entries = [
    ...(map && typeof map === 'object' && !Array.isArray(map) ? Object.entries(map) : []),
    ...[map, analysis?.data_collection_results_list].flatMap((list) =>
      Array.isArray(list) ? list.map((entry) => [entry?.data_collection_id, entry]) : []
    ),
  ];
  for (const [id, entry] of entries)
    if (typeof id === 'string' && entry && typeof entry === 'object' && !values.has(id))
      values.set(id, entry.value ?? null);
  const outcomeText = String(values.get('plw_outcome') ?? '').trim().toUpperCase();
  const outcome = US_OUTCOMES.includes(outcomeText) ? outcomeText : null;
  const details = {};
  for (const id of Object.keys(DETAIL_FIELDS)) {
    const value = values.get(id);
    const clean = typeof value === 'string' || typeof value === 'number'
      ? String(value).replace(/\s+/g, ' ').trim().slice(0, 300)
      : '';
    if (clean && !/^(null|none|n\/a)$/i.test(clean)) details[id.slice(4)] = clean;
  }
  if (details.contact_email && !EMAIL_PATTERN.test(details.contact_email)) delete details.contact_email;
  // The extraction doesn't know the call's date and may guess the year: keep the month and day,
  // and take the first such date on or after the day of the call (YYYY-MM-DD).
  const monthDay = /^\d{4}-(\d{2}-\d{2})$/.exec(details.callback_date ?? '')?.[1];
  if (monthDay && /^\d{4}-\d{2}-\d{2}$/.test(callDay ?? ''))
    details.callback_date = `${Number(callDay.slice(0, 4)) + (monthDay < callDay.slice(5) ? 1 : 0)}-${monthDay}`;
  const optOut = isTrue(values.get('plw_opt_out')) || outcome === 'DO_NOT_CALL';
  // us_call_to_customer and us_prepare_sample only act on calls that reached a person.
  const endedReason = outcome ? (ENDED_REASONS[outcome] ?? 'human') : null;
  return { outcome, details, optOut, endedReason };
}

const ENDED_REASONS = {
  VOICEMAIL: 'voicemail',
  SCREENED: 'voicemail',
  IVR_NO_HUMAN: 'ivr',
  NO_ANSWER: 'technical',
  TECHNICAL_FAILURE: 'technical',
};
export const usEndedReason = (outcome) => (outcome ? (ENDED_REASONS[outcome] ?? 'human') : null);

const text = (value) => String(value ?? '').replace(/\r\n/g, '\n').trim();

export function usConfigFailures(config, route) {
  if (!config || typeof config !== 'object') return ['provider_read'];
  if (config.agent_id !== route.provider_agent_id) return ['agent_identity'];
  const failures = [];
  const agent = config.conversation_config?.agent;
  const p = agent?.prompt;
  if (agent?.first_message !== US_FIRST_MESSAGE) failures.push('first_message');
  if (agent?.language !== 'es') failures.push('language');
  if (p?.timezone !== 'America/Los_Angeles') failures.push('timezone');
  if (config.conversation_config?.tts?.model_id !== US_VOICE_MODEL) failures.push('voice_model');
  if (config.conversation_config?.tts?.voice_id !== US_VOICE_ES) failures.push('voice_spanish');
  if (p?.llm !== US_LLM) failures.push('llm');
  if (p?.reasoning_effort !== US_REASONING_EFFORT) failures.push('reasoning_effort');
  if (config.conversation_config?.tts?.expressive_mode !== false) failures.push('expressive_mode');
  // No tts_extra check: optimize_streaming_latency is deprecated and ElevenLabs may not echo it
  // on read-back — a hard check here would block Configurar (and the dialer) forever.
  const eagerness = config.conversation_config?.turn?.turn_eagerness;
  if (eagerness !== BASIC_TURN.turn_eagerness) failures.push('turn_speed');
  if (config.conversation_config?.vad?.background_voice_detection !== true) failures.push('noise_settings');
  if (config.conversation_config?.conversation?.max_duration_seconds !== 360) failures.push('max_duration');
  // c10 silence cutoff (turn.silence_end_call_timeout, 45 s): sent on every PATCH, NEVER verified.
  // Any read-back mismatch would clear config_verified_at and stop all dialing (seen live
  // 2026-12-04 with the earlier silence_cutoff check), and a cutoff must never stop the calls.
  const turn = config.conversation_config?.turn;
  // speculative_turn (now false, c10 cost pass) is sent with every PATCH but deliberately NOT
  // verified: a failed read-back after a PATCH clears config_verified_at and stops the dialer,
  // and a cost setting must never stop the calls (owner: never pause the dialer).
  // c7: interruptions disabled — no 'interruption' event in conversation.client_events (the only
  // place ElevenLabs reads them), and what the person says while Anna speaks is still transcribed
  // for the next turn.
  const events = config.conversation_config?.conversation?.client_events;
  if (!Array.isArray(events) || events.includes('interruption')) failures.push('interruptions_off');
  if (turn?.transcribe_on_disabled_interruptions !== true) failures.push('interruptions_off');
  if (!text(p?.prompt).startsWith(text(usPrompt()))) failures.push('prompt_base');
  if (!text(p?.prompt).includes(US_SCRIPT_VERSION)) failures.push('script_version');
  const collected = config.platform_settings?.data_collection ?? {};
  if (!Object.keys(DETAIL_FIELDS).every((field) => field in collected)) failures.push('extraction_fields');
  if (p?.tool_ids?.length || p?.mcp_server_ids?.length || p?.knowledge_base?.length) failures.push('extra_tools_or_knowledge');
  if (!text(p?.prompt).includes('ESTADOS UNIDOS')) failures.push('prompt_us');
  const built = p?.built_in_tools ?? {};
  if (Object.entries(built).some(([name, value]) => value && !BUILT_IN_TOOLS.includes(name)))
    failures.push('extra_builtin_tool');
  if (!built.voicemail_detection) failures.push('voicemail_detection');
  else if (text(built.voicemail_detection.params?.voicemail_message)) failures.push('voicemail_message');
  if (!built.language_detection) failures.push('language_detection');
  if (!built.skip_turn) failures.push('skip_turn');
  if (!built.play_keypad_touch_tone) failures.push('keypad');
  const presets = config.conversation_config?.language_presets ?? {};
  if (
    Object.keys(presets).join() !== 'en' ||
    presets.en?.overrides?.tts?.voice_id !== US_VOICE_EN ||
    Object.values(presets).some((preset) => text(preset?.overrides?.agent?.first_message) !== '')
  )
    failures.push('language_presets');
  if (built.transfer_to_number) failures.push('transfer_removed');
  return failures;
}
