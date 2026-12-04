import test from 'node:test';
import assert from 'node:assert/strict';
import {
  prospectTimezone,
  remarkerCallBody,
  remarkerFirstLine,
} from '../../supabase/functions/us-dialer/remarkerRunner.js';
import { usDiagPayload } from '../../supabase/functions/us-dialer/runner.js';
import { US_FIRST_MESSAGE, US_SCRIPT_VERSION, usPrompt } from '../../supabase/functions/us-dialer/usScript.js';

// Every {{variable}} Anna's agent names (prompt + first message). ElevenLabs refuses a call that
// leaves one out ("Missing required dynamic variables"), so both dialers must send all of them.
const required = () => [...new Set([...(usPrompt() + US_FIRST_MESSAGE).matchAll(/\{\{(\w+)\}\}/g)].map((m) => m[1]))];

const PROSPECT = { business_name: 'Lions Construction Services LLC', contact_name: 'Maria Lopez', call_id: 'rc-1' };
// 2026-12-04 15:00 UTC = 9:00 AM in Chicago, 7:00 AM in Los Angeles.
const AT = new Date('2026-12-04T15:00:00Z');

test('the remarker sends every variable Anna’s prompt and first message name (the c9 gap)', () => {
  const vars = remarkerCallBody(PROSPECT, AT).conversation_initiation_client_data.dynamic_variables;
  const missing = required().filter((name) => !(name in vars));
  assert.deepEqual(missing, [], `remarker leaves out ${missing.join(', ')}`);
  for (const name of required()) assert.equal(typeof vars[name], 'string', `${name} is a string`);
  assert.equal(vars.plw_script_version, US_SCRIPT_VERSION, 'tagged with the script Anna really runs');
  assert.equal(vars.plw_remarker_call_id, 'rc-1');
});

test('the main dialer sends every variable Anna’s prompt and first message name', () => {
  const diag = usDiagPayload({ business_name: 'Lions Construction Services LLC', contact_name: '', timezone: 'America/Chicago' }, { provider_agent_id: 'a', phone_number_id: 'b' });
  const missing = required().filter((name) => !diag.dynamic_variable_keys.includes(name));
  assert.deepEqual(missing, [], `main dialer leaves out ${missing.join(', ')}`);
});

test('the remarker opens with the owner’s follow-up line, the lead’s local greeting and one question', () => {
  const chicago = remarkerCallBody({ ...PROSPECT, timezone: 'America/Chicago' }, AT).conversation_initiation_client_data.dynamic_variables;
  assert.equal(
    chicago.first_line,
    '¡Hola, Buenos días! Le habla Anna, de Professional Latino Workers; hablamos hace poco sobre contestar las llamadas de su negocio. ¿Hablo con Maria?'
  );
  assert.equal(chicago.negocio_corto, 'Lions Construction');
  assert.match(chicago.business_now, /9:00 a. ?m..*central/i, 'the business clock is the lead’s own zone');
  // No usable person name: ask for the business by its short name, never read "Owner" aloud.
  assert.equal(
    remarkerFirstLine('Buenas tardes', 'Lions Construction', ''),
    '¡Hola, Buenas tardes! Le habla Anna, de Professional Latino Workers; hablamos hace poco sobre contestar las llamadas de su negocio. ¿Es Lions Construction?'
  );
  const owner = remarkerCallBody({ ...PROSPECT, contact_name: 'Owner' }, AT).conversation_initiation_client_data.dynamic_variables;
  assert.match(owner.first_line, /¿Es Lions Construction\?$/);
  // No zone known: Pacific, like the main dialer's default.
  const pacific = remarkerCallBody(PROSPECT, AT).conversation_initiation_client_data.dynamic_variables;
  assert.match(pacific.business_now, /7:00 a. ?m..*Pacífico/i);
});

const fakeDb = (rows, { fail = false } = {}) => ({
  from: (table) => {
    const filters = {};
    const chain = {
      select: () => chain,
      eq: (column, value) => ((filters[column] = value), chain),
      maybeSingle: async () => {
        if (fail) throw new Error('network');
        const row = (rows[table] ?? []).find((r) => Object.entries(filters).every(([k, v]) => r[k] === v));
        return { data: row ?? null, error: null };
      },
    };
    return chain;
  },
});

test('the remarker reads the prospect’s zone from its US lead and falls back to Pacific', async () => {
  const db = fakeDb({
    prospects: [
      { id: 'p-us', idempotency_key: 'us:lead-1' },
      { id: 'p-wa', idempotency_key: 'whatsapp:123' },
      { id: 'p-nozone', idempotency_key: 'us:lead-2' },
    ],
    us_leads: [{ id: 'lead-1', timezone: 'America/New_York' }, { id: 'lead-2', timezone: '' }],
  });
  assert.equal(await prospectTimezone(db, 'p-us'), 'America/New_York');
  assert.equal(await prospectTimezone(db, 'p-wa'), 'America/Los_Angeles');
  assert.equal(await prospectTimezone(db, 'p-nozone'), 'America/Los_Angeles');
  assert.equal(await prospectTimezone(db, 'missing'), 'America/Los_Angeles');
  assert.equal(await prospectTimezone(fakeDb({}, { fail: true }), 'p-us'), 'America/Los_Angeles', 'a read error never stops the call');
});
