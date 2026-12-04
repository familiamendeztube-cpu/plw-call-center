import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
import { createTestDatabase } from './testDatabase.mjs';

// The US campaign SQL (claim, test reservation, classification, do-not-call, customer,
// callbacks) against the real migrations. 2026-12-01 is a Tuesday.
const id = (n) => `00000000-0000-0000-0000-${String(n).padStart(12, '0')}`;
let db;
before(async () => {
  db = await createTestDatabase();
});
after(async () => {
  await db?.close();
});

async function as(tx, i) {
  await tx.exec('RESET ROLE');
  await tx.query("SELECT set_config('request.jwt.claims',$1,true)", [
    JSON.stringify(i === undefined ? {} : { sub: id(100 + i), session_id: id(200 + i) }),
  ]);
  await tx.exec(`SET LOCAL ROLE ${i === undefined ? 'service_role' : 'authenticated'}`);
}

async function denied(tx, sql, args, pattern) {
  await tx.exec('SAVEPOINT denied');
  await assert.rejects(tx.query(sql, args), pattern);
  await tx.exec('ROLLBACK TO SAVEPOINT denied');
}

const ADMIN = 0;
const AGENT = 1;

async function fixture(work) {
  await db.transaction(async (tx) => {
    for (const [i, staff] of ['admin-1', 'agent-2'].entries()) {
      await tx.query('INSERT INTO auth.users(id) VALUES($1)', [id(100 + i)]);
      await tx.query('INSERT INTO auth.sessions(id,user_id) VALUES($1,$2)', [id(200 + i), id(100 + i)]);
      await tx.query('UPDATE staff_profiles SET auth_user_id=$1,is_enabled=true WHERE id=$2', [id(100 + i), staff]);
    }
    const campaign = (await tx.query("SELECT id FROM us_campaigns WHERE name = 'EE. UU. · Negocios en español'")).rows[0].id;
    await work(tx, campaign);
    await tx.rollback();
  });
}

const READY = `UPDATE us_dialer_runtime SET scheduler_ready=true, paused=false, provider_agent_id='us_agent',
  transfer_uri='sip:agent-2@phone.example.com', config_verified_at=now(), caller_e164='+12135550100'`;

async function lead(tx, campaign, n, phone, timezone, extra = {}) {
  await tx.query(
    `INSERT INTO us_leads(id,campaign_id,raw_phone,phone_e164,dest,business_name,business_type,timezone,sms_mobile,sms_consent)
     VALUES($1,$2,$3,$3,'us',$4,$5,$6,$7,$8)`,
    [id(500 + n), campaign, phone, `Negocio ${n}`, extra.type ?? 'Restaurante', timezone, extra.mobile ?? '', extra.sms ?? false]
  );
}

/** Claims at `at` with Alejandro online, then finishes the call so the line is free again. */
async function claimAt(tx, at) {
  await tx.exec('RESET ROLE');
  await tx.query(
    "UPDATE staff_presence SET availability='active',operational=NULL,last_heartbeat_at=$1 WHERE staff_id='agent-2'",
    [at]
  );
  await as(tx);
  const claim = (await tx.query('SELECT claim_us_call($1) AS c', [at])).rows[0].c;
  await tx.exec('RESET ROLE');
  if (claim) await tx.query("UPDATE us_calls SET state='completed', finished_at=$2 WHERE id=$1", [claim.call.id, at]);
  return claim;
}

test('the US claim follows each business clock, skips do-not-call and never redials a callback', async () =>
  fixture(async (tx, campaign) => {
    await tx.exec(READY);
    await lead(tx, campaign, 1, '+13055550101', 'America/Los_Angeles');
    await lead(tx, campaign, 2, '+13055550102', ''); // zone unknown: both coasts must be open
    await lead(tx, campaign, 3, '+13055550103', 'America/New_York');
    await lead(tx, campaign, 4, '+13055550104', 'America/New_York');
    await tx.query("INSERT INTO ai_outbound_do_not_call(phone,reason) VALUES('+13055550103','Pidió no llamar')");

    // 09:30 New York, 06:30 Los Angeles (hours are now 9-17 local): only the New York lead
    // that did not opt out.
    assert.equal((await claimAt(tx, '2026-12-01T14:30:00Z')).lead.id, id(504));

    // A callback agreed with that business is Alejandro's follow-up: Anna never calls it again.
    const call = (await tx.query('SELECT id FROM us_calls WHERE lead_id=$1', [id(504)])).rows[0].id;
    await tx.query(
      "INSERT INTO us_callbacks(id,call_id,lead_id,phone,scheduled_for,timezone) VALUES($1,$2,$3,'+13055550104','2026-12-01T16:00:00Z','America/New_York')",
      [id(700), call, id(504)]
    );
    assert.equal((await claimAt(tx, '2026-12-01T17:00:00Z')).lead.id, id(501)); // 09:00 Los Angeles
    assert.equal((await claimAt(tx, '2026-12-01T17:01:00Z')).lead.id, id(502));
    assert.equal(await claimAt(tx, '2026-12-01T17:02:00Z'), null, 'no redial of 504; the opt-out never');
    assert.equal((await tx.query('SELECT dialed_today FROM us_dialer_runtime')).rows[0].dialed_today, 3);

    // Saturday: nobody.
    await tx.query("UPDATE us_leads SET dest='us' WHERE id=$1", [id(503)]);
    await tx.query('DELETE FROM ai_outbound_do_not_call');
    assert.equal(await claimAt(tx, '2026-12-05T17:00:00Z'), null);
  }));

