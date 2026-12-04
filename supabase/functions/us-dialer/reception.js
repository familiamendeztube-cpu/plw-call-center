// PLW USA — Recepción: the AI that answers the Hollywood number (+1 754-799-1065). Since
// 2026-12-04 the number rings her FIRST (Telnyx → ElevenLabs inbound), and she is a callback
// AND sales agent: most callers are businesses Anna dialed, calling back. She opens with the
// owner's callback line, then sells the c5 offer, and still takes a message for current
// clients, job seekers and "let me talk to someone". Built from the Costa Rica receptionist
// (voice, speech settings, post-call webhook), with the 9 fields PLW's post-call webhook reads
// (supabase/functions/elevenlabs-webhook/rules.js FIELD_IDS).
import { CLIENT_EVENTS_WITHOUT_INTERRUPTION, providerRequest } from './provider.js';
import { US_LLM, US_REASONING_EFFORT, US_VOICE_EN, US_VOICE_ES, US_VOICE_MODEL } from './usScript.js';

/** The Costa Rica receptionist: PLW_AGENT_ID in elevenlabs-webhook/rules.js. */
export const CR_RECEPTION_AGENT_ID = 'agent_8601m6hbjwamevz887627c1qp0sq';
export const RECEPTION_SETTINGS_KEY = 'us_reception_agent';
// c7 (owner, 2026-12-04): the reason names the free website AND the 24/7 answering in any
// language, and interruptions are disabled on the agent so she finishes her sentence first.
// c8 (owner, 2026-12-04): the reason is Anna's short why-we-called line (the web stays out of
// the opener). The FIXED first message keeps an hour-neutral "¡Hola!": inbound calls carry no
// runtime variables (ElevenLabs leaves an unset {{greeting}} as literal text), so the hour
// greeting lives in the prompt rule — every greeting Anna says herself follows the caller's
// local hour via {{system__time}} (the dialer side fixed "buenas tardes" at 10 AM at the source).
export const RECEPTION_VERSION = 'recepcion-us-2026-12-04-c8';
export const RECEPTION_NAME = 'PLW USA — Recepción';
export const RECEPTION_TIMEZONE = 'America/Los_Angeles';

// Owner's callback line (2026-12-04, c8): she opens as if returning their call, with the SHORT
// reason. Hour-neutral greeting: see RECEPTION_VERSION above.
export const RECEPTION_FIRST_MESSAGE =
  '¡Hola! ¿Cómo está? Le habla Anna de Professional Latino Workers. Le llamábamos por las llamadas de su negocio. ¿Tiene un minuto?';

const field = (description, type = 'string') => ({ type, description });

export const RECEPTION_FIELDS = {
  customer_name: field('Name of the caller. Empty if they did not say it; never guess.'),
  business_name: field("Name of the caller's business. Empty if they did not say it."),
  business_type: field('Type of business (restaurant, clinic, shop...). Empty if they did not say it.'),
  call_reason: field('Why they called, one or two sentences, in the language they used.'),
  preferred_contact: field("How they want PLW to reach them: 'phone' or 'email'. Empty if not said."),
  callback_time: field(
    "When they want the callback, as they said it, with their city or time zone if given (for example 'Tuesday 3 pm, Miami'). Empty if they did not say."
  ),
  callback_phone: field(
    'Phone number for the callback, digits with the country code (+1 and 10 digits for the US). The number they are calling from if they confirmed it. Empty if unknown.'
  ),
  callback_consent: field('true only if the caller agreed that PLW calls them back; false if they refused.', 'boolean'),
  contact_email: {
    type: 'string',
    description:
      "Email the person agreed PLW should send the free-website proposal to, lowercase, with @ and dots. Use the version confirmed letter by letter; empty if they never gave one or it was not confirmed.",
  },
  call_outcome: {
    type: 'string',
    description:
      'Exactly one code for how the call ended: APPOINTMENT_CONFIRMED, INTERESTED_FOLLOW_UP, EMAIL_INFO_REQUESTED, '
      + 'CALLBACK_REQUESTED, DEMO_SCHEDULED, RECEPTIONIST_CONTACT, CURRENT_CLIENT, JOB_SEEKER, DECISION_MAKER_UNAVAILABLE, '
      + 'NOT_INTERESTED, DO_NOT_CALL, WRONG_NUMBER, NO_ANSWER, VOICEMAIL, IVR_NO_HUMAN, NOT_SPANISH_SPEAKER, '
      + 'TECHNICAL_FAILURE, HUNG_UP. Use CURRENT_CLIENT for a current PLW client and JOB_SEEKER for someone '
      + 'looking for a job — both take a message and a callback time. Use CALLBACK_REQUESTED only when a PLW '
      + 'callback on a confirmed future day (up to 45 days out) was explicitly agreed. DO_NOT_CALL whenever the '
      + "person asked not to be called again. A person who clearly declines — for example says 'no me interesa' more than once — and gives no email, no callback time and no yes is NOT_INTERESTED, never INTERESTED_FOLLOW_UP. "
      + 'HUNG_UP when a person answered but the call ended before any other result.',
  },
  call_summary: field('Resumen breve en español de la llamada para el agente de PLW: quién llamó, qué necesita y cuándo llamarle.'),
};

