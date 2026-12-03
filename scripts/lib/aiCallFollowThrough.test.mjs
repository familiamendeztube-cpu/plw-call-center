import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
import { createTestDatabase } from './testDatabase.mjs';

// Owner, 2026-12-03: every warm lead gets called (Completado needs how and a note; the admin
// sees what fell due uncontacted) and no lead's call to PLW is left unanswered.
const id = (n) => `00000000-0000-0000-0000-${String(n).padStart(12, '0')}`;
const ADMIN = 0;
const AGENT = 1;
const CUSTOMER = id(1);
let db;
before(async () => {
  db = await createTestDatabase();
});
after(async () => {
  await db?.close();
});

async function as(tx, who) {
  await tx.exec('RESET ROLE');
  await tx.query("SELECT set_config('request.jwt.claims',$1,true)", [
    JSON.stringify({ sub: id(100 + who), session_id: id(200 + who) }),
  ]);
  await tx.exec('SET LOCAL ROLE authenticated');
}

async function denied(tx, sql, args, pattern) {
  await tx.exec('SAVEPOINT denied');
  await assert.rejects(tx.query(sql, args), pattern);
  await tx.exec('ROLLBACK TO SAVEPOINT denied');
}

async function fixture(work) {
  await db.transaction(async (tx) => {
    for (const [i, staff] of ['admin-1', 'agent-2'].entries()) {
      await tx.query('INSERT INTO auth.users(id) VALUES($1)', [id(100 + i)]);
      await tx.query('INSERT INTO auth.sessions(id,user_id) VALUES($1,$2)', [id(200 + i), id(100 + i)]);
      await tx.query('UPDATE staff_profiles SET auth_user_id=$1,is_enabled=true WHERE id=$2', [id(100 + i), staff]);
    }
    await tx.query(
      "INSERT INTO prospects(id,business_name,phone,owner_id) VALUES($1,'Rosa Cleaning','+13055550101','agent-2')",
      [CUSTOMER]
    );
    await work(tx);
    await tx.rollback();
  });
}

const request = (tx, n, startedAt, extra = {}) =>
  tx.query(
    `INSERT INTO ai_call_requests(id,conversation_id,prospect_id,caller_phone,call_started_at,status)
     VALUES($1,$2,$3,$4,$5,$6)`,
    [id(10 + n), `conv_${n}`, extra.prospect ?? CUSTOMER, extra.phone ?? '+13055550101', startedAt, extra.status ?? 'pending']
  );

test('Completado needs how the customer was reached and a note; other states do not', () =>
  fixture(async (tx) => {
    await tx.exec('RESET ROLE');
    await request(tx, 1, new Date().toISOString());
    await as(tx, AGENT);
    const set = (...args) => tx.query('SELECT set_ai_call_status($1,$2,$3,$4)', [id(11), ...args]);
    await denied(tx, 'SELECT set_ai_call_status($1,$2)', [id(11), 'completed'], /indique cómo contactó/);
    await denied(tx, 'SELECT set_ai_call_status($1,$2,$3,$4)', [id(11), 'completed', 'phone', '  listo   '], /al menos 10/);
    await denied(tx, 'SELECT set_ai_call_status($1,$2,$3,$4)', [id(11), 'completed', 'fax', 'Le mandé la propuesta'], /indique cómo/);
    await tx.query('SELECT set_ai_call_status($1,$2)', [id(11), 'in_progress']);

    await set('completed', 'whatsapp', '  Le escribí por WhatsApp; quiere la demo el lunes.  ');
    // Reopening keeps the note: the contact still happened.
    await set('in_progress', null, null);
    await tx.exec('RESET ROLE');
    const [row] = (await tx.query('SELECT status,contact_method,contact_note FROM ai_call_requests WHERE id=$1', [id(11)])).rows;
    assert.deepEqual(row, {
      status: 'in_progress',
      contact_method: 'whatsapp',
      contact_note: 'Le escribí por WhatsApp; quiere la demo el lunes.',
    });
  }));

test('the admin sees requests past their callback time with no contact recorded', () =>
  fixture(async (tx) => {
    const hoursAgo = (h) => new Date(Date.now() - h * 3_600_000).toISOString();
    await tx.exec('RESET ROLE');
    await request(tx, 1, hoursAgo(5)); // no callback time: due 4 h after the call
    await request(tx, 2, hoursAgo(3)); // not due yet
    await request(tx, 3, hoursAgo(6), { status: 'completed' }); // completed before the rule, no note
    await request(tx, 4, hoursAgo(6), { status: 'canceled' });
    await request(tx, 5, hoursAgo(10 * 24)); // fell due more than 7 days ago
    await request(tx, 6, hoursAgo(6)); // contact recorded
    await tx.query("UPDATE ai_call_requests SET contact_note='Lo llamé, no contestó' WHERE id=$1", [id(16)]);
    // Anna agreed a callback for tomorrow for the 7th: not due yet.
    const other = id(2);
    await tx.query(
      "INSERT INTO prospects(id,business_name,phone,owner_id) VALUES($1,'Ace Pools','+13055550102','agent-2')",
      [other]
    );
    await request(tx, 7, hoursAgo(6), { prospect: other, phone: '+13055550102' });
    await tx.query(
      "INSERT INTO followups(prospect_id,agent_id,kind,title,due_at) VALUES($1,'agent-2','callback','Llamar (agendado por Anna): Ace Pools',now() + interval '1 day')",
      [other]
    );

    await as(tx, ADMIN);
    const rows = (await tx.query('SELECT request_id,business_name,owner_id,status FROM admin_uncontacted_ai_calls()')).rows;
    assert.deepEqual(rows, [
      { request_id: id(13), business_name: 'Rosa Cleaning', owner_id: 'agent-2', status: 'completed' },
      { request_id: id(11), business_name: 'Rosa Cleaning', owner_id: 'agent-2', status: 'pending' },
    ]);
    await as(tx, AGENT);
    assert.deepEqual((await tx.query('SELECT * FROM admin_uncontacted_ai_calls()')).rows, []);
  }));