test('Anna runs up to max_lines calls at once (10 live), and no more', async () =>
  fixture(async (tx, campaign) => {
    await tx.exec(READY);
    assert.equal((await tx.query('SELECT max_lines FROM us_dialer_runtime')).rows[0].max_lines, 10);
    for (let n = 1; n <= 12; n++) await lead(tx, campaign, n, `+1305555${String(1000 + n).slice(-4)}`, 'America/New_York');
    const at = '2026-12-01T17:00:00Z';
    await tx.query(
      "UPDATE staff_presence SET availability='active',operational=NULL,last_heartbeat_at=$1 WHERE staff_id='agent-2'",
      [at]
    );
    await as(tx);
    const claimed = [];
    for (let i = 0; i < 12; i++) claimed.push((await tx.query('SELECT claim_us_call($1) AS c', [at])).rows[0].c);
    assert.equal(claimed.filter(Boolean).length, 10, 'ten calls in progress');
    assert.equal(new Set(claimed.filter(Boolean).map((c) => c.call.phone)).size, 10, 'ten different businesses');
    await tx.exec('RESET ROLE');
    await tx.query("UPDATE us_calls SET state='completed', finished_at=$1 WHERE id=$2", [at, claimed[0].call.id]);
    await as(tx);
    assert.ok((await tx.query('SELECT claim_us_call($1) AS c', [at])).rows[0].c, 'a line frees up, the next call starts');
  }));

test('a lead with no conversation gets one more try on a later day; fresh leads go first; voicemails never', async () =>
  fixture(async (tx, campaign) => {
    await tx.exec(READY);
    for (let n = 1; n <= 8; n++) await lead(tx, campaign, n, `+130555501${n}0`, 'America/New_York');
    // As a claim does: the call, and the lead's last_call_at.
    const earlier = async (n, state, outcome, at, error = '', details = {}) => {
      await tx.query(
        `INSERT INTO us_calls(lead_id,campaign_id,staff_id,phone,provider_agent_id,state,outcome,error,created_at,details)
         VALUES($1,$2,'agent-2',$3,'us_agent',$4,$5,$6,$7,$8)`,
        [id(500 + n), campaign, `+130555501${n}0`, state, outcome, error, at, JSON.stringify(details)]
      );
      await tx.query('UPDATE us_leads SET last_call_at=$2 WHERE id=$1', [id(500 + n), at]);
    };
    // Monday in New York: voicemail, a hang-up during the opening (no outcome), a real "no",
    // a number that does not exist, a lead already tried twice, and a voicemail the model
    // mislabeled NO_ANSWER (ElevenLabs said call_result voicemail). Lead 6 was never called.
    const monday = '2026-11-30T15:00:00Z';
    await earlier(1, 'completed', 'VOICEMAIL', monday);
    await earlier(2, 'completed', null, monday);
    await earlier(3, 'completed', 'NOT_INTERESTED', monday);
    await earlier(4, 'failed', null, monday, 'dial failed with 404 Not Found (SIP 404)');
    // dispatchUsCall marks the lead the moment the provider answers 404/604.
    await tx.query("UPDATE us_leads SET excluded_reason='Telnyx 404/604: número inexistente' WHERE id=$1", [id(504)]);
    await earlier(5, 'failed', null, '2026-11-27T15:00:00Z');
    await earlier(5, 'completed', 'NO_ANSWER', monday);
    // Lead 7 did not answer this morning (Tuesday 09:30 New York): not again today.
    await earlier(7, 'completed', 'NO_ANSWER', '2026-12-01T14:30:00Z');
    await earlier(8, 'completed', 'NO_ANSWER', monday, '', { call_result: 'voicemail' });

    // 2026-12-03 conversion pass: a retry needs a LATER day than the last attempt AND an owner
    // pickup strip (07:30-09:00, 12:00-13:00 or 17:00-18:00 the lead's own zone), at most 3
    // attempts. 10:1x New York is inside the fresh window but outside every strip: only the
    // fresh lead 6 is claimed; tried leads wait for tomorrow's strips.
    const tuesday = (minute) => `2026-12-01T15:1${minute}:00Z`; // 10:1x in New York
    assert.equal((await claimAt(tx, tuesday(0))).lead.id, id(506), 'a fresh lead goes first');
    assert.equal(await claimAt(tx, tuesday(1)), null, 'outside the pickup strips: no retry at 10:1x');
    // 08:30 New York on Wednesday (13:30Z) is inside the 07:30-09:00 strip: the hang-up, the
    // no-answers and the twice-tried lead (third and last attempt) get their retry.
    // Owner 2026-12-04: a voicemail is NEVER redialed (lead 1), also when the model mislabeled it
    // NO_ANSWER but ElevenLabs said call_result voicemail (lead 8).
    const wednesday = (hour, minute) => `2026-12-02T1${hour}:${minute}:00Z`;
    assert.equal((await claimAt(tx, wednesday(3, '31'))).lead.id, id(502), 'hung up before any reply: one more try');
    assert.equal((await claimAt(tx, wednesday(3, '32'))).lead.id, id(506), 'tried once Tuesday: its second try, in the strip');
    assert.equal((await claimAt(tx, wednesday(3, '33'))).lead.id, id(507), "tried Tuesday morning: its retry is the next day's strip");
    assert.equal((await claimAt(tx, wednesday(3, '34'))).lead.id, id(505), 'two tries with no conversation: the third is allowed');
    assert.equal(await claimAt(tx, wednesday(3, '35')), null, 'voicemails, a real no, a dead number, and a 4th attempt: final');
    const voicemailRedials = (await tx.query('SELECT count(*)::int n FROM us_calls WHERE lead_id IN ($1,$2)', [id(501), id(508)])).rows[0].n;
    assert.equal(voicemailRedials, 2, 'the two voicemail leads kept only their first call');
    // The dead number (lead 4) is excluded at the source now: the runner marks it when the
    // provider rejects with 404/604, so no later day ever redials it.
    const dead = (await tx.query('SELECT excluded_reason FROM us_leads WHERE id=$1', [id(504)])).rows[0];
    assert.equal(dead.excluded_reason, 'Telnyx 404/604: número inexistente');
  }));