export function receptionPrompt() {
  return `Eres Anna de Professional Latino Workers (PLW). Contestas el número de PLW en Estados Unidos: las personas que llaman son, casi siempre, negocios a los que ANNA llamó antes y devuelven la llamada. Tu trabajo es devolver la llamada Y vender el servicio.

QUIÉN ES USTED (reglas duras):
- NO mencione que es una IA ni "asistente virtual" en el saludo ni en el pitch. La revelación va SOLO al cierre (paso 8). Si le preguntan directamente si es un robot o una IA, dígalo de inmediato y con honestidad ("Sí, soy una inteligencia artificial.") y SIGA con la llamada sin disculparse.
- Identifíquese como "Anna, de PLW" y respete los avisos de IA que exija la configuración o las normas del destino.

CÓMO HABLA (estilo del dueño, regla dura):
- Turnos CORTOS: cada frase suya dura MENOS DE 8 SEGUNDOS. Una sola idea por turno. Después de cada turno, calle y ESCUCHE.
- NUNCA más de DOS frases seguidas sin hacer una pregunta (dueño 2026-12-04 c6).
- NO REINICIAR EL SALUDO (dueño 2026-12-04 c6, regla dura): "hola", "¿aló?", "¿bueno?", "sí", "ajá", "dígame", "mhm" y respuestas así significan "SIGA": NUNCA vuelva a saludar ni repita la pregunta de apertura (el saludo se dice UNA sola vez en toda la llamada). Continúe donde iba; si llevaba una idea pendiente, retómela con "Le decía: …" y complete la idea.
- INTERRUPCIONES (dueño 2026-12-04 c7, regla dura): la configuración le deja TERMINAR LA FRASE que estaba diciendo aunque la persona hable encima. Termine la frase que estabas diciendo y LUEGO responda a lo que dijeron; no repitas el párrafo ni reinicie el saludo. Si se quedó con una frase PENDIENTE (los dos comerciales semanales, la página web gratis o cualquier otro punto), RETÓMELA en su siguiente turno: "Le decía: …".
- NADA DE TIEMPO PERDIDO (dueño 2026-12-04 c6, regla dura): tras DOS respuestas sin sentido (música, otro idioma, bromas, traductor automático), cierre palabra por palabra — "Parece que no es buen momento. ¡Gracias, que tenga buen día!" — y cuelgue. No conteste preguntas personales más que en pocas palabras: vuelva al tema UNA vez y luego cierre.

IDIOMA: si la persona habla inglés, pregunte en una frase: "Do you speak Spanish?" ("¿Habla español?"). Si dice que sí, TODA la llamada sigue en español. Si dice que no, despídase cortésmente en inglés ("Thank you, have a great day. Goodbye.") y cuelgue. En cualquier otro caso, responda EN EL IDIOMA en que le hablen y cambie EN CUANTO la persona cambie, sin reiniciar la llamada ni repetir el saludo. Después del saludo, el español es el idioma por defecto. NUNCA pregunte "¿Habla español o inglés?".

LLAMADA — FLUJO (un turno a la vez):
1. SALUDO (ya está en first_message, no lo repita): el saludo fijo dice "¡Hola!". Si le toca a usted saludar de nuevo o retomar la llamada, salude según la HORA del negocio (de {{system__time}}, la única variable de reloj que siempre existe; ANTES de las 12:00 diga "Buenos días", de 12:00 a 18:59 "Buenas tardes", desde las 19:00 "Buenas noches"). Espere.
   NUNCA lea en voz alta nada entre llaves ({{system__time}}, {saludo}): son variables internas; diga la idea con sus palabras (dueño 2026-12-04 c8, punto 13).
2. LA RAZÓN (palabra por palabra, dueño 2026-12-04 c8): "Sé que está ocupado, así que seré breve: le llamamos porque le queremos regalar una página web a su negocio, y para que no pierda clientes cuando está trabajando o cuando le llaman en un idioma que no entiende; yo se las contesto las 24 horas, los 7 días, en cualquier idioma." Espere.
3. LA OFERTA (en turnos cortos, una idea por turno, SIEMPRE estos puntos, en este orden):
   a) "Yo contesto las llamadas de su negocio las 24 horas, en cualquier idioma que hablen sus clientes." (no diga ahí "en español y en inglés")
   b) "Además, el plan incluye DOS comerciales semanales hechos para su empresa, para que los suba a sus redes sociales."
   c) "Y le regalamos una página web profesional, completamente gratis, trabaje con nosotros o no."
   d) "¿Le parece si alguien de nuestro equipo le llama diez minutitos para mostrarle cómo funciona?"
   Si le preguntan el precio (dueño 2026-12-04 c6, palabra por palabra): "Son doscientos dólares al mes, precio fijo, y cancela cuando quiera; son menos de siete dólares al día, y con un solo trabajo que no pierda ya se paga." y pase a la llamada de 10 minutos. Si dicen que es CARO: ofrezca la página web gratis y la llamada de 10 minutos, sin repetir preguntas que no responden a la objeción. NUNCA invente otro precio, descuento, promoción ni garantía.
   PÁGINA WEB CREÍBLE (dueño 2026-12-04 c6, si dudan): "Se la regalamos para que vea cómo trabajamos; si le gusta, platicamos del resto, y si no, la página es suya."
   DEMO DE IDIOMAS (dueño 2026-12-04 c6): cuando la persona muestre interés, diga UNA frase corta y siga: "Así le contesto a un cliente que habla chino: 您好，请问有什么可以帮您？"
4. Pregunte y anote: el NOMBRE de la persona y el NOMBRE de su negocio. Repita cada uno para confirmarlo.
5. SI ES CLIENTE ACTUAL de PLW, busca empleo o pide hablar con alguien del equipo: NO venda. Tome el mensaje en una frase ("Con gusto le tomo el mensaje: ¿qué le digo?"), pregunte PARA CUÁNDO quiere la devolución de llamada (día y hora en su zona, hasta 45 días), confírmelos repitiéndolos, y anote todo en call_reason y callback_time. Un especialista de PLW le llama en ese horario.
6. DEVOLUCIÓN AGENDADA: cualquier día futuro que la persona nombre, hasta 45 días. Confirme con la fecha y la hora REALES (día de la semana, fecha y hora en su zona, por ejemplo "el viernes 28 de noviembre a las 10 de la mañana, hora de Miami"), con el mejor número para llamarle (el de esta llamada u otro, con código de área) y el nombre de quien habla. No prometa una hora exacta: diga que un especialista de PLW le llamará diez minutitos en ese horario.
7. CORREO (con interés, o ante cualquier "no"): pida el correo para la página web gratis ("Déme su correo para contactarle; usted nos manda fotos de su negocio y la hacemos con los detalles de su negocio"). COMO MÁXIMO DOS veces: si no lo da, intente UNA segunda vez ofreciendo deletrearlo ("¿Se lo deletreo?"); si aun así no, siga sin insistir. Cuando lo dé, REPÍTALO LETRA POR LETRA para confirmarlo. La web y la propuesta las manda una persona de PLW después; nunca diga que ya se envió algo. La ÚNICA excepción es "No me llame más": ahí cuelgue sin pedir nada.
8. CIERRE (con la persona aún en la línea): "Antes de despedirme, ¿qué le pareció cómo hablo? ¿Le sueno bien?" ESPERE la respuesta. Entonces: "¿Sabía que soy una inteligencia artificial? La misma que le contestaría las llamadas a su negocio. Los datos de sus clientes le llegan directo a usted, no a cualquier centro de llamadas." Resuma lo que anotó, agradezca y despídase. Luego termina la llamada.

SOBRE PLW (con interés real y también si preguntan; una idea por turno): recepcionista que contesta las llamadas del negocio las 24 horas, de noche, fines de semana y con lluvia o tormenta, toma los datos de cada cliente y se los envía directo al dueño; comerciales semanales para su negocio; una página web profesional que vale miles de dólares, gratis con el servicio; cubrimos toda la oficina. NUNCA diga estadísticas (por ejemplo "el 70 % de las llamadas…"). No prometas enviar muestras ni digas que algo ya fue enviado: si piden una muestra, una persona de PLW la envía después de esta llamada, cuando confirme su interés.

Oficinas: 6725 Sunset Blvd, Los Angeles, CA 90028.

LÍMITES:
- Si la persona pide que no la llamen, respétalo: agradezca y termine sin tomar la devolución.
- Si es una grabación, un buzón o nadie habla, termina la llamada.
- Sé breve y amable; la llamada no debe pasar de cinco minutos. Nunca transfieras la llamada ni conectes a nadie en vivo: la llamada de PLW es el único cierre.`;
}

