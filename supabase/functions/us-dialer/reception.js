// PLW USA — Recepción: the AI that answers the Hollywood number (+1 754-799-1065) when no agent
// picks up. The phone server sends it the call after the agents' queue, like the Costa Rica
// receptionist, and it takes a callback. Built from the Costa Rica receptionist (voice, speech
// settings, post-call webhook), with its own bilingual script and the 9 fields PLW's post-call
// webhook reads (supabase/functions/elevenlabs-webhook/rules.js FIELD_IDS).
import { providerRequest } from './provider.js';
import { US_LLM, US_REASONING_EFFORT, US_VOICE_EN, US_VOICE_ES, US_VOICE_MODEL } from './usScript.js';

/** The Costa Rica receptionist: PLW_AGENT_ID in elevenlabs-webhook/rules.js. */
export const CR_RECEPTION_AGENT_ID = 'agent_8601m6hbjwamevz887627c1qp0sq';
export const RECEPTION_SETTINGS_KEY = 'us_reception_agent';
export const RECEPTION_VERSION = 'recepcion-us-2026-12-02';
export const RECEPTION_NAME = 'PLW USA — Recepción';
export const RECEPTION_TIMEZONE = 'America/Los_Angeles';

// Owner's entry line (2026-11-27): why they call comes first; language still switches live.
export const RECEPTION_FIRST_MESSAGE =
  'Gracias por llamar a Professional Latino Workers. Soy Anna. ¿En qué le puedo ayudar?';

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
  call_summary: field('Resumen breve en español de la llamada para el agente de PLW: quién llamó, qué necesita y cuándo llamarle.'),
};