// Owner 2026-12-03: the dialer picks the HIGHEST-PRIORITY lead first inside each group
// (fresh / retry), order-only: nobody excluded, nothing deleted.
test('the claim prefers higher priority leads, without excluding anyone', async () =>
  fixture(async (tx, campaign) => {
    await tx.exec(READY);
    // Three never-called leads in New York, all inside the fresh window.
    await lead(tx, campaign, 1, '+13055550101', 'America/New_York', { type: 'Restaurante' });
    await lead(tx, campaign, 2, '+13055550102', 'America/New_York', { type: 'Restaurante' });
    await lead(tx, campaign, 3, '+13055550103', 'America/New_York', { type: 'Restaurante' });
    // Scores are set directly here; us_lead_priority's own inputs are tested separately.
    await tx.query('UPDATE us_leads SET priority_score=80 WHERE id=$1', [id(502)]);
    await tx.query('UPDATE us_leads SET priority_score=30 WHERE id=$1', [id(503)]);
    await tx.query('UPDATE us_leads SET priority_score=55 WHERE id=$1', [id(501)]);
    const at = '2026-12-01T15:00:00Z'; // 10:00 New York, inside the fresh window
    const first = await claimAt(tx, at);
    assert.equal(first.lead.id, id(502), 'the highest-priority lead goes first');
    const second = await claimAt(tx, at);
    assert.equal(second.lead.id, id(501), 'then the middle one');
    const third = await claimAt(tx, at);
    assert.equal(third.lead.id, id(503), 'then the lowest one');
    // Priority only reorders: next day in the morning strip, even the zero-score lead is
    // called (all three got one call without conversation, so retries apply).
    await tx.query('UPDATE us_leads SET priority_score=0 WHERE id=$1', [id(503)]);
    const nextDay = '2026-12-02T13:30:00Z'; // 08:30 New York, in the 07:30-09:00 strip
    assert.equal((await claimAt(tx, nextDay)).lead.id, id(502), 'priority wins again on retries');
    assert.equal((await claimAt(tx, nextDay)).lead.id, id(501));
    assert.equal((await claimAt(tx, nextDay)).lead.id, id(503), 'a zero-score lead is still callable');
  }));

// The scoring function itself: tiers ALTA >= 70, MEDIA 40-69, BAJA < 40.
test('us_lead_priority scores Spanish leads up and chains down', async () =>
  fixture(async (tx) => {
    const score = async (business, contact, ref, note = '') =>
      (await tx.query('SELECT us_lead_priority($1,$2,$3,$4,false,false) AS s', [business, contact, ref, note])).rows[0].s;
    const clasificado = await score('Jorge Handyman Services', 'Jorge', 'elclasificado.com · Miami');
    assert.ok(clasificado >= 70, `El Clasificado + trade + contact is ALTA (${clasificado})`);
    const online = await score('Jorge Handyman Services', 'Jorge', 'usdirectory.com');
    assert.ok(online >= 70, `same lead from a directory stays ALTA (${online})`);
    const chain = await score('Mr. Rooter Plumbing of Miami', '', 'usdirectory.com');
    assert.ok(chain < 40, `a franchise lands BAJA (${chain})`);
    const plain = await score('Miami Services LLC', '', '');
    assert.ok(plain >= 40 && plain < 70, `no signals: MEDIA (${plain})`);
    // Chains match as words (\m \M; \b is a backspace in Postgres): the franchise sinks, an
    // independent "Ace" or "Angie's" business does not.
    assert.ok((await score('Ace Handyman Services', '', '')) < (await score('Ace Pools', '', '')), 'Ace Handyman is the chain');
    assert.equal(await score("Angie's Cleaning Service", '', ''), await score('Rosa Cleaning Service', '', ''), 'Angie is not Angi');
    assert.ok((await score('Angi Services', '', '')) < (await score('Rosa Cleaning Service', '', '')), 'Angi is');
    // Ties in priority keep the east-coast-first, then creation order (tested via claim).
    await tx.exec('RESET ROLE');
    await tx.query("SELECT set_config('request.jwt.claims','{}',true)");
  }));

test('nothing is claimed without the US number', async () =>
  fixture(async (tx, campaign) => {
    await tx.exec(READY);
    await lead(tx, campaign, 1, '+13055550101', 'America/New_York');
    await tx.exec('UPDATE us_dialer_runtime SET caller_e164=NULL');
    assert.equal(await claimAt(tx, '2026-12-01T17:00:00Z'), null);
  }));

test('an admin test call is reserved once per request and then dialed', async () =>
  fixture(async (tx) => {
    await tx.exec(READY);
    await as(tx, ADMIN);
    const reserve = (n, phone) => tx.query('SELECT reserve_us_test($1,$2) AS c', [id(600 + n), phone]);
    const first = (await reserve(0, '(305) 555-0199')).rows[0].c;
    assert.equal(first.claimed, true, 'the edge function dials only when claimed is true');
    assert.equal(first.call.phone, '+13055550199');
    assert.equal((await reserve(0, '305 555 0199')).rows[0].c.claimed, false, 'a repeated request is not dialed twice');
    await denied(tx, 'SELECT reserve_us_test($1,$2)', [id(601), '305 555 0199'], /pendientes de finalizar/);
    await denied(tx, 'SELECT reserve_us_test($1,$2)', [id(602), '809 555 0199'], /número de EE. UU./);

    await tx.exec('RESET ROLE');
    await tx.query("INSERT INTO ai_outbound_do_not_call(phone,reason) VALUES('+13055550188','x')");
    await tx.exec('UPDATE us_dialer_runtime SET caller_e164=NULL');
    await as(tx, ADMIN);
    await denied(tx, 'SELECT reserve_us_test($1,$2)', [id(603), '305 555 0177'], /Falta el número de EE. UU./);
    await tx.exec('RESET ROLE');
    await tx.exec(READY);
    await as(tx, ADMIN);
    await denied(tx, 'SELECT reserve_us_test($1,$2)', [id(604), '305 555 0188'], /bloqueado/);
    await as(tx, AGENT);
    await denied(tx, 'SELECT reserve_us_test($1,$2)', [id(605), '305 555 0166'], /administración/);
  }));