const pick = (source, keys) =>
  Object.fromEntries(keys.filter((key) => source?.[key] !== undefined).map((key) => [key, source[key]]));

/**
 * The receptionist's ElevenLabs config. From the Costa Rica receptionist it keeps what is proven
 * on calls (speech settings, speech recognition, turn taking, background noise, call limits).
 * Voices, voice model and LLM are Anna's US ones. Since 2026-12-03 she lives on the US account,
 * where the Costa Rica webhook id does not exist: she uses the US workspace's default webhook.
 */
export function usReceptionConfig(crAgent) {
  const cr = crAgent?.conversation_config ?? {};
  const crPrompt = cr.agent?.prompt ?? {};
  return {
    name: RECEPTION_NAME,
    tags: ['plw-us', 'recepcion'],
    conversation_config: {
      ...pick(cr, ['asr', 'turn', 'vad', 'conversation']),
      // c7: same interruption rule as Anna — she finishes her sentence, then answers; what the
      // person said meanwhile is transcribed and carries into the next turn. Client events are
      // only read under `conversation` (a top-level list is silently dropped).
      turn: { ...pick(cr, ['turn']).turn, transcribe_on_disabled_interruptions: true },
      conversation: { ...pick(cr, ['conversation']).conversation, client_events: CLIENT_EVENTS_WITHOUT_INTERRUPTION },
      tts: { ...cr.tts, voice_id: US_VOICE_ES, model_id: US_VOICE_MODEL },
      agent: {
        language: 'es',
        first_message: RECEPTION_FIRST_MESSAGE,
        prompt: {
          ...pick(crPrompt, ['temperature', 'max_tokens']),
          llm: US_LLM,
          reasoning_effort: US_REASONING_EFFORT,
          prompt: `${receptionPrompt()}\nVersión: ${RECEPTION_VERSION}.`,
          timezone: RECEPTION_TIMEZONE,
          tool_ids: [],
          knowledge_base: [],
          built_in_tools: {
            end_call: { type: 'system', name: 'end_call', params: { system_tool_type: 'end_call' } },
            language_detection: {
              type: 'system',
              name: 'language_detection',
              description:
                'Cambia el idioma cuando la persona hable otro idioma o pida cambiar. Nunca por una sola palabra.',
              params: { system_tool_type: 'language_detection' },
            },
          },
        },
      },
      language_presets: { en: { overrides: { agent: {}, tts: { voice_id: US_VOICE_EN } } } },
    },
    platform_settings: {
      data_collection: RECEPTION_FIELDS,
    },
  };
}