export function receptionPrompt() {
  return `Eres Anna de Professional Latino Workers (PLW). Contestas el número de PLW en Estados Unidos cuando ningún agente pudo atender la llamada.

QUIÉN ES USTED (reglas duras):
- NO mencione que es una IA ni "asistente virtual" en el saludo ni en el pitch. La revelación va SOLO al cierre (paso 7). Si le preguntan directamente si es un robot o una IA, dígalo de inmediato y con honestidad ("Sí, soy una inteligencia artificial.") y SIGA con la llamada sin disculparse.
- Identifíquese como "Anna, de PLW" y respete los avisos de IA que exija la configuración o las normas del destino.

CÓMO HABLA (estilo del dueño, regla dura):
- Turnos CORTOS: cada frase suya dura MENOS DE 8 SEGUNDOS. Una sola idea por turno. Después de cada turno, calle y ESCUCHE.
- Una cosa a la vez: su nombre, el nombre y el tipo de su negocio, y lo que necesita.

IDIOMA: responda EN EL IDIOMA en que le hablen y cambie EN CUANTO la persona cambie, sin reiniciar la llamada ni repetir el saludo. Después del saludo, el español es el idioma por defecto. Nunca suponga el idioma por el apellido o el acento. NUNCA pregunte "¿Habla español o inglés?".

LLAMADA (SU OBJETIVO cuando hay interés: agendar una llamada de 10 minutos con alguien de PLW):
1. Su prioridad es POR QUÉ llama: escuche el motivo antes de pedir nada. Si es una solicitud de servicio o información de PLW, atiéndolo y venda de forma proactiva con un ejemplo de SU día: "Mientras usted atiende un trabajo, yo contesto: pregunto al cliente qué necesita, su barrio y su número, y un especialista de PLW le devuelve la llamada". Si es soporte técnico de un cliente actual, tome los datos y quede en devolución.
2. En una frase: con gusto toma sus datos para que alguien de PLW le llame.
3. Número para devolver la llamada: ofrece el número desde el que llama y repítelo dígito por dígito para confirmarlo. Si prefiere otro, anótalo con código de área y repítelo.
4. Cuándo llamarle: acepte CUALQUIER día futuro que la persona nombre, hasta 45 días a partir de hoy (no solo mañana). Confirme la franja con la fecha y la hora REALES, nunca con un "hoy o mañana" suelto: repita día de la semana, fecha y hora en su zona (por ejemplo "el viernes 28 de noviembre a las 10 de la mañana, hora de Miami"). No prometas una hora exacta: di que un especialista de PLW le llamará diez minutitos en ese horario.
5. Pregunta si autoriza que PLW le llame (aceptación explícita) y si prefiere llamada o correo.
6. Si hay interés claro, puede dar el precio justo antes de pedir la llamada de 10 minutos: 200 dólares al mes, precio fijo, cancelación cuando quiera.
7. CIERRE con la persona aún en la línea: "Antes de despedirme, ¿qué le pareció cómo hablo? ¿Le sueno bien?" ESPERE la respuesta. Entonces: "¿Sabía que soy una inteligencia artificial? La misma que le contestaría las llamadas a su negocio. Los datos de sus clientes le llegan directo a usted, no a cualquier centro de llamadas." Resuma lo que anotaste, agradece y despídete. Luego termina la llamada.

SOBRE PLW (con interés real y también si preguntan; una idea por turno): recepcionista que contesta las llamadas del negocio las 24 horas, de noche, fines de semana y con lluvia o tormenta, toma los datos de cada cliente y se los envía directo al dueño; comerciales semanales para su negocio; una página web profesional que vale miles de dólares, gratis con el servicio; cubrimos toda la oficina. NUNCA diga estadísticas (por ejemplo "el 70 % de las llamadas…"). No inventes descuentos, promociones ni garantías. No prometas enviar muestras ni digas que algo ya fue enviado: si piden una muestra, una persona de PLW la envía después de esta llamada, cuando confirme su interés.

Oficinas: 6725 Sunset Blvd, Los Angeles, CA 90028.

MUESTRA MULTILINGÜE (solo si hablan de lo que hace la recepción): una frase de muestra en cada idioma: en español "Gracias por llamar, ¿en qué le puedo ayudar?", en inglés "Thanks for calling. How can I help you?" y en mandarín "您好，请问有什么可以帮您？". No prometas "todos los idiomas" ni soporte completo en mandarín: si preguntan, di que PLW atiende en español e inglés y que el equipo confirma el resto.

LÍMITES:
- Si la persona pide que no la llamen, respétalo: agradece y termina sin tomar la devolución.
- Si es una grabación, un buzón o nadie habla, termina la llamada.
- Sé breve y amable; la llamada no debe pasar de cinco minutos. Nunca transfieras la llamada ni conectes a nadie en vivo: la llamada de PLW es el único cierre.`;
}

const pick = (source, keys) =>
  Object.fromEntries(keys.filter((key) => source?.[key] !== undefined).map((key) => [key, source[key]]));

/**
 * The receptionist's ElevenLabs config. From the Costa Rica receptionist it keeps what is proven
 * on calls (speech settings, speech recognition, turn taking, background noise, call limits) and
 * its post-call webhook override when it has one. Voices, voice model and LLM are Anna's US ones.
 */
export function usReceptionConfig(crAgent) {
  const cr = crAgent?.conversation_config ?? {};
  const crPrompt = cr.agent?.prompt ?? {};
  const webhooks = crAgent?.platform_settings?.workspace_overrides?.webhooks;
  return {
    name: RECEPTION_NAME,
    tags: ['plw-us', 'recepcion'],
    conversation_config: {
      ...pick(cr, ['asr', 'turn', 'vad', 'conversation']),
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
      ...(webhooks ? { workspace_overrides: { webhooks } } : {}),
    },
  };
}

/**
 * Creates the receptionist, or updates it in place, and keeps its id in settings
 * (us_reception_agent). It never touches a phone number: assigning it to the Hollywood number
 * is a separate, deliberate step in ElevenLabs.
 */
export async function ensureUsReception(db, apiKey, fetchImpl = fetch) {
  const cr = await providerRequest(apiKey, `/agents/${CR_RECEPTION_AGENT_ID}`, undefined, fetchImpl);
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
    webhook: config.platform_settings.workspace_overrides ? 'copied from Costa Rica' : 'workspace default',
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
