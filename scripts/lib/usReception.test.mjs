import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  CR_RECEPTION_AGENT_ID,
  RECEPTION_FIELDS,
  ensureUsReception,
  receptionPrompt,
  usReceptionConfig,
} from '../../supabase/functions/us-dialer/reception.js';
import { FIELD_IDS, PLW_AGENT_ID } from '../../supabase/functions/elevenlabs-webhook/rules.js';

const CR_AGENT = {
  agent_id: CR_RECEPTION_AGENT_ID,
  conversation_config: {
    tts: { voice_id: 'cr_voice', model_id: 'eleven_v3_conversational' },
    asr: { quality: 'high' },
    turn: { turn_timeout: 7 },
    agent: {
      language: 'es',
      first_message: 'Hola, PLW Costa Rica',
      prompt: { prompt: 'Costa Rica', llm: 'gemini-2.0-flash', temperature: 0.3, built_in_tools: { transfer_to_number: {} } },
    },
  },
  platform_settings: { workspace_overrides: { webhooks: { post_call_webhook_id: 'wh_plw', events: ['transcript'] } } },
};

test('the US receptionist collects exactly what PLW reads, with Anna\'s US voices and the US account\'s own webhook', () => {
  assert.equal(CR_RECEPTION_AGENT_ID, PLW_AGENT_ID, 'copies the receptionist the webhook already trusts');
  assert.deepEqual(Object.keys(RECEPTION_FIELDS).sort(), [...FIELD_IDS].sort());
  assert.equal(RECEPTION_FIELDS.callback_consent.type, 'boolean');

  const config = usReceptionConfig(CR_AGENT);
  const agent = config.conversation_config.agent;
  // Same as Anna: Spanish by default with Melissa, English with Siren, GPT-6 Luna, Eleven v4 Turbo.
  assert.deepEqual(config.conversation_config.tts, { voice_id: 'kjHz50TasdqbpbfK4uaN', model_id: 'eleven_v4_turbo' });
  assert.equal(agent.language, 'es');
  assert.deepEqual(config.conversation_config.language_presets, {
    en: { overrides: { agent: {}, tts: { voice_id: 'eXpIbVcVbLo8ZJQDlDnl' } } },
  });
  assert.equal(agent.prompt.llm, 'gemini-3.5-flash', 'same fast model as Anna (2026-11-30)');
  assert.equal(agent.prompt.reasoning_effort, 'minimal');
  assert.equal(agent.prompt.temperature, 0.3, 'speech tuning still comes from Costa Rica');
  assert.deepEqual(config.conversation_config.turn, { turn_timeout: 7, transcribe_on_disabled_interruptions: true });
  // c7-fix: interruptions disabled under conversation.client_events, same as Anna.
  assert.ok(!config.conversation_config.conversation.client_events.includes('interruption'));
  // The Costa Rica webhook id lives on the old account; the US account uses its default webhook.
  assert.equal(config.platform_settings.workspace_overrides, undefined);
  assert.equal(agent.prompt.timezone, 'America/Los_Angeles');
  // Owner's callback line (2026-12-04 c8): she opens as if returning their call, hour-neutral
  // (inbound calls carry no runtime variables; the hour greeting is a prompt rule).
  assert.equal(agent.first_message, '¡Hola! ¿Cómo está? Le habla Anna de Professional Latino Workers. Le llamábamos por las llamadas de su negocio. ¿Tiene un minuto?');
  // Owner rules 2026-12-04: callback AND sales, c8 short reason, message for clients/job seekers.
  const rp = receptionPrompt();
  assert.match(rp, /Sé que está ocupado, así que seré breve: le llamamos porque le queremos regalar una página web a su negocio/, 'the owner’s c8 reason');
  assert.match(rp, /yo se las contesto las 24 horas, los 7 días, en cualquier idioma/);
  assert.doesNotMatch(rp, /notamos que su negocio no tiene uno de estos servicios/);
  assert.match(rp, /NO REINICIAR EL SALUDO/);
  assert.match(rp, /Le decía: /);
  assert.match(rp, /Son doscientos dólares al mes, precio fijo/);
  assert.match(rp, /menos de siete dólares al día/);
  assert.match(agent.prompt.prompt, /ANTES de las 12:00 diga "Buenos días"/);
  assert.match(agent.prompt.prompt, /Termine la frase que estabas diciendo y LUEGO responda a lo que dijeron/);
  assert.match(agent.prompt.prompt, /DOS comerciales semanales/);
  assert.match(agent.prompt.prompt, /completamente gratis, trabaje con nosotros o no/);
  assert.match(agent.prompt.prompt, /SI ES CLIENTE ACTUAL de PLW, busca empleo/);
  assert.match(agent.prompt.prompt, /Nunca transfieras la llamada/);
  assert.doesNotMatch(agent.prompt.prompt, /Costa Rica/);
  assert.doesNotMatch(agent.prompt.prompt, /ningún agente pudo atender/);
  assert.deepEqual(Object.keys(agent.prompt.built_in_tools).sort(), ['end_call', 'language_detection']);
  assert.match(rp, /¿qué le pareció cómo hablo\? ¿Le sueno bien\?/);
  assert.match(rp, /¿Sabía que soy una inteligencia artificial\?/);
  assert.match(rp, /hasta 45 días/);
  assert.match(rp, /NUNCA invente otro precio/);
  assert.match(RECEPTION_FIELDS.call_outcome.description, /NOT_INTERESTED, never INTERESTED_FOLLOW_UP/, 'a clear decline is never interested (c7-fix)');
  assert.match(rp, /Le decía: /);
  assert.match(rp, /Do you speak Spanish\?/);
  assert.equal(RECEPTION_FIELDS.preferred_contact.description.includes('whatsapp'), false);
});