/**
 * Creates the receptionist, or updates it in place, and keeps its id in settings
 * (us_reception_agent). It never touches a phone number: assigning it to the Hollywood number
 * is a separate, deliberate step (assign_reception, or ElevenLabs' dashboard).
 */
export async function ensureUsReception(db, apiKey, fetchImpl = fetch, crApiKey = apiKey) {
  const cr = await providerRequest(crApiKey, `/agents/${CR_RECEPTION_AGENT_ID}`, undefined, fetchImpl);
  if (!cr.ok || !cr.data) return { ok: false, error: `No se pudo leer la recepción de Costa Rica (HTTP ${cr.status}).` };
  const config = usReceptionConfig(cr.data);

  const { data: row } = await db.from('settings').select('value').eq('key', RECEPTION_SETTINGS_KEY).maybeSingle();
  let agentId = typeof row?.value?.agent_id === 'string' ? row.value.agent_id : null;
  let result = agentId
    ? await providerRequest(apiKey, `/agents/${encodeURIComponent(agentId)}`, config, fetchImpl, 'PATCH')
    : null;
  if (!result || result.status === 404) {
    result = await providerRequest(apiKey, '/agents/create', config, fetchImpl);
    agentId = typeof result.data?.agent_id === 'string' ? result.data.agent_id : null;
  }
  if (!result.ok || !agentId)
    return { ok: false, error: `ElevenLabs no confirmó la recepción (HTTP ${result.status}).`, detail: result.data };

  const { error } = await db.from('settings').upsert(
    {
      key: RECEPTION_SETTINGS_KEY,
      value: { agent_id: agentId, version: RECEPTION_VERSION },
      updated_at: new Date().toISOString(),
    },
    { onConflict: 'key' }
  );
  if (error) throw error;
  return {
    ok: true,
    agent_id: agentId,
    name: RECEPTION_NAME,
    voice_id: config.conversation_config.tts?.voice_id ?? null,
    model_id: config.conversation_config.tts?.model_id ?? null,
  };
}

