import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
import { applyMigrationsFrom, createTestDatabase } from './testDatabase.mjs';
import { usTurnKind } from '../../supabase/functions/us-dialer/provider.js';

// 2026-12-04: the "Interesado" stage can be chosen in the app, the agent sees what happened on
// Anna's call (prospect_call_briefs), and the clients who said "no, gracias" leave Interesados.
const id = (n) => `00000000-0000-0000-0000-${String(n).padStart(12, '0')}`;
const SAID_NO_FIX = '20261204150200_us_said_no_not_interested.sql';
let db;
before(async () => {
  db = await createTestDatabase();
});
after(async () => {
  await db?.close();
});

async function as(tx, staffIndex) {
  await tx.exec('RESET ROLE');
  await tx.query("SELECT set_config('request.jwt.claims',$1,true)", [
    JSON.stringify({ sub: id(100 + staffIndex), session_id: id(200 + staffIndex) }),
  ]);
  await tx.exec('SET LOCAL ROLE authenticated');
}

// A refused call aborts the transaction; the savepoint lets the test go on.
async function rejectsInside(tx, run, pattern) {
  await tx.exec('SAVEPOINT refused');
  await assert.rejects(run(), pattern);
  await tx.exec('ROLLBACK TO SAVEPOINT refused');
}

const ADMIN = 0;
const OWNER = 1;
const OTHER_AGENT = 2;

async function fixture(work) {
  await db.transaction(async (tx) => {
    for (const [i, staff] of ['admin-1', 'agent-1', 'agent-2'].entries()) {
      await tx.query('INSERT INTO auth.users(id) VALUES($1)', [id(100 + i)]);
      await tx.query('INSERT INTO auth.sessions(id,user_id) VALUES($1,$2)', [id(200 + i), id(100 + i)]);
      await tx.query('UPDATE staff_profiles SET auth_user_id=$1,is_enabled=true WHERE id=$2', [
        id(100 + i),
        staff,
      ]);
    }
    await work(tx);
    await tx.rollback();
  });
}

async function seedLead(tx, lead, phone, business) {
  await tx.query(
    `INSERT INTO us_campaigns(id,name) VALUES($1,'Campaña de prueba') ON CONFLICT (id) DO NOTHING`,
    [id(900)]
  );
  await tx.query(
    `INSERT INTO us_leads(id,campaign_id,raw_phone,phone_e164,dest,business_name,business_type,timezone)
     VALUES($1,$2,$3,$3,'us',$4,'Handyman','America/New_York')`,
    [id(lead), id(900), phone, business]
  );
}

async function seedProspect(tx, prospect, lead, phone, business, { owner = 'agent-1', stage = 'interested' } = {}) {
  await tx.query(
    `INSERT INTO prospects(id,business_name,phone,owner_id,source,idempotency_key,stage)
     VALUES($1,$2,$3,$4,'ai_call_us','us:' || $5::text,$6)`,
    [id(prospect), business, phone, owner, id(lead), stage]
  );
}

async function seedCall(tx, call, lead, phone, { outcome, transcript = [], details = {}, at, conversation, ended = 'human' }) {
  await tx.query(
    `INSERT INTO us_calls(id,lead_id,campaign_id,phone,provider_agent_id,state,conversation_id,transcript,
                          summary,outcome,details,ended_reason,created_at,finished_at)
     VALUES($1,$2,$3,$4,'us_agent','completed',$5,$6::jsonb,'Resumen de Anna',$7,$8::jsonb,$9,$10,$10)`,
    [id(call), id(lead), id(900), phone, conversation, JSON.stringify(transcript), outcome,
     JSON.stringify(details), ended, at]
  );
}

test('the owner can move a prospect to Interesado and back out of it', async () =>
  fixture(async (tx) => {
    await tx.query(
      `INSERT INTO prospects(id,business_name,phone,owner_id,source) VALUES($1,'Negocio','+13055550101','agent-1','manual')`,
      [id(910)]
    );
    await as(tx, OWNER);
    await tx.query('SELECT public.set_prospect_stage($1,$2)', [id(910), 'interested']);
    let stage = (await tx.query('SELECT stage FROM prospects WHERE id=$1', [id(910)])).rows[0].stage;
    assert.equal(stage, 'interested');
    await tx.query('SELECT public.set_prospect_stage($1,$2)', [id(910), 'lost']);
    stage = (await tx.query('SELECT stage FROM prospects WHERE id=$1', [id(910)])).rows[0].stage;
    assert.equal(stage, 'lost');
    await rejectsInside(tx, () => tx.query('SELECT public.set_prospect_stage($1,$2)', [id(910), 'bogus']), /Etapa no válida/);
    await as(tx, OTHER_AGENT);
    await rejectsInside(tx, () => tx.query('SELECT public.set_prospect_stage($1,$2)', [id(910), 'interested']), /No autorizado/);
  }));