test('an imported list is classified by full number, with the safe zone when unknown', async () =>
  fixture(async (tx, campaign) => {
    await tx.query("INSERT INTO ai_outbound_do_not_call(phone,reason) VALUES('+13055550103','x')");
    await as(tx, ADMIN);
    const rows = [
      ['+1 (213) 555-0101', ''],
      ['213-555-0101', ''],
      ['8888-1234', ''],
      ['506 2222 3344', ''],
      ['+1 441 555 0101', ''],
      ['900 555 0101', ''],
      ['808 555 0101', ''],
      ['305 555 0103', ''],
      ['911 555 0101', ''],
      ['312 555 0101', 'America/Nowhere'],
      ['416 555 0101', ''],
    ];
    for (const [i, [phone, timezone]] of rows.entries())
      await tx.query(
        'INSERT INTO us_leads(id,campaign_id,raw_phone,timezone,created_at) VALUES($1,$2,$3,$4,$5)',
        [id(800 + i), campaign, phone, timezone, `2026-12-01T10:00:${String(i).padStart(2, '0')}Z`]
      );
    await tx.query('SELECT us_classify_lead_rows($1)', [campaign]);
    const result = (await tx.query('SELECT raw_phone, phone_e164, dest, timezone FROM us_leads ORDER BY created_at')).rows;
    assert.deepEqual(
      result.map((r) => [r.raw_phone, r.dest, r.phone_e164, r.timezone]),
      [
        ['+1 (213) 555-0101', 'us', '+12135550101', ''],
        ['213-555-0101', 'dup', '+12135550101', ''],
        ['8888-1234', 'cr', '+50688881234', ''],
        ['506 2222 3344', 'cr', '+50622223344', ''],
        ['+1 441 555 0101', 'other', '+14415550101', ''],
        ['900 555 0101', 'other', '+19005550101', ''],
        ['808 555 0101', 'us', '+18085550101', 'Pacific/Honolulu'],
        ['305 555 0103', 'dnc', '+13055550103', ''],
        ['911 555 0101', 'invalid', null, ''],
        ['312 555 0101', 'invalid', '+13125550101', 'America/Nowhere'],
        ['416 555 0101', 'ca', '+14165550101', ''],
      ]
    );
  }));

test('US opt-outs are saved and only admins mark or read US leads', async () =>
  fixture(async (tx, campaign) => {
    await lead(tx, campaign, 1, '+13055550101', 'America/New_York');
    await as(tx);
    // What the runner writes when a person asks not to be called again.
    await tx.query("INSERT INTO ai_outbound_do_not_call(phone,reason) VALUES('+13055550199','Solicitud de exclusión')");

    await as(tx, AGENT);
    assert.equal((await tx.query('SELECT count(*)::int AS n FROM us_leads')).rows[0].n, 0, 'agents do not see the US list');
    await denied(tx, 'SELECT us_mark_dnc($1)', [id(501)], /No autorizado/);

    await as(tx, ADMIN);
    await tx.query('SELECT us_mark_dnc($1)', [id(501)]);
    await tx.query('SELECT us_mark_dnc($1)', [id(501)]); // twice is fine
    assert.equal((await tx.query('SELECT dest FROM us_leads WHERE id=$1', [id(501)])).rows[0].dest, 'dnc');
    await tx.exec('RESET ROLE');
    assert.equal(
      (await tx.query("SELECT count(*)::int AS n FROM ai_outbound_do_not_call WHERE phone='+13055550101'")).rows[0].n,
      1
    );
  }));

test('an interested US call becomes a customer, a sample with its own template, and an SMS', async () =>
  fixture(async (tx, campaign) => {
    await lead(tx, campaign, 1, '+13055550101', 'America/New_York', { type: 'Restaurante mexicano', mobile: '+13105550123', sms: true });
    const insertCall = (n, outcome, ended) =>
      tx.query(
        `INSERT INTO us_calls(id,lead_id,campaign_id,staff_id,phone,provider_agent_id,conversation_id,state,outcome,ended_reason,details,summary,finished_at)
         VALUES($1,$2,$3,'agent-2','+13055550101','us_agent',$4,'completed',$5,$6,$7,'Quiere ver la muestra.',now())`,
        [id(900 + n), id(501), campaign, `conv_${n}`, outcome, ended, { contact_name: 'Ana', callback_phone: '305 555 0177' }]
      );
    await insertCall(0, 'VOICEMAIL', 'voicemail');
    await insertCall(1, 'INTERESTED_FOLLOW_UP', 'human');
    await as(tx);
    assert.equal((await tx.query('SELECT us_call_to_customer($1) AS r', [id(900)])).rows[0].r, null, 'a voicemail is not a customer');
    assert.ok((await tx.query('SELECT us_call_to_customer($1) AS r', [id(901)])).rows[0].r);

    await tx.exec('RESET ROLE');
    const request = (await tx.query("SELECT callback_phone, customer_name FROM ai_call_requests WHERE conversation_id='conv_1'")).rows[0];
    assert.deepEqual(request, { callback_phone: '+13055550177', customer_name: 'Ana' });
    const prospect = (await tx.query(`SELECT id, owner_id, phone FROM prospects WHERE idempotency_key='us:${id(501)}'`)).rows[0];
    assert.equal(prospect.owner_id, 'agent-2');

    await as(tx, ADMIN);
    const sample = (await tx.query('SELECT us_prepare_sample($1) AS s', [prospect.id])).rows[0].s;
    assert.equal(sample.reused, false);
    assert.equal((await tx.query('SELECT us_prepare_sample($1) AS s', [prospect.id])).rows[0].s.reused, true);
    await tx.exec('RESET ROLE');
    const draft = (await tx.query('SELECT site_slug, category FROM prospect_site_drafts WHERE prospect_id=$1', [prospect.id])).rows[0];
    assert.deepEqual(draft, { site_slug: 'plw-restaurant', category: 'restaurant' });

    await as(tx);
    // Owner's rule: the lead agreed on the call to get texts (sms: true, with its mobile).
    const send = (key) =>
      tx.query("SELECT us_sms_send($1,$2,'Hola','https://x','https://x/secretaria','+12135550100') AS s", [id(501), key]);
    const sms = (await send('k1')).rows[0].s;
    assert.equal(sms.status, 'queued');
    assert.equal(sms.to_e164, '+13105550123', 'the function needs the number to send to');
    // A STOP from that mobile closes it, call consent or not.
    await tx.exec('RESET ROLE');
    await tx.query("SELECT record_sms_received('+13105550123', 'STOP', 'tx-lead', true)");
    await as(tx);
    assert.equal((await send('k2')).rows[0].s.status, 'suppressed');
  }));