test('the receptionist is created once and updated in place after that', async () => {
  const sent = [];
  let saved = null;
  const db = {
    from: () => ({
      select: () => ({ eq: () => ({ maybeSingle: async () => ({ data: saved }) }) }),
      upsert: async (row) => ((saved = { value: row.value }), { error: null }),
    }),
  };
  const fetchImpl = async (url, init) => {
    sent.push(`${init.method} ${url.replace('https://api.elevenlabs.io/v1/convai', '')} ${init.headers['xi-api-key']}`);
    const body = url.endsWith(CR_RECEPTION_AGENT_ID) ? CR_AGENT : { agent_id: 'agent_us_reception' };
    return { ok: true, status: 200, json: async () => body };
  };
  // The Costa Rica receptionist is read on the old account; the US one lives on the US account.
  const first = await ensureUsReception(db, 'us-key', fetchImpl, 'cr-key');
  assert.equal(first.agent_id, 'agent_us_reception');
  assert.equal(saved.value.agent_id, 'agent_us_reception');
  await ensureUsReception(db, 'us-key', fetchImpl, 'cr-key');
  assert.deepEqual(sent, [
    `GET /agents/${CR_RECEPTION_AGENT_ID} cr-key`,
    'POST /agents/create us-key',
    `GET /agents/${CR_RECEPTION_AGENT_ID} cr-key`,
    'PATCH /agents/agent_us_reception us-key',
  ]);
});

test('the US number gets PLW USA — Recepción: only the agent changes, and it is read back', async () => {
  const { assignUsReception } = await import('../../supabase/functions/us-dialer/reception.js');
  let assigned = { agent_id: 'agent_demo', agent_name: 'PLW USA — Demo' };
  const patches = [];
  const db = {
    from: (table) => ({
      select: () => ({
        eq: () => ({
          maybeSingle: async () =>
            table === 'settings'
              ? { data: { value: { agent_id: 'agent_reception' } } }
              : { data: { phone_number_id: 'phnum_us' } },
        }),
      }),
    }),
  };
  const fetchImpl = async (url, init) => {
    if (init.method === 'PATCH') {
      patches.push(JSON.parse(init.body));
      assigned = { agent_id: 'agent_reception', agent_name: 'PLW USA — Recepción' };
    }
    return { ok: true, status: 200, json: async () => ({ phone_number: '+17867330959', assigned_agent: assigned }) };
  };
  const result = await assignUsReception(db, 'key', fetchImpl);
  assert.deepEqual(patches, [{ agent_id: 'agent_reception' }], 'nothing but the agent is sent');
  assert.equal(result.changed, true);
  assert.equal(result.is_reception, true);
  assert.deepEqual(result.previous, { agent_id: 'agent_demo', agent_name: 'PLW USA — Demo' });
  assert.equal((await assignUsReception(db, 'key', fetchImpl)).changed, false, 'already set: no second change');
  assert.equal(patches.length, 1);
});