test("a call nobody answered becomes a callback on the agent's list, once, unless the AI or an agent took it", () =>
  fixture(async (tx) => {
    await tx.exec('RESET ROLE');
    const campaign = (await tx.query("SELECT id FROM us_campaigns WHERE name = 'EE. UU. · Negocios en español'")).rows[0].id;
    await tx.query(
      `INSERT INTO us_leads(id,campaign_id,raw_phone,phone_e164,dest,business_name,timezone)
       VALUES($1,$2,'+19545495176','+19545495176','us','Quintero Delivery','America/New_York')`,
      [id(501), campaign]
    );
    await tx.query(
      `INSERT INTO us_calls(lead_id,campaign_id,staff_id,phone,provider_agent_id,state)
       VALUES($1,$2,'agent-2','+19545495176','us_agent','completed')`,
      [id(501), campaign]
    );
    let n = 0;
    const phoneCall = (number, minutesAgo, extra = {}) =>
      tx.query(
        `INSERT INTO asterisk_calls(unique_id,linked_id,staff_id,direction,number,disposition,talk_seconds,started_at,ended_at,received_at)
         VALUES($1,$1,$2,$3,$4,$5,0,now() - $6 * interval '1 minute',now() - $6 * interval '1 minute',now() - $6 * interval '1 minute')`,
        [`call-${++n}`, extra.staff ?? null, extra.direction ?? 'inbound', number, extra.disposition ?? 'ANSWERED', minutesAgo]
      );
    await phoneCall('3055550101', 30); // the customer, dropped at 0 s
    await phoneCall('3055550101', 29); // and again
    await phoneCall('9545495176', 20, { disposition: 'NO ANSWER' }); // a business Anna called
    await phoneCall('3055550103', 20); // a stranger
    await phoneCall('3055550104', 20); // the AI receptionist took it
    await request(tx, 1, new Date(Date.now() - 19 * 60_000).toISOString(), { prospect: null, phone: '+13055550104', status: 'canceled' });
    await phoneCall('3055550105', 20); // missed, then an agent answered the next try
    await phoneCall('3055550105', 18, { staff: 'agent-2' });
    await phoneCall('7865550106', 25, { staff: 'agent-2', direction: 'outbound' });
    await phoneCall('3055550101', 2); // too recent to judge
    // Alejandro talked with this customer; their next try a minute later rang out (12-03).
    await tx.query(
      "INSERT INTO prospects(id,business_name,phone,owner_id) VALUES($1,'Carlos El Plomero','+13055550107','agent-2')",
      [id(502)]
    );
    await phoneCall('3055550107', 21, { staff: 'agent-2' });
    await phoneCall('3055550107', 20, { disposition: 'NO ANSWER' });

    assert.equal((await tx.query('SELECT handle_missed_calls() AS made')).rows[0].made, 2);
    const verdicts = (await tx.query('SELECT unique_id, missed FROM asterisk_calls ORDER BY started_at, unique_id')).rows;
    assert.deepEqual(
      verdicts.map((row) => [row.unique_id, row.missed]),
      [
        ['call-1', true], ['call-2', true], ['call-8', false], ['call-10', false], ['call-11', true],
        ['call-3', true], ['call-4', true], ['call-5', false], ['call-6', true], ['call-7', false],
        ['call-9', null],
      ]
    );
    const followups = (await tx.query(
      `SELECT p.business_name, p.owner_id, f.agent_id, f.title, f.kind FROM followups f JOIN prospects p ON p.id = f.prospect_id ORDER BY f.title`
    )).rows;
    assert.deepEqual(followups, [
      { business_name: 'Quintero Delivery', owner_id: 'agent-2', agent_id: 'agent-2', title: 'Devolver llamada perdida: Quintero Delivery', kind: 'callback' },
      { business_name: 'Rosa Cleaning', owner_id: 'agent-2', agent_id: 'agent-2', title: 'Devolver llamada perdida: Rosa Cleaning', kind: 'callback' },
    ]);

    // Judged once: a second run changes nothing, and an open item is never doubled.
    await tx.query("UPDATE asterisk_calls SET received_at = now() - interval '6 minutes' WHERE unique_id = 'call-9'");
    assert.equal((await tx.query('SELECT handle_missed_calls() AS made')).rows[0].made, 0);
  }));