test('a callback is rescheduled in the business local time, by admins only', async () =>
  fixture(async (tx, campaign) => {
    await lead(tx, campaign, 1, '+13055550101', 'America/Los_Angeles');
    await tx.query(
      `INSERT INTO us_calls(id,lead_id,campaign_id,staff_id,phone,provider_agent_id,state)
       VALUES($1,$2,$3,'agent-2','+13055550101','us_agent','completed')`,
      [id(900), id(501), campaign]
    );
    await tx.query(
      "INSERT INTO us_callbacks(id,call_id,lead_id,phone,scheduled_for,timezone) VALUES($1,$2,$3,'+13055550101','2026-12-01T17:00:00Z','America/Los_Angeles')",
      [id(700), id(900), id(501)]
    );
    await as(tx, AGENT);
    await denied(tx, 'SELECT reschedule_us_callback($1,$2)', [id(700), '2026-12-02T10:30'], /No autorizado/);
    await as(tx, ADMIN);
    await tx.query('SELECT reschedule_us_callback($1,$2)', [id(700), '2026-12-02T10:30']);
    await denied(tx, 'SELECT reschedule_us_callback($1,$2)', [id(700), 'mañana'], /no válida/);
    const when = (await tx.query("SELECT to_char(scheduled_for AT TIME ZONE 'UTC','YYYY-MM-DD HH24:MI') AS t FROM us_callbacks")).rows[0].t;
    assert.equal(when, '2026-12-02 18:30', '10:30 in Los Angeles');
  }));

test('two US businesses sharing their last 8 digits are two customers; one number in any format is one', async () =>
  fixture(async (tx) => {
    await as(tx, AGENT);
    const add = async (name, phone) =>
      (await tx.query("SELECT agent_create_prospect($1,'',''::text,$2,'Restaurante','') AS id", [name, phone])).rows[0].id;
    const miami = await add('Miami Grill', '+1 (305) 555-1234');
    const tulsa = await add('Tulsa Grill', '405-555-1234');
    assert.notEqual(miami, tulsa, 'different area codes are different customers');
    assert.equal(await add('Miami Grill', '13055551234'), miami, 'the same number typed differently');
    assert.equal(await add('Soda Tica', '8888-1234'), await add('Soda Tica', '+506 8888 1234'), 'Costa Rica still matches');
    await tx.exec('RESET ROLE');
    const keys = (await tx.query("SELECT phone_key('+1 (305) 555-1234') a, phone_key('+506 8888-1234') b, phone_key('ext 12') c")).rows[0];
    assert.deepEqual(keys, { a: '3055551234', b: '88881234', c: '12' });
  }));

