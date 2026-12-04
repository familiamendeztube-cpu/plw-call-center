import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
import { createTestDatabase } from './testDatabase.mjs';

// prospect_ai_calls: every AI call of one prospect (Anna's outbound, the remarcador, and the
// inbound receptionist calls), for the administrator or the assigned agent only. The 2026-12-01
// convention: 2026-12-01 is a Tuesday.
const id = (n) => `00000000-0000-0000-0000-${String(n).padStart(12, '0')}`;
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
    JSON.stringify(
      staffIndex === undefined ? {} : { sub: id(100 + staffIndex), session_id: id(200 + staffIndex) }
    ),
  ]);
  await tx.exec(`SET LOCAL ROLE ${staffIndex === undefined ? 'anon' : 'authenticated'}`);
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

async function seedProspectWithCalls(tx) {
  // The prospect owns a US number and came from a US lead ('us:<lead id>' key).
  await tx.query(`INSERT INTO us_campaigns(id,name) VALUES($1,'Campaña de prueba')`, [id(900)]);
  await tx.query(
    `INSERT INTO us_leads(id,campaign_id,raw_phone,phone_e164,dest,business_name,business_type,timezone)
     VALUES($1,$2,'+13055550101','+13055550101','us','Negocio Uno','Restaurante','America/New_York')`,
    [id(901), id(900)]
  );
  await tx.query(
    `INSERT INTO prospects(id,business_name,phone,owner_id,source,idempotency_key)
     VALUES($1,'Negocio Uno','+13055550101','agent-1','ai_call_us','us:' || $2::text)`,
    [id(910), id(901)]
  );
  await tx.query(`INSERT INTO conversations(id,prospect_id,subject) VALUES($1,$1,'Negocio Uno')`, [id(910)]);

  // Anna's outbound call to that lead, with a conversation and transcript.
  await tx.query(
    `INSERT INTO us_calls(id,lead_id,campaign_id,phone,provider_agent_id,state,conversation_id,transcript,summary,outcome,created_at)
     VALUES($1,$2,$3,'+13055550101','us_agent','completed','conv_saliente','[{"role":"agent","message":"Hola"}]','Quiere precios','INTERESTED',$4)`,
    [id(920), id(901), id(900), '2026-12-01T15:00:00Z']
  );
  // A call with no conversation must not come back.
  await tx.query(
    `INSERT INTO us_calls(id,lead_id,campaign_id,phone,provider_agent_id,state,created_at)
     VALUES($1,$2,$3,'+13055550101','us_agent','failed',$4)`,
    [id(921), id(901), id(900), '2026-12-01T15:05:00Z']
  );
  // Remarcador call on the same number.
  await tx.query(
    `INSERT INTO prospect_remarker_calls(id,prospect_id,phone,conversation_id,outcome,created_at)
     VALUES($1,$2,'+13055550101','conv_remark','NO_ANSWER',$3)`,
    [id(922), id(910), '2026-12-01T16:00:00Z']
  );
  // Inbound receptionist call from the same number.
  await tx.query(
    `INSERT INTO ai_call_requests(id,conversation_id,prospect_id,caller_phone,call_started_at,summary,transcript,call_outcome)
     VALUES($1,'conv_entrante',$2,'+13055550101','2026-12-01T17:00:00Z','Pidió información','Anna: Hola
Cliente: Buenos días','INTERESTED')`,
    [id(923), id(910)]
  );
}

test('the file shows every AI call of the prospect, newest first, with the full transcript', async () =>
  fixture(async (tx) => {
    await seedProspectWithCalls(tx);
    await as(tx, ADMIN);
    const rows = (await tx.query('SELECT * FROM public.prospect_ai_calls($1)', [id(910)])).rows;
    assert.deepEqual(
      rows.map((row) => [row.kind, row.conversation_id]),
      [
        ['entrante', 'conv_entrante'],
        ['remarcador', 'conv_remark'],
        ['saliente', 'conv_saliente'],
      ]
    );
    // The stored transcript on Anna's outbound calls is the raw JSON entries; the panel
    // renders either raw JSON or the Anna / Cliente text. The full text comes from the
    // inbound receptionist call, which the webhook stored as "Anna: …\nCliente: …".
    assert.match(JSON.parse(rows[2].transcript)[0].message, /Hola/);
    assert.equal(rows[2].outcome, 'INTERESTED');
    assert.equal(rows[2].summary, 'Quiere precios');
    // The outbound call without a conversation stays out.
    assert.equal(rows.length, 3);
  }));

test('only the administrator or the assigned agent may read the list', async () =>
  fixture(async (tx) => {
    await seedProspectWithCalls(tx);
    await as(tx, OWNER);
    assert.equal((await tx.query('SELECT * FROM public.prospect_ai_calls($1)', [id(910)])).rows.length, 3);
    await as(tx, OTHER_AGENT);
    await assert.rejects(
      tx.query('SELECT * FROM public.prospect_ai_calls($1)', [id(910)]),
      /No autorizado/
    );
  }));

test('calls match by phone even when the prospect came from elsewhere', async () =>
  fixture(async (tx) => {
    await tx.query(
      `INSERT INTO us_campaigns(id,name) VALUES($1,'Campaña de prueba')`,
      [id(900)]
    );
    await tx.query(
      `INSERT INTO us_leads(id,campaign_id,raw_phone,phone_e164,dest,business_name,business_type,timezone)
       VALUES($1,$2,'+13055550111','+13055550111','us','Negocio Dos','Restaurante','America/New_York')`,
      [id(902), id(900)]
    );
    await tx.query(
      `INSERT INTO prospects(id,business_name,phone,owner_id,source)
       VALUES($1,'Otro Negocio','+1 (305) 555-0111','agent-1','manual')`,
      [id(911)]
    );
    await tx.query(`INSERT INTO conversations(id,prospect_id,subject) VALUES($1,$1,'Otro Negocio')`, [id(911)]);
    await tx.query(
      `INSERT INTO us_calls(id,lead_id,campaign_id,phone,provider_agent_id,state,conversation_id,outcome,created_at)
       VALUES($1,$2,$3,'+13055550111','us_agent','completed','conv_por_tel','VOICEMAIL',$4)`,
      [id(925), id(902), id(900), '2026-12-01T15:00:00Z']
    );
    await as(tx, ADMIN);
    const rows = (await tx.query('SELECT * FROM public.prospect_ai_calls($1)', [id(911)])).rows;
    assert.deepEqual(rows.map((row) => row.conversation_id), ['conv_por_tel']);
  }));
