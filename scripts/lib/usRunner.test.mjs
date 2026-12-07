import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  dispatchUsCall,
  isPaused,
  lineBudget,
  runUsTick,
  syncUsCalls,
  telnyxLineBudget,
  usDispatchBody,
  usDiagPayload,
} from '../../supabase/functions/us-dialer/runner.js';
import { businessNow, greetingFor, usAgentConfig, usAsrKeywords, usBusinessType, usCallReason, usCallResults, usEndDetails, usEndedReason, usFallbackOutcome, usRescuedOutcome, usDeclinedOutcome, usVoicemailOutcome, usTurnKind, usConfigFailures, usLeadSource, normalizeUsPhone, looksLikeUsWithCountryCode, findPhoneNumberId, usFirstLine, usNegocioCorto, usPersonName, usRefusalKind, US_OUTCOMES } from '../../supabase/functions/us-dialer/provider.js';
import {
  US_SCRIPT_VERSION,
  US_FIRST_MESSAGE,
  US_BUILD_MARKER,
  usPrompt,
  PLW_US_ADDRESS,
} from '../../supabase/functions/us-dialer/usScript.js';

const ROUTE = { provider_agent_id: 'us_agent' };
const RUNTIME = {
  ...ROUTE,
  scheduler_ready: true,
  paused: false,
  config_verified_at: '2026-11-26T12:00:00Z',
  last_error: '',
  phone_number_id: 'telnyx_line',
};

function fakeDb(rows) {
  const updates = [];
  const rpcs = [];
  const from = (table) => {
    let values = null;
    const chain = new Proxy(
      {},
      {
        get(_, prop) {
          if (prop === 'then') {
            if (values) updates.push({ table, values });
            const data = values ? null : (rows[table] ?? null);
            return (resolve, reject) => Promise.resolve({ data, error: null }).then(resolve, reject);
          }
          if (prop === 'update') return (v) => ((values = v), chain);
          return () => chain;
        },
      }
    );
    return chain;
  };
  const rpc = async (name, args) => (rpcs.push({ name, args }), { data: null, error: null });
  return { from, rpc, updates, rpcs };
}

const agentJson = (config) => ({ ok: true, status: 200, json: async () => config });