test("an interested business or an agreed callback becomes Alejandro's customer, with a follow-up at the business's time", async () =>
  fixture(async (tx, campaign) => {
    await lead(tx, campaign, 1, '+13055550101', 'America/Los_Angeles');
    await lead(tx, campaign, 2, '+13055550102', 'America/New_York');
    await lead(tx, campaign, 3, '+13055550103', 'America/Los_Angeles');
    const call = (n, leadN, outcome, details) =>
      tx.query(
        `INSERT INTO us_calls(id,lead_id,campaign_id,staff_id,phone,provider_agent_id,conversation_id,state,outcome,ended_reason,details,summary,finished_at)
         VALUES($1,$2,$3,'agent-2',$4,'us_agent',$5,'completed',$6,'human',$7,'Resumen',now())`,
        [id(900 + n), id(500 + leadN), campaign, `+1305555010${leadN}`, `conv_${n}`, outcome, details]
      );
    await call(1, 1, 'INTERESTED_FOLLOW_UP', {});
    // The owner was out; the receptionist agreed a time: still Alejandro's, with the follow-up.
    // The agreed slot sits inside the next 45 days of the call in the business's own zone.
    const tomorrow = (await tx.query("SELECT to_char((now() + interval '20 hours') AT TIME ZONE 'America/New_York','YYYY-MM-DD') AS d, to_char((now() + interval '20 hours') AT TIME ZONE 'America/New_York','HH24:MI') AS h")).rows[0];
    await call(2, 2, 'DECISION_MAKER_UNAVAILABLE', {
      callback_confirmed: 'true', callback_date: tomorrow.d, callback_clock: tomorrow.h, contact_name: 'Rosa',
    });
    await as(tx);
    assert.ok((await tx.query('SELECT us_call_to_customer($1) AS r', [id(901)])).rows[0].r, 'interested business');
    assert.ok((await tx.query('SELECT us_call_to_customer($1) AS r', [id(902)])).rows[0].r, 'agreed callback');
    await tx.query('SELECT us_call_to_customer($1)', [id(902)]); // a second sync adds nothing
    // Any future day the business names is bookable now (owner, 2026-12-02): 40 hours out too.
    const later = (await tx.query("SELECT to_char((now() + interval '40 hours') AT TIME ZONE 'America/New_York','YYYY-MM-DD') AS d, to_char((now() + interval '40 hours') AT TIME ZONE 'America/New_York','HH24:MI') AS h")).rows[0];
    await call(3, 1, 'CALLBACK_REQUESTED', {
      callback_confirmed: 'true', callback_date: later.d, callback_clock: later.h,
    });
    await tx.query('SELECT us_call_to_customer($1)', [id(903)]);
    // Beyond 45 days is never booked, even with explicit agreement.
    const far = (await tx.query("SELECT to_char((now() + interval '46 days') AT TIME ZONE 'America/Los_Angeles','YYYY-MM-DD') AS d, to_char((now() + interval '46 days') AT TIME ZONE 'America/Los_Angeles','HH24:MI') AS h")).rows[0];
    await call(4, 1, 'CALLBACK_REQUESTED', {
      callback_confirmed: 'true', callback_date: far.d, callback_clock: far.h,
    });
    await tx.query('SELECT us_call_to_customer($1)', [id(904)]);
    // c8 (point 8): an interested lead that took the TEXT close gets the demo-text task. A
    // separate lead: lead 1 already has a future agreed slot (from call 903), and the
    // idempotency guard never stacks an immediate follow-up under a pending future one.
    await call(5, 3, 'INTERESTED_FOLLOW_UP', { text_requested: 'true' });
    // A later end time of its own: calls 901 and 905 otherwise share the transaction's now(),
    // and the c8 immediate follow-up would look already booked (due_at >= finished_at).
    await tx.query("UPDATE us_calls SET finished_at = now() + interval '10 minutes' WHERE id=$1", [id(905)]);
    await tx.query('SELECT us_call_to_customer($1)', [id(905)]);
    await tx.exec('RESET ROLE');
    const followups = (
      await tx.query(
        "SELECT f.agent_id, f.kind, to_char(f.due_at AT TIME ZONE 'America/New_York','YYYY-MM-DD HH24:MI') AS due, to_char(f.due_at AT TIME ZONE 'America/Los_Angeles','YYYY-MM-DD HH24:MI') AS due_la, f.title, p.idempotency_key FROM followups f JOIN prospects p ON p.id = f.prospect_id WHERE p.idempotency_key LIKE 'us:%' ORDER BY f.due_at"
      )
    ).rows;
    // c6 booked a next-business-day 9:00 callback; c8 (owner, punto 9) vence DE INMEDIATO:
    // the follow-up is due at the call's own end time, so the agent sees it now (lead 1).
    assert.equal(followups.length, 4);
    const agreed = followups.find((f) => f.due === `${tomorrow.d} ${tomorrow.h}`);
    assert.ok(agreed, 'the agreed slot in New York time');
    assert.equal(agreed.agent_id, 'agent-2');
    assert.equal(agreed.kind, 'callback');
    assert.match(agreed.title, new RegExp(`${tomorrow.h} hora local \\(America\\/New_York\\)`));
    const rescued = followups.find((f) => f.idempotency_key === `us:${id(501)}` && /interesado de Anna/.test(f.title));
    assert.ok(rescued, 'the interested lead without a slot gets a follow-up');
    assert.equal(rescued.agent_id, 'agent-2', 'assigned round-robin (only agent with room)');
    assert.equal(rescued.kind, 'callback');
    const callEnd = (await tx.query("SELECT to_char(finished_at AT TIME ZONE 'America/Los_Angeles','YYYY-MM-DD HH24:MI') AS t FROM us_calls WHERE id=$1", [id(901)])).rows[0].t;
    assert.equal(rescued.due_la, callEnd, 'c8: due the moment the call ended, not the next morning');
    assert.match(rescued.title, /interesado de Anna/);
    const demoText = followups.find((f) => f.idempotency_key === `us:${id(503)}` && /Mandar texto/.test(f.title));
    assert.ok(demoText, 'c8: the text close becomes the demo-text task');
    assert.equal(demoText.agent_id, 'agent-2');
    // Every agreed slot is recorded for the dialer: pending blocks a re-call of the lead.
    const callbacks = (
      await tx.query(
        "SELECT to_char(scheduled_for AT TIME ZONE timezone,'YYYY-MM-DD HH24:MI') AS due, status, phone FROM us_callbacks ORDER BY scheduled_for"
      )
    ).rows;
    assert.deepEqual(callbacks, [
      { due: `${tomorrow.d} ${tomorrow.h}`, status: 'pending', phone: '+13055550102' },
      { due: `${later.d} ${later.h}`, status: 'pending', phone: '+13055550101' },
    ]);
    const countBeyond45 = (
      await tx.query("SELECT count(*)::int AS n FROM followups f JOIN prospects p ON p.id = f.prospect_id WHERE p.idempotency_key LIKE 'us:%' AND f.due_at > now() + interval '45 days'")
    ).rows[0].n;
    assert.equal(countBeyond45, 0, 'nothing booked beyond 45 days');
  }));