test('the brief is the call with interest, for the owner only, with what Anna collected', async () =>
  fixture(async (tx) => {
    await seedLead(tx, 901, '+13055550101', 'Handyman José');
    await seedProspect(tx, 910, 901, '+13055550101', 'Handyman José');
    await seedCall(tx, 920, 901, '+13055550101', {
      outcome: 'INTERESTED_FOLLOW_UP',
      details: { interest: 'Que le contesten las llamadas', text_requested: 'true', contact_name: 'José' },
      at: '2026-12-03T15:00:00Z',
      conversation: 'conv_warm',
    });
    // A later call without interest, and a voicemail: the brief keeps the interested call.
    await seedCall(tx, 921, 901, '+13055550101', { outcome: 'NOT_INTERESTED', at: '2026-12-04T15:00:00Z', conversation: 'conv_cold' });
    await seedCall(tx, 922, 901, '+13055550101', { outcome: 'SCREENED', ended: 'voicemail', at: '2026-12-04T16:00:00Z', conversation: 'conv_vm' });
    // Someone else's lead.
    await seedLead(tx, 902, '+13055550102', 'Jardinería Ana');
    await seedProspect(tx, 911, 902, '+13055550102', 'Jardinería Ana', { owner: 'agent-2' });
    await seedCall(tx, 923, 902, '+13055550102', { outcome: 'INTERESTED_FOLLOW_UP', at: '2026-12-03T15:00:00Z', conversation: 'conv_other' });

    await as(tx, OWNER);
    const mine = (await tx.query('SELECT * FROM public.prospect_call_briefs()')).rows;
    assert.deepEqual(mine.map((row) => [row.prospect_id, row.call_id]), [[id(910), id(920)]]);
    assert.equal(mine[0].details.interest, 'Que le contesten las llamadas');
    assert.equal(mine[0].details.text_requested, 'true');
    assert.equal(mine[0].timezone, 'America/New_York');
    await rejectsInside(tx, () => tx.query('SELECT * FROM public.prospect_call_briefs($1)', [id(911)]), /No autorizado/);

    await as(tx, ADMIN);
    const one = (await tx.query('SELECT * FROM public.prospect_call_briefs($1)', [id(911)])).rows;
    assert.deepEqual(one.map((row) => row.call_id), [id(923)]);
  }));

test("Anna's call is listed once on the file, not again as an inbound call", async () =>
  fixture(async (tx) => {
    await seedLead(tx, 901, '+13055550101', 'Handyman José');
    await seedProspect(tx, 910, 901, '+13055550101', 'Handyman José');
    await seedCall(tx, 920, 901, '+13055550101', { outcome: 'INTERESTED_FOLLOW_UP', at: '2026-12-03T15:00:00Z', conversation: 'conv_warm' });
    // us_call_to_customer saves the same conversation as a request.
    await tx.query(
      `INSERT INTO ai_call_requests(id,conversation_id,prospect_id,caller_phone,call_started_at,summary)
       VALUES($1,'conv_warm',$2,'+13055550101','2026-12-03T15:00:00Z','Resumen de Anna')`,
      [id(930), id(910)]
    );
    await as(tx, OWNER);
    const rows = (await tx.query('SELECT kind, conversation_id FROM public.prospect_ai_calls($1)', [id(910)])).rows;
    assert.deepEqual(rows.map((row) => [row.kind, row.conversation_id]), [['saliente', 'conv_warm']]);
  }));

test('the SQL reads a client line exactly as the dialer does', async () => {
  const lines = [
    'No, está bien, gracias.', 'NO GRACIAS', 'No. Muchas gracias', 'no estamos interesados',
    'Ahorita no', 'No lo necesito', 'No ocupamos', 'Quíteme de su lista', 'Not interested',
    'Sí, me interesa', '¿Cuánto cuesta?', '¿Y cuánto cobran?', 'Mándemelo por texto', 'Claro que sí',
    'Está bien', 'En la mañana', 'doscientos', 'Claro', 'Bueno', '', 'Suena bien, pero no me interesa',
  ];
  for (const line of lines) {
    const sql = (await db.query('SELECT public.us_turn_kind($1) AS kind', [line])).rows[0].kind;
    assert.equal(sql, usTurnKind(line), line);
  }
});

