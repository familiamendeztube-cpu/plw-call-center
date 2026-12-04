import { test } from 'node:test';
import assert from 'node:assert/strict';
import { dispatchUsCall, syncUsCalls, usDispatchBody } from '../../supabase/functions/us-dialer/runner.js';
import { usEndDetails } from '../../supabase/functions/us-dialer/provider.js';
import { usPrompt, US_FIRST_MESSAGE } from '../../supabase/functions/us-dialer/usScript.js';
import { usLeanPrompt, usOpeningPrompt, usSalesPrompt } from '../../supabase/functions/us-dialer/usScriptLean.js';
import {
  checkUsTrialHealth,
  ensureUsTrialAgents,
  TRIAL_SETTINGS_KEY,
  US_TRIAL_VERSION,
  usTrialAgentConfig,
  usTrialAgentFailures,
  usTrialArm,
} from '../../supabase/functions/us-dialer/usTrial.js';

// Quoted text of the live c10 prompt that the lean prompts may drop: trigger examples, the
// NOMBRE VÁLIDO word list (usPersonName() does that test now), and `{nombre}`, renamed
// `{primer nombre}` because the code sends the first name ready-made.
const DROPPED = new Set([
  '¿es usted una persona o una IA?', 'el 70 % de las llamadas…', '¿Habla español?', 'Services', 'servicios',
  'llantas', 'roofing', 'painting', 'construcción', 'grupo', 'company', 'llc', 'clinic', 'taller', 'shop',
  'store', 'owner', 'info', 'sales', 'office', '24 horas, lluvia, calendario, texto, idiomas, web y comerciales',
  'Gracias por su tiempo, {nombre}. Que le vaya muy bien en el trabajo.', 'mi abuelita', 'Yo mismo contesto el teléfono',
  'quiero clientes reales', 'Do you have a minute?', 'no tengo trabajo ahorita', 'estoy enfermo', 'estoy en el hospital',
]);