test('the email Anna captured lands on the lead, the callback and the AI request, and the panel list', async () =>
  fixture(async (tx, campaign) => {
    await lead(tx, campaign, 1, '+13055550101', 'America/New_York');
    await lead(tx, campaign, 2, '+13055550102', 'America/New_York');
    const call = (n, leadN, outcome, details) =>
      tx.query(
        `INSERT INTO us_calls(id,lead_id,campaign_id,staff_id,phone,provider_agent_id,conversation_id,state,outcome,ended_reason,details,summary,finished_at)
         VALUES($1,$2,$3,'agent-2',$4,'us_agent',$5,'completed',$6,'human',$7,'Resumen',now())`,
        [id(900 + n), id(500 + leadN), campaign, `+1305555010${leadN}`, `conv_${n}`, outcome, details]
      );
    const tomorrow = (await tx.query("SELECT to_char((now() + interval '20 hours') AT TIME ZONE 'America/New_York','YYYY-MM-DD') AS d, to_char((now() + interval '20 hours') AT TIME ZONE 'America/New_York','HH24:MI') AS h")).rows[0];
    // Interested, gave and confirmed the email (captured lowercased by the sync).
    await call(1, 1, 'INTERESTED_FOLLOW_UP', { contact_email: 'jose@example.com' });
    // Agreed callback WITH an email: saved on the callback too.
    await call(2, 2, 'CALLBACK_REQUESTED', {
      callback_confirmed: 'true', callback_date: tomorrow.d, callback_clock: tomorrow.h,
      contact_email: 'rosa@example.com', contact_name: 'Rosa',
    });
    // Interested but NO email captured: nothing breaks, the empty fallback must not write.
    await call(3, 1, 'INTERESTED_FOLLOW_UP', {});
    await as(tx);
    assert.ok((await tx.query('SELECT us_call_to_customer($1) AS r', [id(901)])).rows[0].r);
    assert.ok((await tx.query('SELECT us_call_to_customer($1) AS r', [id(902)])).rows[0].r);
    assert.ok((await tx.query('SELECT us_call_to_customer($1) AS r', [id(903)])).rows[0].r);
    await tx.query('SELECT us_call_to_customer($1)', [id(901)]); // idempotent re-run keeps the email
    await tx.exec('RESET ROLE');
    const emails = (await tx.query(
      "SELECT l.contact_email AS lead_email, r.contact_email AS request_email, cb.contact_email AS callback_email FROM us_leads l LEFT JOIN ai_call_requests r ON r.conversation_id = 'conv_1' LEFT JOIN us_callbacks cb ON cb.lead_id = l.id WHERE l.id IN ($1,$2) ORDER BY l.id",
      [id(501), id(502)]
    )).rows;
    assert.equal(emails[0].lead_email, 'jose@example.com', 'the email stays on the lead');
    assert.equal(emails[0].request_email, 'jose@example.com', 'the team sees the email on the request');
    assert.equal(emails[0].callback_email, null, 'no callback booked, no callback row');
    assert.equal(emails[1].lead_email, 'rosa@example.com');
    assert.equal(emails[1].callback_email, 'rosa@example.com', 'the email rides on the booked callback');
    // The prospect email is filled (empty before), never overwritten on a later pass.
    const prospectEmails = (await tx.query(
      "SELECT p.email, p.idempotency_key FROM prospects p WHERE p.idempotency_key LIKE 'us:%' ORDER BY p.idempotency_key"
    )).rows;
    assert.deepEqual(
      prospectEmails.map((row) => row.email).sort(),
      ['jose@example.com', 'rosa@example.com'],
      'both prospect emails filled once'
    );
    // The panel SELECT exposes the email next to the interested business.
    const panel = (await tx.query(
      "SELECT c.details->>'contact_email' AS email FROM us_calls c WHERE c.conversation_id = 'conv_1'"
    )).rows[0];
    assert.equal(panel.email, 'jose@example.com');
  }));


test('a business Anna called that calls back: agents see it ringing, the one who answers gets the customer, Anna never redials it', async () =>
  fixture(async (tx, campaign) => {
    await tx.exec(READY);
    await lead(tx, campaign, 1, '+19545495176', 'America/New_York', { type: 'Plomería' });
    await tx.query(
      `INSERT INTO us_calls(lead_id,campaign_id,staff_id,phone,provider_agent_id,state,created_at)
       VALUES($1,$2,'agent-2','+19545495176','us_agent','failed','2026-11-30T15:00:00Z')`,
      [id(501), campaign]
    );
    await tx.query('UPDATE us_leads SET last_call_at=$2 WHERE id=$1', [id(501), '2026-11-30T15:00:00Z']);
    const caller = async (who, phone, answered) => {
      await as(tx, who);
      const row = (await tx.query('SELECT us_caller($1,$2) AS c', [phone, answered])).rows[0].c;
      await tx.exec('RESET ROLE');
      return row;
    };
    const customers = async () =>
      (await tx.query("SELECT id, owner_id FROM prospects WHERE phone='+19545495176'")).rows;

    // Ringing, as the agent's phone shows the number: the business and Anna's call, no customer yet.
    const ringing = await caller(AGENT, '9545495176', false);
    assert.equal(ringing.business_name, 'Negocio 1');
    assert.equal(ringing.business_type, 'Plomería');
    assert.equal(ringing.outcome, null);
    assert.ok(ringing.anna_called_at);
    assert.equal(ringing.prospect_id, null);
    assert.equal((await customers()).length, 0);
    assert.equal(await caller(AGENT, '3055550199', false), null, 'not a lead: nothing');

    // Answered: Alejandro's customer, once.
    const first = await caller(AGENT, '+1 (954) 549-5176', true);
    const again = await caller(AGENT, '9545495176', true);
    assert.ok(first.prospect_id);
    assert.equal(again.prospect_id, first.prospect_id);
    assert.deepEqual(await customers(), [{ id: first.prospect_id, owner_id: 'agent-2' }]);

    // Another agent answering later sees the business, not Alejandro's customer.
    await tx.query('INSERT INTO auth.users(id) VALUES($1)', [id(102)]);
    await tx.query('INSERT INTO auth.sessions(id,user_id) VALUES($1,$2)', [id(202), id(102)]);
    await tx.query("UPDATE staff_profiles SET auth_user_id=$1,is_enabled=true WHERE id='agent-1'", [id(102)]);
    const other = await caller(2, '9545495176', true);
    assert.equal(other.business_name, 'Negocio 1');
    assert.equal(other.prospect_id, null);
    assert.equal((await customers()).length, 1);

    await as(tx, ADMIN);
    await denied(tx, 'SELECT us_caller($1,$2)', ['9545495176', false], /No autorizado/);
    await tx.exec('RESET ROLE');

    // Its only call failed, so it would get a second try today; it is a customer now: never.
    assert.equal(await claimAt(tx, '2026-12-01T15:00:00Z'), null);
  }));