// c9: the first sentence is precomputed per call ({{first_line}}) and spoken as first_message —
// the caller hears it at once, no model latency. The agent's SAVED first_message holds the
// {{first_line}} variable so the verifier matches, and the per-call override fills it in.
test('the c9 opening: two yeses, the short business name and the precomputed first line', () => {
  assert.equal(US_FIRST_MESSAGE, '{{first_line}}');
  assert.equal(
    usAgentConfig('Alejandro', ROUTE).conversation_config.agent.first_message,
    '{{first_line}}'
  );
  const prompt = usPrompt();
  // Owner's c9 opening (2026-12-04): first yes = business/person, second yes = ¿dueño o encargado?
  assert.match(prompt, /APERTURA \(regla dura\), SIEMPRE en español/);
  assert.match(prompt, /SU PRIMERA FRASE ya está dicha \(first_message, en DATOS DE ESTA LLAMADA\)/);
  assert.match(prompt, /"¡Hola, \{saludo\}! ¿Es \{negocio\}\?"/);
  assert.match(prompt, /"¡Hola, \{saludo\}! ¿Hablo con \{primer nombre\}\?"/);
  assert.ok(prompt.includes('¿Se encuentra {primer nombre}?'));
  assert.ok(prompt.includes('¿Cuál sería la mejor hora para alcanzarle?'));
  assert.match(prompt, /Use SIEMPRE \{negocio\}, el nombre corto del negocio/);
  // The c8 chained opener is GONE (owner c9).
  assert.doesNotMatch(prompt, /Sé que está ocupado, así que seré breve/);
  assert.doesNotMatch(prompt, /¿quién contesta sus llamadas cuando está en un trabajo/);
  // Second yes, word for word.
  assert.match(prompt, /SEGUNDA PREGUNTA \(palabra por palabra\): "Qué bueno\. ¿Usted es el dueño o el encargado\?"/);
  // The presentation names the business and ends with the languages question.
  assert.match(prompt, /"Mucho gusto, soy Anna, de Professional Latino Workers\. Le llamo porque contesto las llamadas de \{negocio\} que se le pasan, en inglés y en español, y le aviso por texto\. ¿Le llaman clientes que solo hablan inglés\?"/);
  // Reason BEFORE anything else when they ask what this is.
  assert.match(prompt, /RAZÓN PRIMERO \(regla dura\)/);
  assert.match(prompt, /Nunca responda una pregunta con otra pregunta/);
  // A business name, "Owner", an email or a number is never read aloud (owner point 1).
  assert.match(prompt, /NUNCA lo lea en voz alta/);
  assert.match(prompt, /SOLO el PRIMER nombre/);
  assert.match(prompt, /SIEMPRE en español aunque contesten "Hello"/);
  assert.doesNotMatch(prompt, /Quick question: when you are on a job/);
  // The source: only the lead's real one, via {{lead_source}} (owner 2026-12-03).
  assert.match(prompt, /\{\{lead_source\}\}/);
  assert.match(prompt, /NUNCA diga "El Clasificado" si la variable no lo dice/);
  // Google/iPhone call-screening: one sentence naming the business, then up to 45 s of silence
  // (owner 2026-12-03 c4).
  assert.match(prompt, /please state your name and the reason for your call/);
  // c6: the screener gets the free-website line in Spanish and the owner's resume line.
  assert.match(prompt, /Le llamaba por la página web gratis para \{negocio\}/);
  assert.match(prompt, /Gracias, le llamamos en otro momento/);
  assert.match(prompt, /hasta 45 segundos/);
  assert.match(prompt, /el límite de silencio NO aplica mientras suena el aviso/);
  // The value proposition says WHAT Anna does (owner 2026-12-03).
  assert.match(prompt, /le agendo la cita o el estimado directo en su calendario/);
  // Email or text info request: take it, confirm it, a human sends the summary (owner 2026-12-03).
  assert.match(prompt, /REPÍTALO LETRA POR LETRA para confirmarlo/);
  assert.match(prompt, /el resumen con el enlace después de esta llamada/);
  // Email capture for the FREE WEBSITE (owner 2026-12-03 c4, kept in c8): at most TWO asks,
  // letter-by-letter confirm; c8: the TEXT close comes first, the email only when preferred.
  assert.match(prompt, /Déme su correo para contactarle/);
  assert.match(prompt, /pida el correo SOLO si la persona lo prefiere/);
  assert.match(prompt, /REPÍTALO LETRA POR LETRA para confirmarlo \(\"¿Le repito\?/);
  // "No tengo trabajo ahorita" / sick: offer another day and book it (owner 2026-12-03).
  assert.match(prompt, /SIN TRABAJO AHORITA O ENFERMO/);
  assert.match(prompt, /¿Le llamo el jueves en la mañana o mejor en la tarde\?/);
  assert.match(US_SCRIPT_VERSION, /anna-2026-12-0[47]-us-c10/, 'script version bumped for the c10 lean pass');
  // Owner's 9-step flow (2026-12-02): one goal — a 10-minute PLW call.
  assert.match(prompt, /REGLA DEL OFICIO/);
  assert.match(prompt, /NUNCA use "plomería" por defecto/);
  assert.match(prompt, /What kind of service do you guys offer\?/);
  assert.match(prompt, /SU ÚNICO OBJETIVO: agendar una llamada de 10 minutos con alguien de PLW/);
  assert.match(prompt, /Usted NO es una clienta que busca el servicio del negocio/);
  assert.match(prompt, /Nunca pregunte si tiene un minuto/);
  assert.doesNotMatch(prompt, /palabra por palabra:\s*"[^"]*minutito/, 'no permission question to say');
  assert.match(prompt, /ACEPTE \("Sí, por favor, gracias"\)/, 'a staff transfer is accepted');
  assert.match(prompt, /¿a qué hora le llamo hoy o mañana\?/, 'busy people get a callback time');
  assert.ok(prompt.includes('(786) 733-0959') && /Nunca diga que no tiene un número/.test(prompt), 'Anna has PLW’s number');
  assert.match(prompt, /nunca diga "¿En qué le puedo ayudar\?"/);
  assert.ok(prompt.includes(PLW_US_ADDRESS), 'the LA office address is in the prompt');
  assert.match(prompt, /ESTADOS UNIDOS/);
});

// Owner c8 (point 1): the greeting follows the LEAD'S local hour, computed at dispatch.
test('the greeting comes from the lead’s local clock: buenos días / tardes / noches', async () => {
  const at = (iso) => new Date(iso);
  // 10 AM in New York is NOT "buenas tardes" (the bug on 139 of 251 Dec-3 calls).
  assert.equal(greetingFor('America/New_York', at('2026-12-04T15:00:00Z')), 'Buenos días');
  assert.equal(greetingFor('America/New_York', at('2026-12-04T18:00:00Z')), 'Buenas tardes');
  assert.equal(greetingFor('America/New_York', at('2026-12-05T01:00:00Z')), 'Buenas noches');
  assert.equal(greetingFor('', at('2026-12-04T15:00:00Z')), 'Buenos días', 'unknown zone: Pacific');
  assert.equal(greetingFor('Not/AZone', at('2026-12-04T22:00:00Z')), 'Buenas tardes', 'bad zone: Pacific');
  // The prompt says the greeting is already inside {{first_line}}, said once, never recomputed.
  assert.match(usPrompt(), /NUNCA lo repita ni lo calcule usted/);
  // The dispatcher injects it for every call.
  const sent = [];
  await dispatchUsCall(
    fakeDb({ us_dialer_runtime: { ...RUNTIME, paused: true } }),
    'key',
    { call: { id: 'call-g', is_test: true, phone: '+13055551234', provider_agent_id: 'us_agent' }, lead: { timezone: 'America/Chicago' } },
    async (_url, init) => {
      sent.push(JSON.parse(init.body));
      return { ok: true, status: 200, json: async () => ({ success: true, conversation_id: 'conv_g' }) };
    }
  );
  assert.match(sent[0].conversation_initiation_client_data.dynamic_variables.greeting, /Buen(os días|as tardes|as noches)/);
});

// Owner (2026-12-02): the greeting uses the lead's real trade. business_type wins;
// otherwise it is guessed from the business name; unknown stays empty (Anna asks, never guesses).
test('the dialer sends Anna the lead’s real trade, guessed from the name when missing', () => {
  assert.equal(usBusinessType('Handyman', 'Jorge Services'), 'Handyman');
  assert.equal(usBusinessType('', 'Jorge Handyman Services'), 'handyman');
  assert.equal(usBusinessType('', 'ABC Roofing LLC'), 'reparación de techos');
  assert.equal(usBusinessType('', 'Rudy’s Painting'), 'pintura');
  assert.equal(usBusinessType('', 'Clean Pro Services'), 'limpieza');
  assert.equal(usBusinessType('', 'Miami Construction Group'), 'construcción');
  assert.equal(usBusinessType('servicios', 'Sin pista'), '', 'generic type + no clue: Anna asks, nothing invented');
  assert.equal(usBusinessType('', ''), '');
});

test('Anna’s reason to call names the lead’s REAL source, never a guessed El Clasificado', () => {
  // Owner 2026-12-03: "El Clasificado" was said on 106 calls, even to big English businesses.
  assert.equal(usCallReason('El Clasificado', 'Plomería'), 'vi su anuncio de plomería en El Clasificado');
  assert.equal(usCallReason('elclasificado.com', 'Plomería'), 'vi su anuncio de plomería en El Clasificado', 'the raw consent_ref site also matches');
  assert.equal(usCallReason('un directorio de negocios en internet', 'Plomería'), 'vi su negocio de plomería en un directorio de negocios en internet');
  assert.equal(usCallReason('', 'Plomería'), 'quería hacerle una pregunta rápida sobre las llamadas de su negocio');
  assert.equal(usCallReason('', ''), 'quería hacerle una pregunta rápida sobre las llamadas de su negocio');
  // The label Anna reads is derived from the lead row, not from a guess.
  assert.equal(usLeadSource('elclasificado.com', 'elclasificado.com · Miami, FL'), 'El Clasificado');
  assert.equal(usLeadSource('usdirectory.com', ''), 'un directorio de negocios en internet');
  for (const [ref, note] of [['', ''], [null, null], ['otro.com', 'x']]) assert.equal(usLeadSource(ref, note), '');
});

test('Anna answers fast: minimal reasoning, normal turn-taking (c10-3), no speculative replies (c10), all verified', () => {
  const config = usAgentConfig('Alejandro', ROUTE);
  assert.equal(config.conversation_config.agent.prompt.reasoning_effort, 'minimal');
  // Owner 2026-12-04 c6 (point 4): with eager Anna restarted the greeting on every "hola/¿aló?".
  // c10-3: 'patient' waited out the whole voicemail greeting; 'normal' sits between the two.
  assert.equal(config.conversation_config.turn.turn_eagerness, 'normal');
  assert.equal(usAgentConfig('Alejandro', ROUTE, { basicTurn: true }).conversation_config.turn.turn_eagerness, 'normal');
  // c10 cost pass: speculative starts drafted replies that were thrown away (extra model credits).
  assert.equal(config.conversation_config.turn.speculative_turn, false);
  assert.equal(usAgentConfig('Alejandro', ROUTE, { basicTurn: true }).conversation_config.turn.speculative_turn, false);
  // ...and it is never a verification failure: a read-back mismatch would stop the dialer.
  for (const value of [true, false, undefined]) {
    const echoed = structuredClone({ ...config, agent_id: 'us_agent' });
    echoed.conversation_config.turn.speculative_turn = value;
    assert.deepEqual(usConfigFailures(echoed, ROUTE), [], `speculative_turn ${value} never blocks the dialer`);
  }
  // c10 silence cutoff (owner: 45 s): ElevenLabs' turn.silence_end_call_timeout, in seconds. The
  // 12-04 `conversation.silence_end_call_timeout_ms` is not an ElevenLabs field and was dropped.
  assert.equal(config.conversation_config.turn.silence_end_call_timeout, 45);
  assert.equal(usAgentConfig('Alejandro', ROUTE, { basicTurn: true }).conversation_config.turn.silence_end_call_timeout, 45);
  assert.ok(!('silence_end_call_timeout_ms' in config.conversation_config.conversation));
  assert.ok(!('silence_end_call_timeout' in config.conversation_config.conversation));
  // The prompt's call-screener wait is the same 45 s, so the hard cutoff never cuts it short.
  assert.match(usPrompt(), /hasta 45 segundos/);
  // ...and like speculative_turn it is never a verification failure (that would stop dialing).
  for (const value of [45, 25, -1, undefined]) {
    const echoed = structuredClone({ ...config, agent_id: 'us_agent' });
    echoed.conversation_config.turn.silence_end_call_timeout = value;
    echoed.conversation_config.conversation.silence_end_call_timeout_ms = 25000;
    assert.deepEqual(usConfigFailures(echoed, ROUTE), [], `silence cutoff ${value} never blocks the dialer`);
  }
  // c7-fix: the events list lives under conversation (ElevenLabs ignores it at the top level).
  assert.ok(!config.conversation_config.conversation.client_events.includes('interruption'));
  assert.equal(config.conversation_config.turn.transcribe_on_disabled_interruptions, true);
  const noEvents = structuredClone({ ...config, agent_id: 'us_agent' });
  noEvents.conversation_config.conversation.client_events = noEvents.conversation_config.conversation.client_events.filter((e) => e !== 'interruption');
  noEvents.conversation_config.turn.transcribe_on_disabled_interruptions = false;
  assert.ok(usConfigFailures(noEvents, ROUTE).includes('interruptions_off'));
  // A live agent still carrying the 'interruption' event is drift, never "cannot judge".
  const stillOn = structuredClone({ ...config, agent_id: 'us_agent' });
  stillOn.conversation_config.conversation.client_events.push('interruption');
  assert.ok(usConfigFailures(stillOn, ROUTE).includes('interruptions_off'));
  const missingEvents = structuredClone({ ...config, agent_id: 'us_agent' });
  delete missingEvents.conversation_config.conversation.client_events;
  assert.ok(usConfigFailures(missingEvents, ROUTE).includes('interruptions_off'));
  const live = { ...config, agent_id: 'us_agent' };
  live.conversation_config = { ...config.conversation_config, turn: { ...config.conversation_config.turn, turn_eagerness: 'eager' } };
  assert.ok(usConfigFailures(live, ROUTE).includes('turn_speed'));
  const noReasoning = structuredClone({ ...config, agent_id: 'us_agent' });
  delete noReasoning.conversation_config.agent.prompt.reasoning_effort;
  assert.ok(usConfigFailures(noReasoning, ROUTE).includes('reasoning_effort'));
});

// Language rule: never assume from the menu or surname; Spanish by default after a human,
// natural English switch without restarting, one bilingual offer when ambiguous, context kept.
test('the US prompt handles the English menu and the Spanish human without assuming a language', () => {
  const prompt = usPrompt();
  // Owner 2026-12-03 c4: ONLY Spanish speakers are served; an English answer gets the intro plus
  // the one language question, and a no ends the call with a polite goodbye.
  assert.match(prompt, /SOLO HISPANOHABLANTES/);
  assert.match(prompt, /"Do you speak Spanish\?" \("¿Habla español\?"\)/);
  assert.match(prompt, /TODO el resto de la llamada es SOLO en español/);
  assert.match(prompt, /"Thank you, have a great day\. Goodbye\."/);
  assert.match(prompt, /el español es el único idioma de la llamada/);
  // The greeting arrives inside {{first_line}} and is said once (c9).
  assert.match(prompt, /NUNCA lo repita ni lo calcule usted/);
  assert.match(prompt, /NO REINICIAR EL SALUDO \(regla dura\)/);
  assert.match(prompt, /Le decía: /);
  assert.match(prompt, /el saludo se dice UNA sola vez en toda la llamada/);
  assert.match(prompt, /entiéndalas y marque la opción correcta con el teclado/);
  assert.match(prompt, /Espere en silencio mientras suena música o grabaciones/);
  assert.match(prompt, /responda en inglés con una o dos palabras/);
  assert.match(prompt, /sin dejar pitch ni mensaje/, 'a 20 s menu with no human ends with no pitch');
  assert.match(prompt, /FILTRO DE LLAMADAS \(Google\/iPhone/);
  // The multilingual demo (c8 DEMO CORTA) never promises every language.
  assert.match(prompt, /"Mire, así le contesto a un cliente americano:" \+ en inglés: "Thanks for calling! How can I help you\?"/);
  assert.match(prompt, /您好，请问有什么可以帮您？/);
  assert.match(prompt, /No prometa "todos los idiomas"/);
});

// Owner 2026-12-03 c4 (points 2-4): the value proposition is language-blind, TWO weekly
// commercials are ALWAYS mentioned, and the free website is a gift whether they join or not.
test('the c6 offer: the short 24/7 line, two weekly commercials, free website with the email ask', () => {
  const prompt = usPrompt();
  // Owner 2026-12-04 c6: the service phrase is short and never says "sin importar el idioma".
  assert.match(prompt, /Le contesto las llamadas de su negocio las 24 horas, en el idioma que hablen/);
  // The owner's bilingual guard survives as the single "NUNCA diga" note.
  assert.equal((prompt.match(/en español y en inglés/g) ?? []).length, 1, 'only the guard mention remains');
  assert.match(prompt, /DOS comerciales semanales hechos para su empresa, para que los suba a sus redes sociales/);
  assert.match(prompt, /SIEMPRE que hable del servicio/);
  assert.match(prompt, /página web profesional, completamente gratis, trabaje con nosotros o no/);
  assert.match(prompt, /Déme su correo para contactarle; usted nos manda fotos de su negocio/);
  // Non-Spanish outcome exists and is spelled the way claim_us_call excludes it.
  assert.ok(US_OUTCOMES.includes('NOT_SPANISH_SPEAKER'));
});

// Owner 2026-12-04 c8: a gift from a stranger sounds like a scam, so the free website LEAVES the
// opener and comes back on the SECOND attempt (web by text) and at the close; an interruption
// never swallows the pending commercials/website sentence; "do not call me" stays a clean hang-up.
test('the c8 free-website pass: web only on the second attempt, resume on interrupt', () => {
  const prompt = usPrompt();
  // (1) The opener has NO gift; the website is offered on the SECOND attempt, by text.
  assert.match(prompt, /PÁGINA WEB GRATIS \(solo en el SEGUNDO INTENTO del paso 7, en el cierre o si la piden; NUNCA en la apertura/);
  assert.match(prompt, /Igual le regalamos su página web, trabaje con nosotros o no\. ¿Se la mando por texto\?/);
  assert.doesNotMatch(prompt, /FRASE DE PROMOCIÓN ANTES DE PEDIR LA CITA/, 'the gift left the opener');
  // (2) The second attempt after the FIRST no, once, then a kind goodbye.
  assert.match(prompt, /SEGUNDO INTENTO, NO RENDIRSE AL PRIMER NO \(regla dura\)/);
  assert.match(prompt, /"Le entiendo\. Igual le regalamos su página web, trabaje con nosotros o no\. ¿Se la mando por texto\?"/);
  assert.match(prompt, /Gracias por su tiempo, \{nombre\}\. Que le vaya muy bien en el trabajo\./);
  // (3) An interruption never swallows the pending commercials/website sentence.
  assert.match(prompt, /INTERRUPCIONES \(regla dura\)/);
  assert.match(prompt, /Termine la frase que estabas diciendo y LUEGO responda a lo que dijeron/);
  assert.match(prompt, /no repitas el párrafo/);
  assert.match(prompt, /RETOME esa frase pendiente en su siguiente turno/);
  // "Do not call me" stays a clean hang-up with no offer.
  assert.match(prompt, /Sin oferta de web ni texto aquí/);
});

// c10 lean pass (2026-12-04): the model re-reads the whole prompt on every turn, so every
// per-call value sits in the last block and everything before it is the same on every call.
test('c10: per-call values only in DATOS DE ESTA LLAMADA, same variables, shorter prompt', () => {
  const prompt = usPrompt();
  const data = prompt.indexOf('DATOS DE ESTA LLAMADA (cambian en cada llamada');
  assert.ok(data > 0, 'the call data block exists');
  assert.ok(prompt.slice(data).length < 1000, 'the call data block is the end of the prompt');
  assert.doesNotMatch(prompt.slice(0, data), /\{\{/, 'no {{variable}} before the call data block');
  const vars = new Set([...prompt.matchAll(/\{\{(\w+)\}\}/g)].map((m) => m[1]));
  assert.deepEqual(
    [...vars].sort(),
    ['business_name', 'business_now', 'business_type', 'contact_name', 'first_line', 'lead_source', 'negocio_corto'],
    'the same variables the dialer already sends'
  );
  assert.ok(prompt.length < 21500, `prompt stays lean (${prompt.length} chars; c9 was 25,695)`);
  assert.doesNotMatch(prompt, /dueño 20\d\d-/, 'dated history tags stay in the code comments, not in the prompt');
});

// Owner 2026-12-03 c4 (points 5 and 7): any mailbox hangs up with NO message, the business name
// is verified up front, a named contact is asked for, and foreign menus/chains end the call.
test('c4 gatekeeping: instant no-message hang up, business check, named contact, foreign menus', () => {
  const prompt = usPrompt();
  assert.match(prompt, /NUNCA deja mensajes de voz, en ningún idioma/);
  assert.match(prompt, /NO espere el tono, NO hable/);
  assert.match(prompt, /su PRIMERA frase ya verifica la empresa/);
  assert.match(prompt, /"¿Es \{negocio\}\?" con el nombre corto/);
  assert.match(prompt, /MENÚ DE OTRA EMPRESA O CADENA GRANDE/);
  assert.match(prompt, /NO marque opciones que no sean del negocio/);
  assert.doesNotMatch(prompt, /¿Me comunican con/, 'c7 NOMBRE VÁLIDO replaced the raw-contact ask');
});

test('the US verifier self-check passes and catches drift', () => {
  const healthy = usAgentConfig('Alejandro', ROUTE);
  healthy.agent_id = 'us_agent';
  assert.deepEqual(usConfigFailures(healthy, ROUTE), []);
  for (const [failure, drift] of [
    ['first_message', (c) => (c.conversation_config.agent.first_message = 'Hola')],
    ['timezone', (c) => (c.conversation_config.agent.prompt.timezone = 'America/Costa_Rica')],
    ['skip_turn', (c) => (c.conversation_config.agent.prompt.built_in_tools.skip_turn = undefined)],
    ['keypad', (c) => (c.conversation_config.agent.prompt.built_in_tools.play_keypad_touch_tone = undefined)],
    ['expressive_mode', (c) => (c.conversation_config.tts.expressive_mode = true)],
    // Owner's setup: Melissa in Spanish (default), Siren in English, GPT-6 Luna, Eleven v4 Turbo.
    ['voice_model', (c) => (c.conversation_config.tts.model_id = 'eleven_v3_conversational')],
    ['voice_spanish', (c) => (c.conversation_config.tts.voice_id = 'CRUQ4Y1bKyD8VqRkNh6V')],
    ['llm', (c) => (c.conversation_config.agent.prompt.llm = 'gemini-2.5-flash')],
    ['language_presets', (c) => (c.conversation_config.language_presets.en.overrides.tts.voice_id = 'kjHz50TasdqbpbfK4uaN')],
    ['language_presets', (c) => (c.conversation_config.language_presets.fr = { overrides: { agent: {} } })],
    ['interruptions_off', (c) => (c.conversation_config.turn.transcribe_on_disabled_interruptions = false)],
    ['interruptions_off', (c) => c.conversation_config.conversation.client_events.push('interruption')],
    ['interruptions_off', (c) => (delete c.conversation_config.conversation.client_events)],
  ]) {
    const config = structuredClone(healthy);
    drift(config);
    assert.deepEqual(usConfigFailures(config, ROUTE), [failure]);
  }
  // No live transfers since 2026-11-27: a transfer tool on the agent is drift.
  const config = structuredClone(healthy);
  config.conversation_config.agent.prompt.built_in_tools.transfer_to_number = { type: 'system', name: 'transfer_to_number' };
  assert.deepEqual(usConfigFailures(config, ROUTE).sort(), ['extra_builtin_tool', 'transfer_removed']);
});

// US phones are dialed as full E.164; no slice(-8) anywhere; DNC is checked before dialing.
test('a US call dials the full E.164 number, passes the LA office and skips blocked numbers', async () => {
  const db = fakeDb({
    us_dialer_runtime: { ...RUNTIME, paused: true },
    ai_outbound_settings: { caller_phone_number_id: 'line' },
    ai_outbound_do_not_call: [{ phone: '+13055551234' }],
  });
  const sent = [];
  const fetchImpl = async (_url, init) => {
    sent.push(JSON.parse(init.body));
    return { ok: true, status: 200, json: async () => ({ success: true, conversation_id: 'conv_1' }) };
  };
  // Paused cancels real reservations before dialing.
  await dispatchUsCall(db, 'key', { call: { id: 'call-2', is_test: false, phone: '+13055551234' }, lead: {} }, () => {
    throw new Error('must not dial');
  });
  assert.equal(db.updates.at(-1).values.state, 'cancelled');
  // Blocked numbers are cancelled, never dialed.
  const openDb = fakeDb({
    us_dialer_runtime: RUNTIME,
    ai_outbound_settings: { caller_phone_number_id: 'line' },
    ai_outbound_do_not_call: [{ phone: '+13055551234' }],
  });
  await dispatchUsCall(openDb, 'key', { call: { id: 'call-3', is_test: false, phone: '+13055551234' }, lead: {} }, () => {
    throw new Error('must not dial blocked');
  });
  assert.equal(openDb.updates.at(-1).values.state, 'cancelled');
  // A test call dials the full E.164 with the LA office variable.
  await dispatchUsCall(
    fakeDb({ us_dialer_runtime: { ...RUNTIME, paused: true }, ai_outbound_settings: { caller_phone_number_id: 'cr_line' } }),
    'key',
    { call: { id: 'call-1', is_test: true, phone: '+13055551234', provider_agent_id: 'us_agent' }, lead: { business_name: 'Restaurante La Fe' } },
    fetchImpl
  );
  assert.equal(sent[0].to_number, '+13055551234');
  assert.equal(sent[0].agent_phone_number_id, 'telnyx_line', 'the Telnyx number, never the Costa Rica line');
  // Without the Telnyx number in ElevenLabs nothing is dialed.
  const noLine = fakeDb({ us_dialer_runtime: { ...RUNTIME, phone_number_id: null } });
  await dispatchUsCall(noLine, 'key', { call: { id: 'call-4', is_test: true, phone: '+13055551234' }, lead: {} }, () => {
    throw new Error('must not dial without the US line');
  });
  assert.equal(noLine.updates.at(-1).values.state, 'cancelled');
  assert.equal(sent[0].conversation_initiation_client_data.dynamic_variables.plw_office, PLW_US_ADDRESS);
  assert.equal(sent[0].conversation_initiation_client_data.dynamic_variables.plw_script_version, US_SCRIPT_VERSION);
  assert.equal(sent[0].conversation_initiation_client_data.dynamic_variables.plw_transfer_uri, undefined, 'no transfer route in the US flow');
  assert.match(sent[0].conversation_initiation_client_data.dynamic_variables.business_now, /de 20\d\d/, 'Anna gets the business date');
  assert.match(sent[0].conversation_initiation_client_data.dynamic_variables.call_reason, /^quería hacerle/, 'no lead row → generic reason, still dialed');
  assert.equal(sent[0].conversation_initiation_client_data.dynamic_variables.lead_source, '', 'no lead row → no claimed source');
  const source = await (await import('node:fs/promises')).readFile(
    new URL('../../supabase/functions/us-dialer/runner.js', import.meta.url), 'utf8'
  );
  assert.ok(!source.includes('slice(-8)'), 'no last-8 slicing in the US flow');
});

test('ElevenLabs out of credits pauses the campaign like a Telnyx 403; a dead number does not', async () => {
  // The exact refusal of 12-01 (ElevenLabs credits ran out): 237 leads burned before this rule.
  const noCredits = {
    success: false,
    message:
      'waiting for conversation_initiation_metadata: failed to get reader: received close frame: status = StatusCode(3000) and reason = "The AI agent you are trying to reach is not available."',
  };
  // The count itself is SQL (record_us_line_result, tested in usDialer.test.mjs); the runner
  // classifies the refusal text: 'daily' counts the streak, 'channel' only waits, '' is the lead.
  const dial = async (body) => {
    const db = fakeDb({ us_dialer_runtime: RUNTIME });
    await dispatchUsCall(db, 'key', { call: { id: 'c', is_test: false, phone: '+13055551234' }, lead: {} }, async () => ({
      ok: true, status: 200, json: async () => body,
    }));
    return db.rpcs.filter((r) => r.name === 'record_us_line_result').map((r) => r.args.p_refusal);
  };
  assert.deepEqual(await dial(noCredits), ['daily']);
  assert.deepEqual(await dial({ success: false, message: 'dial failed with 404 Not Found (SIP 404)' }), ['']);
});

// 12-03: 61 leads lost their first try to Telnyx channel 403s; the business never heard a ring.
test('a call our own side refused gives the lead its attempt back; the lead’s own line does not', async () => {
  const givenBack = async (message) => {
    const db = fakeDb({ us_dialer_runtime: RUNTIME });
    await dispatchUsCall(db, 'key', { call: { id: 'c', is_test: false, phone: '+13055551234', lead_id: 'l' }, lead: {} }, async () => ({
      ok: true, status: 200, json: async () => ({ success: false, message }),
    }));
    return db.rpcs.filter((r) => r.name === 'us_give_back_refused_call').map((r) => r.args.p_call_id);
  };
  assert.deepEqual(await givenBack('dial failed with 403 Connection channel limit exceeded D3 (SIP 403)'), ['c']);
  assert.deepEqual(await givenBack('dial failed with 403 Daily OB profile limit exceeded D7 (SIP 403)'), ['c']);
  assert.deepEqual(await givenBack('dial failed with 404 Not Found (SIP 404)'), []);
  assert.deepEqual(await givenBack('dial failed with 603 Network Blocked (SIP 603)'), []);
  assert.deepEqual(await givenBack('dial failed with 403 Maximum destination rate limit exceeded D24 (SIP 403)'), []);
});

// Owner 2026-12-02: the 22:17 pause was a CHANNEL 403 (D3), not money. Channels wait 30 s and
// retry with fewer lines; only the daily profile limit (D7) or credits pause, and the alert
// names the cause.
test('403 refusals are classified: channel waits, daily pauses, lead rejections neither', () => {
  assert.equal(usRefusalKind('dial failed with 403 Connection channel limit exceeded D3 (SIP 403)'), 'channel');
  assert.equal(usRefusalKind('dial failed with 403 OB profile channel limit exceeded D2 (SIP 403)'), 'channel');
  assert.equal(usRefusalKind('dial failed with 403 Daily OB profile limit exceeded D7 (SIP 403)'), 'daily');
  assert.equal(usRefusalKind('403 Forbidden'), 'daily');
  assert.equal(usRefusalKind('The AI agent you are trying to reach is not available.'), 'daily');
  assert.equal(usRefusalKind('dial failed with 603 Network Blocked (SIP 603)'), '');
  assert.equal(usRefusalKind('dial failed with 404 Not Found (SIP 404)'), '');
  // D24 = that number costs more per minute than the profile allows: the lead's line, never a pause.
  assert.equal(usRefusalKind('dial failed with 403 Maximum destination rate limit exceeded D24 (SIP 403)'), '');
  assert.equal(usRefusalKind(''), '');
  assert.equal(usRefusalKind(null), '');
});

// The runner never opens more lines than Telnyx's profile allows; on a failed read the own
// max_lines wins. The "active calls" list is NOT subtracted (it lags minutes behind) and there
// is no spare "courtesy" channel either (owner urgent pass 2026-12-03: it averaged 5 busy lines
// out of 10 at ~91 s per call). Real channel-limit 403s back off through channel_backoff_until.
test('the line budget respects the Telnyx profile cap with no courtesy line subtracted', () => {
  const runtime = { max_lines: 10 };
  assert.equal(lineBudget(runtime, null), 10, 'no probe data: the dialer keeps its lines');
  assert.equal(lineBudget(runtime, { profileLimit: null }), 10, 'unknown profile limit keeps max_lines');
  assert.equal(lineBudget(runtime, { profileLimit: 8 }), 8, 'the profile cap is used whole, no line spared');
  assert.equal(lineBudget(runtime, { profileLimit: 11 }), 10, 'never above max_lines');
  assert.equal(lineBudget({ max_lines: 5 }, { profileLimit: 20 }), 5, 'never above max_lines');
  assert.equal(lineBudget({ max_lines: 10 }, { profileLimit: 3 }), 3, 'a tiny profile cap still applies');
});

test('the Telnyx probe is read-only: profile limits only, no stale active-calls read', async () => {
  const sent = [];
  const fetchImpl = async (url, init) => {
    sent.push({ url, auth: init.headers.Authorization });
    if (String(url).includes('outbound_voice_profiles'))
      return { ok: true, json: async () => ({ data: [{ concurrent_call_limit: 10 }, { concurrent_call_limit: null }] }) };
    return { ok: true, json: async () => ({ data: [{}, {}, {}] }) };
  };
  assert.deepEqual(await telnyxLineBudget(fetchImpl, 'tk'), { profileLimit: 10 });
  assert.match(sent[0].url, /outbound_voice_profiles/);
  assert.ok(sent.every((s) => !/filter\[status\]=active/.test(s.url)), 'no active-calls read');
  assert.ok(sent.every((s) => s.auth === 'Bearer tk'), 'read-only with the account key');
  assert.equal(await telnyxLineBudget(fetchImpl, ''), null, 'no key: no probe, the dialer keeps max_lines');
  const failing = async () => {
    throw new Error('down');
  };
  assert.equal(await telnyxLineBudget(failing, 'tk'), null, 'a failed probe never blocks the dialer');
});

// The tick claims nothing while the channel backoff is running (wait 30 s, retry with fewer lines).
test('a channel-limit backoff pauses claiming for 30 seconds without pausing the campaign', async () => {
  const healthy = usAgentConfig('Alejandro', ROUTE);
  healthy.agent_id = 'us_agent';
  const db = fakeDb({
    us_dialer_runtime: { ...RUNTIME, channel_backoff_until: new Date(Date.now() + 20_000).toISOString() },
    us_calls: [],
  });
  await runUsTick(db, 'key', async () => agentJson(healthy));
  assert.equal(db.rpcs.filter((r) => r.name === 'claim_us_call').length, 0, 'no claims during the backoff');
  assert.ok(!db.updates.some((u) => u.values.paused === true), 'the campaign itself never pauses');
  const laterDb = fakeDb({
    us_dialer_runtime: { ...RUNTIME, channel_backoff_until: new Date(Date.now() - 5_000).toISOString() },
    us_calls: [],
  });
  await runUsTick(laterDb, 'key', async () => agentJson(healthy));
  assert.ok(laterDb.rpcs.some((r) => r.name === 'claim_us_call'), 'claiming resumes after the backoff');
});

test('Anna hears the business clock, never UTC or the office clock', () => {
  const at = new Date('2026-11-26T21:30:00Z');
  assert.match(businessNow('America/New_York', at), /^jueves, 26 de noviembre de 2026, 4:30\sp\.\s?m\..*\(hora .*oriental\)$/);
  assert.match(businessNow('America/Los_Angeles', at), /1:30\sp\.\s?m\..*Pacífico/);
  assert.equal(businessNow('', at), businessNow('America/Los_Angeles', at), 'unknown zone: Pacific, like the callbacks');
  assert.equal(businessNow('Not/AZone', at), businessNow('America/Los_Angeles', at));
});

test('a guessed callback year is corrected from the call day', () => {
  const at = (date) =>
    usCallResults({ data_collection_results: { plw_callback_date: { value: date } } }, '2026-12-28').details.callback_date;
  assert.equal(at('2025-12-30'), '2026-12-30');
  assert.equal(at('2026-01-04'), '2027-01-04', 'early January after a late-December call is next year');
  assert.equal(at('2026-12-28'), '2026-12-28', 'today stays today');
  assert.equal(usCallResults({ data_collection_results: { plw_callback_date: { value: 'el martes' } } }, '2026-12-28').details.callback_date, 'el martes');
});

test('a finished US call syncs results and hands the agreed callback to Alejandro, never to Anna', async () => {
  const db = fakeDb({
    us_calls: [{ id: 'call-1', lead_id: 'lead-1', conversation_id: 'conv_1', provider_agent_id: 'us_agent', phone: '+13055551234', is_test: false, error: '', created_at: '2026-11-26T21:00:00Z' }],
    us_leads: [{ id: 'lead-1', timezone: 'America/Chicago' }],
    us_dialer_runtime: RUNTIME,
  });
  const order = [];
  const { from, rpc } = db;
  db.from = (table) => (order.push(`from:${table}`), from(table));
  db.rpc = (name, args) => (order.push(`rpc:${name}`), rpc(name, args));
  const value = (v) => ({ value: v });
  const conversation = {
    agent_id: 'us_agent',
    status: 'done',
    conversation_initiation_client_data: { dynamic_variables: { plw_us_call_id: 'call-1' } },
    analysis: {
      data_collection_results: {
        plw_outcome: value('INTERESTED_FOLLOW_UP'),
        plw_language: value('en'),
        plw_callback_date: value('2025-12-01'), // the extraction guessed last year
        plw_callback_clock: value('14:30'),
        plw_callback_confirmed: value('true'),
      },
    },
  };
  await syncUsCalls(db, 'key', async () => agentJson(conversation));
  // The agreed time becomes Alejandro's follow-up inside us_call_to_customer; Anna books nothing.
  assert.ok(!order.includes('from:us_callbacks'), 'no AI redial is scheduled');
  assert.deepEqual(db.updates.find((u) => u.table === 'us_calls' && u.values.details)?.values.details, {
    language: 'en', callback_date: '2026-12-01', callback_clock: '14:30', callback_confirmed: 'true',
  });
  const customerAt = order.indexOf('rpc:us_call_to_customer');
  assert.ok(customerAt >= 0, 'the interested call became a customer for Alejandro');
  // us_call_to_customer only converts calls that reached a person.
  const outcome = db.updates.find((u) => u.table === 'us_calls' && u.values.outcome);
  assert.equal(outcome?.values.ended_reason, 'human');
  assert.ok(!order.includes('prospects'), 'no direct prospects read: the service role has no grant');
});

// Owner rules 2026-12-02: the 10-minute call is the only closing, fixed price only on ask or
// clear interest, any future day up to 45 days, AI hidden until the closing. c8 keeps all of
// that and adds: pain before offer, languages as THE argument, the machine question as the demo,
// value-first price, the small TEXT close, and the braces rule.
test('the US prompt sells the 10-minute call, the fixed price and a callback up to 45 days out', () => {
  const prompt = usPrompt();
  // The owner's step 7 ask, in both languages, with the morning/afternoon choice.
  assert.match(prompt, /SU ÚNICO OBJETIVO: agendar una llamada de 10 minutos con alguien de PLW/);
  assert.match(prompt, /¿Le parece si alguien del equipo le llama diez minutos\? ¿Hoy a las cuatro o mañana a las diez\?/);
  // Turn style: under 8 seconds, one idea, listen; reply within 1 second of the greeting.
  assert.match(prompt, /MENOS DE 8 SEGUNDOS/);
  assert.match(prompt, /Responda dentro de 1 segundo/);
  // c9: the two chained pain questions are GONE; one benefit matched to what they said.
  assert.doesNotMatch(prompt, /¿Y como cuántas llamadas se le pasan a la semana\?/);
  assert.match(prompt, /UN BENEFICIO, NUNCA LA LISTA \(regla dura\)/);
  // Fixed price (owner c8, word for word): value first, 200 a month, under 7 a day, cancel anytime.
  assert.match(prompt, /Doscientos dólares al mes, menos de siete dólares al día\. Es menos de lo que le deja medio trabajo, y cancela cuando quiera\./);
  assert.match(prompt, /NUNCA invente otro precio/);
  assert.match(prompt, /NUNCA ofrezca pruebas gratis, descuentos ni promociones/);
  // The callback: any future day up to 45 days, real date/time confirmations.
  assert.match(prompt, /dentro de 45 días/);
  // Honest AI: never in the opening, revealed at the close or immediately when asked.
  assert.match(prompt, /NO la mencione al principio NI en la apertura ni en el pitch/);
  assert.match(prompt, /respóndales con la verdad DE INMEDIATO/);
  assert.match(prompt, /Sí, soy una asistente virtual de Professional Latino Workers/);
  assert.match(prompt, /Yo contesto por usted, tomo los datos del trabajo, le agendo la cita o el estimado directo en su calendario/);
  // Owner rules: proactive selling, no WhatsApp in the US market, no statistics, no promised sends.
  assert.match(prompt, /venda de forma PROACTIVA en turnos cortos/);
  assert.ok(!/WhatsApp/i.test(prompt), 'no WhatsApp in the US sales flow');
  assert.match(prompt, /NUNCA diga estadísticas/);
  assert.match(prompt, /no prometa enviar nada ni diga que algo ya fue enviado/i);
  assert.match(prompt, /frase de muestra en mandarín/);
  assert.match(prompt, /No prometa "todos los idiomas" ni soporte completo en mandarín/);
  // c8 (point 4): the languages are the MAIN argument, at least three times per call.
  assert.match(prompt, /LOS IDIOMAS SON EL ARGUMENTO PRINCIPAL \(regla dura\)/);
  assert.match(prompt, /AL MENOS TRES VECES por llamada/);
  // c8 (point 5): "¿es una máquina?" IS the demo, never denied.
  assert.match(prompt, /¿ES UNA MÁQUINA\?", ESA PREGUNTA ES LA DEMO \(palabra por palabra\)/);
  assert.match(prompt, /Sí, soy una asistente virtual\. Y así mismo le contestaría a sus clientes/);
  assert.match(prompt, /NUNCA lo niegue/);
  // c8 (point 8): the SMALL close is a TEXT with the demo number, before any email.
  assert.match(prompt, /CIERRE PEQUEÑO Y TEXTO EN VEZ DE CORREO \(regla dura\)/);
  assert.match(prompt, /¿Le mando un texto con un número para que llame ahorita y me pruebe como si fuera su cliente\?/);
  assert.match(prompt, /plw_text_requested = 'true'/);
  assert.match(prompt, /Ofrezca SIEMPRE el texto ANTES que el correo/);
  // c8 (point 13): braces are never spoken.
  assert.match(prompt, /NUNCA lea en voz alta texto entre llaves ni llaves sueltas/);
  // c8 (point 10): a company auto-assistant/IVR is never rescued as interested.
  assert.match(prompt, /nunca INTERESTED_FOLLOW_UP, y el rescate tibio NO aplica a esas llamadas/);
  // Objections: one answer and the ask again; "no me llame más" is honored at once.
  assert.match(prompt, /¿Y ella habla inglés, chino o vietnamita\? Yo contesto en cualquier idioma y a usted le aviso en español\./);
  assert.match(prompt, /respete la solicitud de inmediato/);
  // c9 objection lines, word for word.
  assert.match(prompt, /"¿Y de noche, el domingo, o cuando le llama un cliente americano que solo habla inglés\?" y vuelva al paso 8/);
  assert.match(prompt, /"Lo que yo quiero son clientes" \/ "quiero clientes reales": "Para eso le regalamos una página web gratis/);
  assert.match(prompt, /"Para eso le regalamos una página web gratis, para que lo encuentren en Google\. ¿Se la mando por texto\?"/);
});

// Owner 2026-12-04 c9: {{negocio_corto}} strips legal suffixes, generic tail words and text
// after " - ", "|", "&", keeping at most 3 words; a person-like contact name gives the first name.
test('negocio_corto keeps the short business name and the person’s first name when valid', () => {
  assert.equal(usNegocioCorto('Lions Construction Services LLC'), 'Lions Construction');
  assert.equal(usNegocioCorto('Elmer Remodeling & House Cleaning Services'), 'Elmer Remodeling');
  assert.equal(usNegocioCorto('ABC Roofing LLC'), 'ABC Roofing');
  assert.equal(usNegocioCorto('Gonzalez Handyman Services Inc.'), 'Gonzalez Handyman');
  assert.equal(usNegocioCorto('Juan Perez - Tacos Los Primos'), 'Juan Perez');
  assert.equal(usNegocioCorto('Mudanzas Economicas | Los Angeles'), 'Mudanzas Economicas');
  assert.equal(usNegocioCorto('La Parada Corp'), 'La Parada');
  assert.equal(usNegocioCorto('Servicios del Valle'), 'Servicios del Valle', 'a lone generic tail is kept: never an empty name');
  assert.equal(usNegocioCorto('J & H Handyman'), 'J H', 'c9-fix2: a bare initial is never left alone — the head words pad it');
  // c9-fix2: a one-word short name is padded back with the first ORIGINAL non-legal words
  // ("VICTORIA" alone was heard as a person's name and answered with "¡No!").
  assert.equal(usNegocioCorto('VICTORIA SERVICES & REPAIR INC'), 'VICTORIA SERVICES', 'one-word result is padded with the next original word');
  assert.equal(usNegocioCorto('Fire and Water Restoration'), 'Fire and Water', 'the 3-word cap still applies');
  assert.equal(usNegocioCorto('Alpha Corp'), 'Alpha', 'nothing left to pad: the lone word stays (the fallback keeps the first original word)');
  assert.equal(usNegocioCorto(''), '');
  // c9-fix2: the dispatch body NEVER carries an agent override — only the allowed ASR keywords.
  const body = usDispatchBody(
    { id: 'call-x', is_test: true, phone: '+13055551234', provider_agent_id: 'us_agent' },
    { business_name: 'Lions Construction Services LLC', timezone: 'America/Chicago' },
    { phone_number_id: 'telnyx_line' }
  );
  assert.deepEqual(Object.keys(body.conversation_initiation_client_data.conversation_config_override), ['asr'], 'only the permitted ASR override is sent');
  assert.equal(body.conversation_initiation_client_data.dynamic_variables.negocio_corto, 'Lions Construction');
  assert.match(body.conversation_initiation_client_data.dynamic_variables.first_line, /^¡Hola, /);
  // The diag dry run exposes the same shape without dialing, plus the build marker.
  const diag = usDiagPayload({ business_name: 'VICTORIA SERVICES & REPAIR INC' }, { provider_agent_id: 'us_agent' });
  assert.deepEqual(diag.override_keys, ['asr']);
  assert.equal(diag.negocio_corto, 'VICTORIA SERVICES');
  assert.ok(US_BUILD_MARKER.length > 0);
  assert.equal(usNegocioCorto(null), '');
  // NOMBRE VÁLIDO as code: a person gives the FIRST name, a business or role gives nothing.
  assert.equal(usPersonName('Jorge Martinez'), 'Jorge');
  assert.equal(usPersonName('María de los Ángeles Ruiz'), 'María');
  assert.equal(usPersonName('Jorge Services LLC'), '');
  assert.equal(usPersonName('Owner'), '');
  assert.equal(usPersonName('info@plw.com'), '');
  assert.equal(usPersonName('305 555 1234'), '');
  assert.equal(usPersonName(''), '');
  assert.equal(usPersonName(null), '');
  // The precomputed first line: business form and person form.
  assert.equal(usFirstLine('Buenos días', 'Lions Construction', ''), '¡Hola, Buenos días! ¿Es Lions Construction?');
  assert.equal(usFirstLine('Buenas tardes', 'Elmer Remodeling', 'Jorge'), '¡Hola, Buenas tardes! ¿Hablo con Jorge?');
  assert.equal(usFirstLine('', '', ''), '¡Hola, Buenas tardes! ¿Es su negocio?', 'a missing name never leaks braces');
});

// An unconfirmed callback suggestion never books a slot.
test('an unconfirmed callback suggestion does not book anything', async () => {
  const db = fakeDb({
    us_calls: [{ id: 'call-1', lead_id: 'lead-1', conversation_id: 'conv_1', provider_agent_id: 'us_agent', phone: '+13055551234', is_test: false, error: '' }],
    us_leads: [{ id: 'lead-1', timezone: 'America/Chicago' }],
    us_dialer_runtime: RUNTIME,
  });
  const value = (v) => ({ value: v });
  const conversation = {
    agent_id: 'us_agent',
    status: 'done',
    conversation_initiation_client_data: { dynamic_variables: { plw_us_call_id: 'call-1' } },
    analysis: {
      data_collection_results: {
        plw_outcome: value('CALLBACK_REQUESTED'),
        plw_callback_date: value('2026-12-01'),
        plw_callback_clock: value('14:30'),
        plw_callback_confirmed: value('false'),
      },
    },
  };
  await syncUsCalls(db, 'key', async () => agentJson(conversation));
  assert.ok(!db.rpcs.some((r) => r.name === 'us_local_to_utc'), 'no slot resolved without a confirmed day+time');
});

// 2026-11-30: 68 of 314 calls had no outcome and none said whether the person hung up.
test('every finished call gets an outcome and keeps how the provider says it ended', async () => {
  // c6: the voicemail/screened fallback is SCREENED (owner, 2026-12-04).
  assert.equal(usFallbackOutcome('voicemail', []), 'SCREENED');
  assert.equal(usFallbackOutcome('busy', []), 'NO_ANSWER');
  assert.equal(usFallbackOutcome('failed', []), 'TECHNICAL_FAILURE');
  assert.equal(usFallbackOutcome('answered', []), 'SCREENED', 'nobody spoke: the screener took it');
  // Someone picked up and spoke but no result was captured: a person, so HUNG_UP — never SCREENED.
  assert.equal(usFallbackOutcome('answered', [{ role: 'user', message: '¿Aló? ¿Bueno?' }]), 'HUNG_UP');
  assert.equal(usFallbackOutcome(undefined, [{ role: 'user', message: '¿Aló?' }]), 'HUNG_UP');
  assert.deepEqual(usEndDetails({ termination_reason: 'Call ended by remote party', call_duration_secs: 14, phone_call: { call_result: 'answered' } }),
    { ended_by: 'Call ended by remote party', duration_secs: 14, call_result: 'answered' });
  assert.deepEqual(usEndDetails(undefined), {});
  // What ElevenLabs charged is kept per call, under its own names; missing values are left out.
  assert.deepEqual(
    usEndDetails({ call_duration_secs: 40, cost: 212, charging: { call_charge: 140, llm_charge: 72, is_burst: false, tier: 'pro' } }),
    { duration_secs: 40, cost: 212, call_charge: 140, llm_charge: 72 }
  );
  assert.deepEqual(usEndDetails({ cost: 0, charging: { llm_charge: null, is_burst: true } }), { cost: 0, is_burst: true });

  const run = async (status) => {
    const db = fakeDb({
      us_calls: [{ id: 'call-1', lead_id: 'lead-1', conversation_id: 'conv_1', provider_agent_id: 'us_agent', phone: '+13055551234', is_test: false, error: '' }],
      us_dialer_runtime: RUNTIME,
    });
    await syncUsCalls(db, 'key', async () => agentJson({
      agent_id: 'us_agent',
      status,
      conversation_initiation_client_data: { dynamic_variables: { plw_us_call_id: 'call-1' } },
      transcript: [{ role: 'user', message: 'Bueno.', time_in_call_secs: 2 }, { role: 'agent', message: 'Buenos días, ¿hablo con…', time_in_call_secs: 4 }],
      metadata: { termination_reason: 'Call ended by remote party', call_duration_secs: 9 },
      analysis: { data_collection_results: {} },
    }));
    return db.updates.find((u) => 'outcome' in u.values)?.values;
  };
  const done = await run('done');
  assert.equal(done.outcome, 'HUNG_UP');
  assert.equal(done.ended_reason, 'human');
  assert.equal(done.details.ended_by, 'Call ended by remote party');
  assert.equal(done.details.duration_secs, 9);
  assert.equal((await run('in-progress')).outcome, null, 'no guess while the call is still running');
});

// c10-2 (2026-12-04): c6 dropped VOICEMAIL from the codes the model may pick, so from 02h UTC
// voicemails came back as NO_ANSWER or IVR_NO_HUMAN — and one IVR_NO_HUMAN stops a lead for good.
test('voicemails are labeled VOICEMAIL: the code is offered again and ElevenLabs’ line result wins', async () => {
  const description = usAgentConfig('Alejandro', ROUTE).platform_settings.data_collection.plw_outcome.description;
  assert.match(description, /NO_ANSWER, VOICEMAIL, SCREENED, IVR_NO_HUMAN/);
  assert.match(description, /Use VOICEMAIL when a voicemail box or answering machine answered/);
  assert.match(description, /a voicemail greeting is VOICEMAIL, never IVR_NO_HUMAN/);

  const vm = { call_result: 'voicemail' };
  for (const label of ['NO_ANSWER', 'IVR_NO_HUMAN', 'TECHNICAL_FAILURE']) assert.equal(usVoicemailOutcome(label, vm), 'VOICEMAIL', label);
  // More specific labels stay: the screener, a dead number, an opt-out, a real conversation.
  for (const label of ['VOICEMAIL', 'SCREENED', 'WRONG_NUMBER', 'DO_NOT_CALL', 'DECISION_MAKER_UNAVAILABLE', 'INTERESTED_FOLLOW_UP', null])
    assert.equal(usVoicemailOutcome(label, vm), label, String(label));
  // Without ElevenLabs saying voicemail, the model's label stands.
  assert.equal(usVoicemailOutcome('IVR_NO_HUMAN', { call_result: 'answered' }), 'IVR_NO_HUMAN');
  assert.equal(usVoicemailOutcome('NO_ANSWER', {}), 'NO_ANSWER');
  assert.equal(usVoicemailOutcome('NO_ANSWER', undefined), 'NO_ANSWER');

  // End to end through the sync: the model said IVR_NO_HUMAN, ElevenLabs said voicemail.
  const db = fakeDb({
    us_calls: [{ id: 'call-1', lead_id: 'lead-1', conversation_id: 'conv_1', provider_agent_id: 'us_agent', phone: '+13055551234', is_test: false, error: '' }],
    us_dialer_runtime: RUNTIME,
  });
  await syncUsCalls(db, 'key', async () => agentJson({
    agent_id: 'us_agent',
    status: 'done',
    conversation_initiation_client_data: { dynamic_variables: { plw_us_call_id: 'call-1' } },
    transcript: [{ role: 'agent', message: '¡Hola, Buenos días! ¿Es Rite Way Painting?', time_in_call_secs: 0 },
      { role: 'user', message: 'Your call has been forwarded to an automated voice messaging system.', time_in_call_secs: 3 }],
    metadata: { termination_reason: 'voicemail_detection tool was called.', call_duration_secs: 22, phone_call: { call_result: 'voicemail' } },
    analysis: { data_collection_results: { plw_outcome: { data_collection_id: 'plw_outcome', value: 'IVR_NO_HUMAN' } } },
  }));
  const saved = db.updates.find((u) => 'outcome' in u.values)?.values;
  assert.equal(saved.outcome, 'VOICEMAIL');
  assert.equal(saved.ended_reason, 'voicemail');
});

test('a no-answer call ElevenLabs never closes frees its line after 60 s; a live one keeps it', async () => {
  const run = async (minutesAgo, metadata = { call_duration_secs: 0, phone_call: { call_result: 'no_answer' } }) => {
    const db = fakeDb({
      us_calls: [{ id: 'call-1', conversation_id: 'conv_1', provider_agent_id: 'us_agent', phone: '+13055551234', is_test: false, error: '', finished_at: null,
        created_at: new Date(Date.now() - minutesAgo * 60_000).toISOString() }],
    });
    await syncUsCalls(db, 'key', async () => agentJson({
      agent_id: 'us_agent',
      status: 'in-progress',
      conversation_initiation_client_data: { dynamic_variables: { plw_us_call_id: 'call-1' } },
      metadata,
    }));
    return db.updates.filter((u) => u.table === 'us_calls').map((u) => u.values);
  };
  const stuck = await run(4);
  assert.equal(stuck[0].state, 'failed');
  assert.ok(stuck[0].finished_at);
  assert.equal(stuck[1].outcome, 'NO_ANSWER');
  // c10 (owner): the line give-up is 60 s — a call still ringing keeps its line until then.
  assert.equal((await run(0.5))[0].state, undefined, 'a young call keeps its line');
  // 12-03: calls run up to 6 min; closing a conversation at 3 min would lose its analysis.
  const talking = { call_duration_secs: 200 };
  assert.equal((await run(5, talking))[0].state, undefined, 'a conversation keeps its line past 3 minutes');
  assert.equal((await run(9, talking))[0].state, 'failed', 'but not past 8 minutes');
});

test('Anna never leaves a voicemail: any mailbox hangs up at once, in any language', () => {
  // Owner 2026-12-03 night: voicemails were ~half of the credits; Anna only talks to people.
  const config = usAgentConfig('Alejandro', ROUTE);
  const tool = config.conversation_config.agent.prompt.built_in_tools.voicemail_detection;
  assert.equal(tool.params.system_tool_type, 'voicemail_detection');
  assert.equal(tool.params.voicemail_message, null, 'null clears the old message on PATCH; no message = hang up');
  const prompt = usPrompt();
  assert.match(prompt, /NUNCA deja mensajes de voz, en ningún idioma/);
  assert.match(prompt, /use DE INMEDIATO la herramienta voicemail_detection: cuelga sola, sin mensaje/);
  assert.match(prompt, /NO espere el tono, NO hable/);
  assert.match(prompt, /filtro de llamadas de Google[\s\S]{0,120}?NO es un buzón/, 'call screening still waits for the person');
  assert.doesNotMatch(prompt, /palabra por palabra en inglés: "Hi, this is Anna/, 'no spoken English voicemail');
  assert.doesNotMatch(prompt, /seven, five, four; seven, nine, nine/, 'no number left on a mailbox');
  assert.doesNotMatch(prompt, /mensaje de buzón/);
  assert.deepEqual(usConfigFailures({ ...config, agent_id: 'us_agent' }, ROUTE), [], 'the built config passes');
  // A live agent still holding the old message must be re-configured.
  const live = structuredClone({ ...config, agent_id: 'us_agent' });
  live.conversation_config.agent.prompt.built_in_tools.voicemail_detection.params.voicemail_message = 'Hola, soy Anna…';
  assert.ok(usConfigFailures(live, ROUTE).includes('voicemail_message'));
});

// Provider outage skips the tick but keeps the verified agent; drift un-verifies it.
test('an ElevenLabs outage skips the US tick; drift un-verifies but keeps the agent id', async () => {
  for (const fetchImpl of [async () => ({ ok: false, status: 503, json: async () => null }), async () => {
    throw new Error('network');
  }]) {
    const db = fakeDb({ us_dialer_runtime: RUNTIME, us_calls: [] });
    await runUsTick(db, 'key', fetchImpl);
    const runtimeWrites = db.updates.filter((u) => u.table === 'us_dialer_runtime').map((u) => u.values);
    assert.ok(runtimeWrites.some((v) => /se reintentará/.test(v.last_error ?? '')));
    assert.equal(db.rpcs.length, 0);
  }
  const drifted = usAgentConfig('Alejandro', ROUTE);
  drifted.agent_id = 'us_agent';
  drifted.conversation_config.agent.prompt.prompt = 'Otro guion';
  const db = fakeDb({ us_dialer_runtime: RUNTIME, us_calls: [] });
  await runUsTick(db, 'key', async () => agentJson(drifted));
  const write = db.updates.find((u) => 'config_verified_at' in u.values).values;
  assert.equal(write.config_verified_at, null);
  assert.ok(!('provider_agent_id' in write));
});

test('a verified voice claims through claim_us_call, and paused blocks the claim', async () => {
  const healthy = usAgentConfig('Alejandro', ROUTE);
  healthy.agent_id = 'us_agent';
  const db = fakeDb({ us_dialer_runtime: RUNTIME, us_calls: [] });
  await runUsTick(db, 'key', async () => agentJson(healthy));
  assert.ok(db.rpcs.some((r) => r.name === 'claim_us_call'));
  const pausedDb = fakeDb({ us_dialer_runtime: { ...RUNTIME, paused: true }, us_calls: [] });
  await runUsTick(pausedDb, 'key', async () => agentJson(healthy));
  assert.equal(pausedDb.rpcs.filter((r) => r.name === 'claim_us_call').length, 0);
  assert.equal(isPaused({ paused: true }), true);
  assert.equal(isPaused({ paused: false }), false);
});

// Owner urgent pass 2026-12-03: filling a line is the tick's first job. Sync and reconcile are
// bookkeeping; a reconcile search alone held the tick for minutes while 9 lines sat idle.
test('the tick claims lines before syncing: dispatches are never delayed by the bookkeeping', async () => {
  const healthy = usAgentConfig('Alejandro', ROUTE);
  healthy.agent_id = 'us_agent';
  const db = fakeDb({ us_dialer_runtime: RUNTIME, us_calls: [] });
  await runUsTick(db, 'key', async () => agentJson(healthy));
  const order = db.rpcs.map((r) => r.name);
  const firstClaim = order.indexOf('claim_us_call');
  const firstSync = order.indexOf('record_us_line_result');
  assert.ok(firstClaim >= 0, 'claims happen');
  assert.ok(firstSync < 0 || firstClaim < firstSync, 'the first claim precedes the first sync bookkeeping');
});

test('US phone normalization takes full NANP numbers only', () => {
  assert.equal(normalizeUsPhone('305 555 1234'), '+13055551234');
  assert.equal(normalizeUsPhone('+1 (305) 555-1234'), '+13055551234');
  assert.equal(normalizeUsPhone('1-305-555-1234'), '+13055551234');
  assert.equal(normalizeUsPhone('1305551234'), null, '9 digits is not a US number');
  assert.equal(normalizeUsPhone('0305551234'), null, 'area starting 0 is invalid');
  // 11 digits starting with 1 are read as country code + 10: "13055512340" is then the
  // valid NANP number 305-551-2340, so E.164 stays well-formed either way.
  assert.equal(normalizeUsPhone('13055512340'), '+13055512340');
  assert.equal(looksLikeUsWithCountryCode('1 305 555 1234'), true, 'the country-code form is recognized');
  assert.equal(looksLikeUsWithCountryCode('3055551234'), false);
  assert.equal(normalizeUsPhone('88887777'), null, 'a CR number is not a US number');
  assert.equal(normalizeUsPhone(''), null);
  assert.equal(normalizeUsPhone(null), null);
});

test('speech-to-text gets the business name and bilingual email words, at most 50', () => {
  const keywords = usAsrKeywords('Restaurante La Fiesta');
  for (const word of ['Restaurante La Fiesta', 'Restaurante', 'Fiesta', 'arroba', 'dot com', 'gmail'])
    assert.ok(keywords.includes(word), word);
  assert.ok(!keywords.includes('La'), 'short words add noise');
  assert.ok(usAsrKeywords('x '.repeat(200)).length <= 50);
  const config = usAgentConfig('Alejandro', ROUTE);
  assert.equal(config.platform_settings.overrides.conversation_config_override.asr.keywords, true);
});

// Configurar finds the Telnyx number in ElevenLabs however it was typed at import.
test('the US number is found in the ElevenLabs list in any format', () => {
  const list = [
    { phone_number: '+50640106198', phone_number_id: 'cr_line' },
    { phone_number: '+1 (213) 555-0100', phone_number_id: 'telnyx_line' },
  ];
  assert.equal(findPhoneNumberId(list, '+12135550100'), 'telnyx_line');
  assert.equal(findPhoneNumberId(list, '+13055550100'), null);
  assert.equal(findPhoneNumberId(null, '+12135550100'), null);
});

// Owner 2026-12-04 c6 (points 1 and 10): SCREENED is its own outcome (call screener, no human)
// and a warm client line rescues HUNG_UP / NOT_INTERESTED as INTERESTED_FOLLOW_UP.
test('c6 outcomes: SCREENED exists, maps to voicemail, and warm signals rescue the call', async () => {
  assert.ok(US_OUTCOMES.includes('SCREENED'));
  assert.equal(usEndedReason('SCREENED'), 'voicemail');
  const prompt = usPrompt();
  assert.match(prompt, /hubo filtro y NO habló ninguna persona/);
  assert.match(prompt, /plw_outcome = SCREENED/);

  // Warm signals (client's own words, accents or not) rescue the call.
  const warm = [
    [{ role: 'user', message: 'Está bien, mándeme información' }],
    [{ role: 'user', message: 'Suena bien' }],
    [{ role: 'user', message: 'Me interesa' }],
    [{ role: 'user', message: 'En la tarde mejor' }],
    [{ role: 'user', message: '¿Cuanto cuesta?' }],
    [{ role: 'user', message: '¿Cuánto es el precio?' }],
    [{ role: 'user', message: 'Doscientos dólares… hmm,-claro' }],
  ];
  for (const transcript of warm) {
    assert.equal(usRescuedOutcome('HUNG_UP', transcript), 'INTERESTED_FOLLOW_UP');
    assert.equal(usRescuedOutcome('NOT_INTERESTED', transcript), 'INTERESTED_FOLLOW_UP');
  }
  // Not rescued: cold hangs, other outcomes, or Anna's own words only.
  assert.equal(usRescuedOutcome('HUNG_UP', [{ role: 'user', message: 'No, gracias' }]), 'HUNG_UP');
  assert.equal(usRescuedOutcome('HUNG_UP', [{ role: 'agent', message: 'Está bien' }]), 'HUNG_UP');
  assert.equal(usRescuedOutcome('CALLBACK_REQUESTED', [{ role: 'user', message: 'claro' }]), 'CALLBACK_REQUESTED');
  assert.equal(usRescuedOutcome(null, []), null);
  // c7-fix (Servicio de Fumigacion): a clear decline is never rescued, even with a warm word around.
  assert.equal(usRescuedOutcome('INTERESTED_FOLLOW_UP', [{ role: 'user', message: 'No me interesa' }]), 'INTERESTED_FOLLOW_UP', 'only HUNG_UP/NOT_INTERESTED are re-marked; the AI outcome stands');
  assert.equal(usRescuedOutcome('HUNG_UP', [{ role: 'user', message: 'No me interesa, no me interesa' }]), 'HUNG_UP');
  assert.equal(usRescuedOutcome('NOT_INTERESTED', [{ role: 'user', message: 'No, gracias' }]), 'NOT_INTERESTED');
  assert.equal(usRescuedOutcome('NOT_INTERESTED', [{ role: 'user', message: 'I am not interested' }]), 'NOT_INTERESTED');
  assert.equal(usRescuedOutcome('HUNG_UP', [{ role: 'user', message: 'Suena bien, pero no me interesa' }]), 'HUNG_UP', 'a warm word does not undo a decline');

  // The sync applies the rescue before saving (owner, point 10).
  const run = async (outcome, transcript) => {
    const db = fakeDb({
      us_calls: [{ id: 'call-1', lead_id: 'lead-1', conversation_id: 'conv_1', provider_agent_id: 'us_agent', phone: '+13055551234', is_test: false, error: '', created_at: '2026-11-26T21:00:00Z' }],
      us_dialer_runtime: RUNTIME,
    });
    await syncUsCalls(db, 'key', async () => agentJson({
      agent_id: 'us_agent',
      status: 'done',
      conversation_initiation_client_data: { dynamic_variables: { plw_us_call_id: 'call-1' } },
      transcript,
      analysis: { data_collection_results: { plw_outcome: { value: outcome } } },
    }));
    return db.updates.find((u) => u.table === 'us_calls' && u.values.outcome)?.values.outcome;
  };
  assert.equal(await run('HUNG_UP', [{ role: 'user', message: 'Me interesa, llámeme' }]), 'INTERESTED_FOLLOW_UP');
  assert.equal(await run('HUNG_UP', [{ role: 'user', message: 'no, gracias' }]), 'HUNG_UP');
});

// 2026-12-04: clients who said "no, gracias" were landing in Interesados.
test('a polite no is a no: it is never rescued and it undoes a soft interested', async () => {
  const user = (message) => ({ role: 'user', message });
  // Polite declines, however they are punctuated or accented.
  for (const line of [
    'No, está bien, gracias.',
    'No. Muchas gracias',
    'no estamos interesados',
    'Ahorita no, gracias',
    'No lo necesito',
    'No ocupamos eso',
    'Por el momento no',
    'Quíteme de su lista',
    'No thank you',
  ]) {
    assert.equal(usTurnKind(line), 'decline', line);
    assert.equal(usRescuedOutcome('HUNG_UP', [user('Está bien'), user(line)]), 'HUNG_UP', line);
  }
  assert.equal(usTurnKind('Sí, me interesa'), 'warm');
  assert.equal(usTurnKind('¿Y cuánto cobran?'), 'warm');
  assert.equal(usTurnKind('Está bien'), 'weak');
  // A bare "claro" is how people say "go on": it is no longer a sign of interest.
  assert.equal(usTurnKind('Claro'), null);
  assert.equal(usRescuedOutcome('HUNG_UP', [user('Claro.')]), 'HUNG_UP');

  // A soft interested that ENDS on a no, with nothing agreed, becomes NOT_INTERESTED.
  const endsOnNo = [user('¿Cuánto cuesta?'), user('Ah no, no gracias')];
  assert.equal(usDeclinedOutcome('INTERESTED_FOLLOW_UP', endsOnNo, {}), 'NOT_INTERESTED');
  // A no followed by real interest keeps the interest.
  const warmsUp = [user('No gracias'), user('Bueno, ¿y cuánto cuesta?')];
  assert.equal(usDeclinedOutcome('INTERESTED_FOLLOW_UP', warmsUp, {}), 'INTERESTED_FOLLOW_UP');
  // A "maybe" after the no does not undo it ("está bien, bye").
  assert.equal(
    usDeclinedOutcome('INTERESTED_FOLLOW_UP', [user('No me interesa'), user('Está bien, bye')], {}),
    'NOT_INTERESTED'
  );
  // Anything concrete agreed keeps the lead: email, a day and time, the demo text, email info.
  for (const details of [
    { contact_email: 'dueno@negocio.com' },
    { callback_confirmed: 'true' },
    { text_requested: 'true' },
    { email_requested: 'true' },
  ])
    assert.equal(usDeclinedOutcome('INTERESTED_FOLLOW_UP', endsOnNo, details), 'INTERESTED_FOLLOW_UP');
  // Only the soft outcome is second-guessed.
  assert.equal(usDeclinedOutcome('CALLBACK_REQUESTED', endsOnNo, {}), 'CALLBACK_REQUESTED');
  assert.equal(usDeclinedOutcome(null, endsOnNo, {}), null);

  // The sync saves the corrected outcome, so no prospect is created for it.
  const db = fakeDb({
    us_calls: [{ id: 'call-1', lead_id: 'lead-1', conversation_id: 'conv_1', provider_agent_id: 'us_agent', phone: '+13055551234', is_test: false, error: '', created_at: '2026-11-26T21:00:00Z' }],
    us_dialer_runtime: RUNTIME,
  });
  await syncUsCalls(db, 'key', async () => agentJson({
    agent_id: 'us_agent',
    status: 'done',
    conversation_initiation_client_data: { dynamic_variables: { plw_us_call_id: 'call-1' } },
    transcript: [{ role: 'user', message: 'Suena bien' }, { role: 'user', message: 'No, está bien, gracias' }],
    analysis: { data_collection_results: { plw_outcome: { value: 'INTERESTED_FOLLOW_UP' } } },
  }));
  assert.equal(db.updates.find((u) => u.table === 'us_calls' && u.values.outcome)?.values.outcome, 'NOT_INTERESTED');
});