test('the 12-04 fix moves the clients who said no to Perdido and leaves real interest alone', async () => {
  const fixDb = await createTestDatabase({ before: SAID_NO_FIX });
  try {
    const tx = fixDb;
    const user = (message) => ({ role: 'user', message });
    const at = '2026-12-03T18:00:00Z';
    // 901: warm word first, then "no, gracias", nothing agreed → Perdido.
    await seedLead(tx, 901, '+13055550101', 'Dijo que no');
    await seedProspect(tx, 910, 901, '+13055550101', 'Dijo que no');
    await seedCall(tx, 920, 901, '+13055550101', {
      outcome: 'INTERESTED_FOLLOW_UP', at, conversation: 'conv_no',
      transcript: [user('Está bien'), user('No, gracias')],
    });
    // 902: said no, then asked the price → still interested.
    await seedLead(tx, 902, '+13055550102', 'Se animó');
    await seedProspect(tx, 911, 902, '+13055550102', 'Se animó');
    await seedCall(tx, 921, 902, '+13055550102', {
      outcome: 'INTERESTED_FOLLOW_UP', at, conversation: 'conv_warm',
      transcript: [user('No gracias'), user('¿Y cuánto cuesta?')],
    });
    // 903: said no but gave an email → still interested.
    await seedLead(tx, 903, '+13055550103', 'Dio su correo');
    await seedProspect(tx, 912, 903, '+13055550103', 'Dio su correo');
    await seedCall(tx, 922, 903, '+13055550103', {
      outcome: 'INTERESTED_FOLLOW_UP', at, conversation: 'conv_email',
      transcript: [user('No gracias')], details: { contact_email: 'dueno@negocio.com' },
    });
    // 904: said no, but the agent already moved it: the call is corrected, the stage stays.
    await seedLead(tx, 904, '+13055550104', 'Ya contactado');
    await seedProspect(tx, 913, 904, '+13055550104', 'Ya contactado', { stage: 'contacted' });
    await seedCall(tx, 923, 904, '+13055550104', {
      outcome: 'INTERESTED_FOLLOW_UP', at, conversation: 'conv_moved',
      transcript: [user('No me interesa')],
    });
    // 901's automatic follow-up from Anna, the agent's own one, and the pending request.
    await tx.query(
      `INSERT INTO followups(id,prospect_id,agent_id,kind,title,due_at) VALUES
         ($1,$3,'agent-1','callback','Llamar (interesado de Anna): Dijo que no',$4),
         ($2,$3,'agent-1','meeting','Mi propio seguimiento',$4)`,
      [id(940), id(941), id(910), at]
    );
    await tx.query(
      `INSERT INTO ai_call_requests(id,conversation_id,prospect_id,caller_phone,call_started_at,summary)
       VALUES($1,'conv_no',$2,'+13055550101',$3,'Resumen de Anna')`,
      [id(950), id(910), at]
    );

    await applyMigrationsFrom(fixDb, SAID_NO_FIX);

    const outcome = async (call) =>
      (await tx.query('SELECT outcome, details FROM us_calls WHERE id=$1', [id(call)])).rows[0];
    assert.equal((await outcome(920)).outcome, 'NOT_INTERESTED');
    assert.equal((await outcome(920)).details.outcome_fix, 'said_no_20261204');
    assert.equal((await outcome(921)).outcome, 'INTERESTED_FOLLOW_UP');
    assert.equal((await outcome(922)).outcome, 'INTERESTED_FOLLOW_UP');
    assert.equal((await outcome(923)).outcome, 'NOT_INTERESTED');

    const stages = Object.fromEntries(
      (await tx.query('SELECT id, stage FROM prospects WHERE id = ANY($1)', [[id(910), id(911), id(912), id(913)]])).rows
        .map((row) => [row.id, row.stage])
    );
    assert.deepEqual(stages, {
      [id(910)]: 'lost',
      [id(911)]: 'interested',
      [id(912)]: 'interested',
      [id(913)]: 'contacted',
    });

    const followups = Object.fromEntries(
      (await tx.query('SELECT id, completed FROM followups WHERE prospect_id=$1', [id(910)])).rows
        .map((row) => [row.id, row.completed])
    );
    assert.deepEqual(followups, { [id(940)]: true, [id(941)]: false });
    assert.equal((await tx.query('SELECT status FROM ai_call_requests WHERE id=$1', [id(950)])).rows[0].status, 'canceled');
    const events = (await tx.query(
      `SELECT agent_id, summary FROM activity_events WHERE prospect_id=$1 AND kind='stage_change'`, [id(910)]
    )).rows;
    assert.equal(events.length, 1);
    assert.equal(events[0].agent_id, 'agent-1');
    assert.match(events[0].summary, /Perdido/);
  } finally {
    await fixDb.close();
  }
});