test('the lean script keeps every line the owner dictated and is ~30% shorter', () => {
  const lean = usLeanPrompt();
  const quoted = [...new Set([...usPrompt().matchAll(/"([^"]{3,})"/g)].map((m) => m[1]))];
  const missing = quoted.filter((line) => !lean.includes(line) && !DROPPED.has(line));
  assert.deepEqual(missing, [], 'owner lines missing from the lean prompt');
  assert.ok(lean.includes('"Gracias por su tiempo, {primer nombre}. Que le vaya muy bien en el trabajo."'));
  assert.ok(lean.length < usPrompt().length * 0.75, `lean is ${lean.length} chars`);
  // The two-step base agent reads only the opening: about a quarter of the live prompt.
  assert.ok(usOpeningPrompt().length < usPrompt().length * 0.3, `opening is ${usOpeningPrompt().length} chars`);
  // The split loses nothing: opening + sales is the lean script.
  assert.equal(usLeanPrompt(), usOpeningPrompt().replace(/\n\nDATOS DE ESTA LLAMADA/, `\n\n${usSalesPrompt()}\n\nDATOS DE ESTA LLAMADA`));
});

test('per-call values stay in the last block, and every one of them is sent at dispatch', () => {
  for (const prompt of [usLeanPrompt(), usOpeningPrompt()]) {
    const data = prompt.indexOf('DATOS DE ESTA LLAMADA (');
    assert.ok(data > 0);
    assert.doesNotMatch(prompt.slice(0, data), /\{\{/, 'no {{variable}} before the per-call block (cacheable prefix)');
    const sent = usDispatchBody(
      { id: 'c', phone: '+13055551234', provider_agent_id: 'a' },
      { business_name: 'Lions Construction Services LLC', contact_name: 'Owner' },
      { phone_number_id: 'line' }
    ).conversation_initiation_client_data.dynamic_variables;
    for (const [, name] of prompt.matchAll(/\{\{(\w+)\}\}/g)) assert.ok(name in sent, `${name} is sent`);
    assert.equal(sent.primer_nombre, '', '"Owner" is not a person: no first name');
    assert.equal(sent.plw_trial_arm, 'control');
  }
  assert.doesNotMatch(usSalesPrompt(), /\{\{/, 'the workflow node text has no variables of its own');
});

test('trial agents copy the live Anna and differ only in the prompt (and the workflow)', () => {
  const lean = usTrialAgentConfig('lean');
  const twostep = usTrialAgentConfig('twostep');
  for (const config of [lean, twostep]) {
    assert.equal(config.conversation_config.agent.first_message, US_FIRST_MESSAGE);
    assert.ok(config.conversation_config.agent.prompt.built_in_tools.voicemail_detection);
    assert.ok(config.platform_settings.data_collection.plw_outcome);
    assert.ok(config.tags.includes('plw-us-trial'));
  }
  assert.ok(lean.conversation_config.agent.prompt.prompt.startsWith(usLeanPrompt()));
  assert.equal(lean.workflow, undefined);
  assert.ok(twostep.conversation_config.agent.prompt.prompt.startsWith(usOpeningPrompt()));
  assert.doesNotMatch(twostep.conversation_config.agent.prompt.prompt, /QUÉ OFRECE PLW/, 'no sales part in the base prompt');
  const { nodes, edges } = twostep.workflow;
  assert.equal(nodes.venta.additional_prompt, usSalesPrompt(), 'the sales part is appended, never replacing the opening');
  assert.equal(edges.to_venta.forward_condition.type, 'llm');
  assert.equal(edges.to_apertura.forward_condition.type, 'unconditional');
  // The read-back check passes on what was sent and catches a dropped workflow.
  const echo = (config, id) => ({ agent_id: id, ...structuredClone(config) });
  assert.deepEqual(usTrialAgentFailures(echo(lean, 'L'), 'lean', 'L'), []);
  assert.deepEqual(usTrialAgentFailures(echo(twostep, 'T'), 'twostep', 'T'), []);
  const noWorkflow = echo(twostep, 'T');
  delete noWorkflow.workflow;
  assert.deepEqual(usTrialAgentFailures(noWorkflow, 'twostep', 'T'), ['workflow_sales_node', 'workflow_edge']);
});

const LIVE = (overrides = {}) => ({
  version: US_TRIAL_VERSION,
  off: false,
  arms: { lean: { agent_id: 'agent_lean', ok: true }, twostep: { agent_id: 'agent_two', ok: true } },
  ...overrides,
});

test('calls split about a third each, the same call always lands on the same version', () => {
  const counts = { control: 0, lean: 0, twostep: 0 };
  for (let i = 0; i < 3000; i++) counts[usTrialArm(`00000000-0000-4000-8000-${String(i).padStart(12, '0')}`, LIVE())?.arm ?? 'control']++;
  for (const n of Object.values(counts)) assert.ok(n > 850 && n < 1150, JSON.stringify(counts));
  const id = '5b0c3f0e-1d7e-4a51-9b44-1f0ad2c2b7a1';
  assert.deepEqual(usTrialArm(id, LIVE()), usTrialArm(id, LIVE()));
  // Off, stale or an arm that is down: the live Anna.
  const ids = Array.from({ length: 200 }, (_, i) => `id-${i}`);
  assert.ok(ids.every((x) => usTrialArm(x, LIVE({ off: true })) === null));
  assert.ok(ids.every((x) => usTrialArm(x, LIVE({ version: 'old' })) === null));
  assert.ok(ids.every((x) => usTrialArm(x, null) === null));
  const leanDown = LIVE({ arms: { lean: { agent_id: 'agent_lean', ok: false }, twostep: { agent_id: 'agent_two', ok: true } } });
  assert.ok(ids.every((x) => usTrialArm(x, leanDown)?.arm !== 'lean'));
});

// A small settings/us_calls/alerts store with the supabase-js calls this code makes.
function trialDb({ trial = null, calls = [] } = {}) {
  const settings = new Map(trial ? [[TRIAL_SETTINGS_KEY, trial]] : []);
  const updates = [];
  const alerts = [];
  const rpcs = [];
  const from = (table) => {
    const q = { table, filters: {}, values: null };
    const chain = {
      select: () => chain,
      eq: (col, val) => ((q.filters[col] = val), chain),
      not: () => chain,
      gte: () => chain,
      or: () => chain,
      order: () => chain,
      limit: () => chain,
      update: (values) => ((q.values = values), chain),
      insert: async (row) => (alerts.push(row), { error: null }),
      upsert: async (row) => (settings.set(row.key, row.value), { error: null }),
      maybeSingle: async () => {
        if (table === 'settings') return { data: settings.has(q.filters.key) ? { value: settings.get(q.filters.key) } : null, error: null };
        if (table === 'us_dialer_runtime') return { data: { phone_number_id: 'line', scheduler_ready: true, paused: false }, error: null };
        return { data: null, error: null };
      },
      then: (resolve, reject) => {
        if (q.values) updates.push({ table, values: q.values, filters: q.filters });
        const data = q.values ? null : table === 'us_calls' ? calls.filter((c) => c.details?.trial_arm === q.filters['details->>trial_arm']) : [];
        return Promise.resolve({ data, error: null }).then(resolve, reject);
      },
    };
    return chain;
  };
  return { from, rpc: async (name, args) => (rpcs.push({ name, args }), { data: null, error: null }), settings, updates, alerts, rpcs };
}

const reply = (status, data) => ({ ok: status < 300, status, json: async () => data });

test('the trial agents are created once per version, checked, and an outage is retried', async () => {
  const db = trialDb();
  const made = {};
  const fetchImpl = async (url, init = {}) => {
    const body = init.body ? JSON.parse(init.body) : null;
    if (url.endsWith('/agents/create')) {
      const id = body.workflow ? 'agent_two' : 'agent_lean';
      made[id] = body;
      return reply(200, { agent_id: id });
    }
    const id = url.split('/agents/')[1];
    return reply(200, { agent_id: id, ...made[id] });
  };
  const value = await ensureUsTrialAgents(db, 'key', fetchImpl);
  assert.equal(value.version, US_TRIAL_VERSION);
  assert.deepEqual(value.arms, { lean: { agent_id: 'agent_lean', ok: true }, twostep: { agent_id: 'agent_two', ok: true } });
  // Same version: nothing is sent again.
  assert.equal((await ensureUsTrialAgents(db, 'key', () => assert.fail('no call'))).version, US_TRIAL_VERSION);

  // ElevenLabs refuses the workflow (4xx): that arm is off for this version, the other runs.
  const refused = trialDb();
  const value2 = await ensureUsTrialAgents(refused, 'key', async (url, init = {}) => {
    const body = init.body ? JSON.parse(init.body) : null;
    if (url.endsWith('/agents/create'))
      return body.workflow ? reply(422, { detail: [{ loc: ['body', 'workflow'], msg: 'bad node', type: 'value_error' }] }) : reply(200, { agent_id: 'agent_lean' });
    return reply(200, { agent_id: 'agent_lean', ...usTrialAgentConfig('lean') });
  });
  assert.equal(value2.version, US_TRIAL_VERSION);
  assert.equal(value2.arms.lean.ok, true);
  assert.equal(value2.arms.twostep.ok, false);
  assert.match(value2.arms.twostep.error, /HTTP 422.*bad node/);

  // An outage saves no version (next tick tries again) but keeps the agent it already made.
  const down = trialDb();
  const value3 = await ensureUsTrialAgents(down, 'key', async (url, init = {}) => {
    if (url.endsWith('/agents/create') && !JSON.parse(init.body).workflow) return reply(200, { agent_id: 'agent_lean' });
    if (url.endsWith('/agents/create')) return reply(503, null);
    return reply(200, { agent_id: 'agent_lean', ...usTrialAgentConfig('lean') });
  });
  assert.equal(value3.version, null);
  assert.equal(value3.arms.lean.agent_id, 'agent_lean');
  // The retry PATCHes the agent it has instead of creating a second one.
  const methods = [];
  await ensureUsTrialAgents(down, 'key', async (url, init = {}) => {
    methods.push(`${init.method ?? 'GET'} ${url.split('/convai')[1]}`);
    const body = init.body ? JSON.parse(init.body) : null;
    if (url.endsWith('/agents/create')) return reply(200, { agent_id: 'agent_two' });
    const id = url.split('/agents/')[1];
    return reply(200, { agent_id: id, ...(body ?? usTrialAgentConfig(id === 'agent_two' ? 'twostep' : 'lean')) });
  });
  assert.ok(methods.includes('PATCH /agents/agent_lean'));
  assert.equal(methods.filter((m) => m === 'POST /agents/create').length, 1);
});

test('a trial call dials the trial agent, saves it on the row first, and says which version it is', async () => {
  const id = Array.from({ length: 500 }, (_, i) => `call-${i}`).find((x) => usTrialArm(x, LIVE())?.arm === 'twostep');
  const db = trialDb({ trial: LIVE() });
  const sent = [];
  await dispatchUsCall(db, 'key', { call: { id, is_test: false, phone: '+13055551234', provider_agent_id: 'live' }, lead: {} }, async (_url, init) => {
    sent.push(JSON.parse(init.body));
    return reply(200, { success: true, conversation_id: 'conv_1' });
  });
  assert.equal(sent[0].agent_id, 'agent_two');
  assert.equal(sent[0].conversation_initiation_client_data.dynamic_variables.plw_trial_arm, 'twostep');
  const [first] = db.updates.filter((u) => u.table === 'us_calls');
  assert.deepEqual(first.values, { provider_agent_id: 'agent_two' }, 'the row knows the trial agent before the dial');

  // ElevenLabs refuses the trial agent itself (HTTP 422): the arm switches off, the lead keeps its attempt.
  const refusedDb = trialDb({ trial: LIVE() });
  await dispatchUsCall(refusedDb, 'key', { call: { id, is_test: false, phone: '+13055551234', provider_agent_id: 'live' }, lead: {} }, async () =>
    reply(422, { detail: 'Override for field not allowed' })
  );
  assert.equal(refusedDb.settings.get(TRIAL_SETTINGS_KEY).arms.twostep.ok, false);
  assert.equal(refusedDb.settings.get(TRIAL_SETTINGS_KEY).arms.lean.ok, true);
  assert.match(refusedDb.alerts[0].reason, /"twostep" se apagó sola/);
  assert.ok(refusedDb.rpcs.some((r) => r.name === 'us_give_back_refused_call'));
  // A busy line is the lead's own result: the arm stays on.
  const busyDb = trialDb({ trial: LIVE() });
  await dispatchUsCall(busyDb, 'key', { call: { id, is_test: false, phone: '+13055551234', provider_agent_id: 'live' }, lead: {} }, async () =>
    reply(200, { success: false, message: 'dial failed with 486 Busy Here (SIP 486)' })
  );
  assert.equal(busyDb.settings.get(TRIAL_SETTINGS_KEY).arms.twostep.ok, true);
});

test('the call keeps ElevenLabs’ token counts and its trial version', () => {
  const details = usEndDetails({
    cost: 210,
    charging: {
      call_charge: 160,
      llm_charge: 50,
      llm_price: 0.0123,
      llm_usage: {
        initiated_generation: {
          model_usage: {
            'gemini-3.5-flash': {
              input: { tokens: 1200, price: 0.001 },
              input_cache_read: { tokens: 30000, price: 0.002 },
              input_cache_write: { tokens: 6000, price: 0.001 },
              output_total: { tokens: 300, price: 0.001 },
            },
            'gemini-3.5-flash-lite': { input: { tokens: 800 }, output_total: { tokens: 20 } },
          },
        },
      },
    },
  });
  assert.deepEqual(details.llm_tokens, { input: 2000, cached: 30000, cache_write: 6000, output: 320 });
  assert.deepEqual(details.llm_models, ['gemini-3.5-flash', 'gemini-3.5-flash-lite']);
  assert.equal(details.llm_usd, 0.0123);
  assert.equal(details.llm_charge, 50);
  assert.equal(usEndDetails({ charging: {} }).llm_tokens, undefined, 'no usage: nothing invented');
});

test('sync saves the trial version of the call from its dynamic variables', async () => {
  const updates = [];
  const db = {
    from: (table) => {
      let values = null;
      const chain = new Proxy({}, {
        get(_, prop) {
          if (prop === 'then') {
            if (values) updates.push({ table, values });
            const data = values ? null : table === 'us_calls'
              ? [{ id: 'call-9', provider_agent_id: 'agent_lean', conversation_id: 'conv_9', created_at: new Date().toISOString(), finished_at: null, is_test: false }]
              : null;
            return (resolve, reject) => Promise.resolve({ data, error: null }).then(resolve, reject);
          }
          if (prop === 'update') return (v) => ((values = v), chain);
          return () => chain;
        },
      });
      return chain;
    },
    rpc: async () => ({ data: null, error: null }),
  };
  await syncUsCalls(db, 'key', async () => reply(200, {
    agent_id: 'agent_lean',
    status: 'done',
    transcript: [{ role: 'agent', message: 'Hola', time_in_call_secs: 0 }],
    conversation_initiation_client_data: { dynamic_variables: { plw_us_call_id: 'call-9', plw_trial_arm: 'lean' } },
    analysis: {},
    metadata: { charging: { llm_charge: 12 } },
  }));
  const saved = updates.find((u) => u.table === 'us_calls' && u.values.details);
  assert.equal(saved.values.details.trial_arm, 'lean');
  assert.equal(saved.values.details.llm_charge, 12);
});

test('three dead calls in a row switch that version off; the others keep running', async () => {
  const dead = (arm) => ({ state: 'failed', transcript: [], details: { trial_arm: arm } });
  const alive = (arm) => ({ state: 'completed', transcript: [{ role: 'agent', message: 'Hola' }], details: { trial_arm: arm } });
  const db = trialDb({
    trial: LIVE(),
    calls: [dead('twostep'), dead('twostep'), dead('twostep'), alive('lean'), dead('lean'), dead('lean')],
  });
  await checkUsTrialHealth(db);
  const trial = db.settings.get(TRIAL_SETTINGS_KEY);
  assert.equal(trial.arms.twostep.ok, false);
  assert.match(trial.arms.twostep.error, /3 llamadas seguidas sin conversación/);
  assert.equal(trial.arms.lean.ok, true);
  assert.equal(db.alerts.length, 1);
});