test('line refusals pause the campaign on the second DAILY one, once, and a call that rang resets the count', () =>
  fixture(async (tx) => {
    await tx.exec(READY);
    await as(tx); // the runner (service role)
    const refused = async (kind) =>
      (await tx.query('SELECT record_us_line_result($1) AS outcome', [kind])).rows[0].outcome;
    // A batch of 5 dispatched together, all refused by the daily profile limit (12-02): only
    // the second pauses and alerts.
    const results = [];
    for (let i = 0; i < 5; i++) results.push(await refused('daily'));
    assert.deepEqual(results, ['ok', 'paused', 'ok', 'ok', 'ok']);
    let runtime = (await tx.query('SELECT paused, consecutive_403 FROM us_dialer_runtime')).rows[0];
    assert.deepEqual(runtime, { paused: true, consecutive_403: 5 });
    // A call that rang resets the count; the pause stays until Iniciar.
    assert.equal(await refused(''), 'ok');
    runtime = (await tx.query('SELECT paused, consecutive_403 FROM us_dialer_runtime')).rows[0];
    assert.deepEqual(runtime, { paused: true, consecutive_403: 0 });
    // Only the runner may count.
    await as(tx, ADMIN);
    await denied(tx, "SELECT record_us_line_result('daily')", [], /permission denied/);
  }));

// 12-03: 61 leads lost a try to channel 403s that never rang. The runner gives them back.
test('a refused call is given back: the lead is fresh again and the dial is returned', () =>
  fixture(async (tx, campaign) => {
    await tx.exec(READY);
    await lead(tx, campaign, 1, '+13055550101', 'America/New_York');
    await lead(tx, campaign, 2, '+13055550102', 'America/New_York');
    // Lead 1 hung up Monday (a voicemail would never be redialed, owner 2026-12-04); lead 2 was
    // never called before.
    await tx.query(
      `INSERT INTO us_calls(lead_id,campaign_id,staff_id,phone,provider_agent_id,state,outcome,conversation_id,created_at)
       VALUES($1,$2,'agent-2','+13055550101','us_agent','completed','HUNG_UP','conv_1','2026-11-30T15:00:00Z')`,
      [id(501), campaign]
    );
    await tx.query("UPDATE us_leads SET last_call_at='2026-11-30T15:00:00Z' WHERE id=$1", [id(501)]);
    await tx.query("UPDATE us_dialer_runtime SET checked_at='2026-12-01', dialed_today=0");
    // Tuesday's claims, each refused by Telnyx at dial time (failed, no conversation).
    const refusedAt = async (at) => {
      await as(tx);
      const claim = (await tx.query('SELECT claim_us_call($1) AS c', [at])).rows[0].c;
      await tx.exec('RESET ROLE');
      await tx.query(
        "UPDATE us_calls SET state='failed', created_at=$2, error='dial failed with 403 Connection channel limit exceeded D3 (SIP 403)' WHERE id=$1",
        [claim.call.id, at]
      );
      return claim;
    };
    const claims = [
      await refusedAt('2026-12-01T15:00:00Z'), // 10:00 New York: the fresh lead 2
      await refusedAt('2026-12-01T17:30:00Z'), // 12:30 New York pickup strip: lead 1's retry
    ];
    assert.deepEqual(claims.map((c) => c.lead.id), [id(502), id(501)]);
    await as(tx);
    for (const claim of claims)
      assert.equal((await tx.query('SELECT us_give_back_refused_call($1) AS ok', [claim.call.id])).rows[0].ok, true);
    await tx.exec('RESET ROLE');
    const leads = (await tx.query('SELECT id, last_call_at FROM us_leads WHERE id IN ($1,$2) ORDER BY id', [id(501), id(502)])).rows;
    assert.equal(leads[0].last_call_at.toISOString(), '2026-11-30T15:00:00.000Z', 'back to its last real call');
    assert.equal(leads[1].last_call_at, null, 'never really called: fresh again');
    assert.equal((await tx.query('SELECT count(*)::int n FROM us_calls')).rows[0].n, 1, 'only the real call is left');
    assert.equal((await tx.query('SELECT dialed_today FROM us_dialer_runtime')).rows[0].dialed_today, 0, 'both dials returned');
    // A call that reached a conversation is never given back.
    await as(tx);
    const real = (await tx.query("SELECT id FROM us_calls WHERE conversation_id='conv_1'")).rows[0].id;
    assert.equal((await tx.query('SELECT us_give_back_refused_call($1) AS ok', [real])).rows[0].ok, false);
    // Only the runner may give back.
    await as(tx, ADMIN);
    await denied(tx, 'SELECT us_give_back_refused_call($1)', [real], /permission denied/);
  }));

// Owner 2026-12-02: a 403 CHANNEL limit never pauses — it asks for a 30 s backoff instead.
test('a channel-limit 403 never counts and never pauses; it returns wait', () =>
  fixture(async (tx) => {
    await tx.exec(READY);
    await as(tx);
    const refused = async (kind) =>
      (await tx.query('SELECT record_us_line_result($1) AS outcome', [kind])).rows[0].outcome;
    for (let i = 0; i < 5; i++) assert.equal(await refused('channel'), 'wait');
    const runtime = (await tx.query('SELECT paused, consecutive_403 FROM us_dialer_runtime')).rows[0];
    assert.deepEqual(runtime, { paused: false, consecutive_403: 0 }, 'channel refusals never touch the streak');
    // An unknown line error resets the streak without pausing or waiting.
    assert.equal(await refused(''), 'ok');
  }));