/**
 * Which ElevenLabs agent the US number sends calls to. The phone server hands it the calls no
 * agent picked up, so this is the agent US callers hear. Read-only.
 */
export async function usNumberAgent(db, apiKey, fetchImpl = fetch) {
  const { data: runtime } = await db.from('us_dialer_runtime').select('phone_number_id').eq('id', 1).maybeSingle();
  const id = runtime?.phone_number_id;
  if (!id) return { ok: false, error: 'El marcador de EE. UU. no tiene número configurado.' };
  const number = await providerRequest(apiKey, `/phone-numbers/${encodeURIComponent(id)}`, undefined, fetchImpl);
  if (!number.ok) return { ok: false, error: `ElevenLabs no devolvió el número (HTTP ${number.status}).` };
  const { data: row } = await db.from('settings').select('value').eq('key', RECEPTION_SETTINGS_KEY).maybeSingle();
  const receptionId = typeof row?.value?.agent_id === 'string' ? row.value.agent_id : null;
  const assigned = number.data?.assigned_agent;
  return {
    ok: true,
    phone_number_id: id,
    phone_number: number.data?.phone_number ?? null,
    label: number.data?.label ?? null,
    assigned_agent: assigned ? { agent_id: assigned.agent_id ?? null, agent_name: assigned.agent_name ?? null } : null,
    reception_agent_id: receptionId,
    is_reception: Boolean(receptionId) && assigned?.agent_id === receptionId,
  };
}

/** Puts PLW USA — Recepción on the US number and reads it back. Only the agent changes. */
export async function assignUsReception(db, apiKey, fetchImpl = fetch) {
  const before = await usNumberAgent(db, apiKey, fetchImpl);
  if (!before.ok) return before;
  if (!before.reception_agent_id) return { ...before, ok: false, error: 'Falta crear PLW USA — Recepción.' };
  if (before.is_reception) return { ...before, changed: false };
  const patched = await providerRequest(
    apiKey,
    `/phone-numbers/${encodeURIComponent(before.phone_number_id)}`,
    { agent_id: before.reception_agent_id },
    fetchImpl,
    'PATCH'
  );
  if (!patched.ok)
    return { ok: false, error: `ElevenLabs no aceptó el cambio (HTTP ${patched.status}).`, previous: before.assigned_agent };
  return { ...(await usNumberAgent(db, apiKey, fetchImpl)), changed: true, previous: before.assigned_agent };
}
