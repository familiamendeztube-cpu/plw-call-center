// The outreach rollbacks (scripts/sql/outreach_*_rollback*.sql) on the real migrations: each removes only
// what its migration added, keeps the data, and the optional second steps return the outreach schema
// exactly to the earlier state. Replayed with LF line endings (stripCr), because the rollback files are
// LF while a Windows checkout of the n8n baseline is CRLF.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createTestDatabase } from './testDatabase.mjs';
import { seedOutreachFixtures } from './outreachFixtures.mjs';
import { diffFingerprints, fingerprintOf, localFingerprint } from '../outreach-drift-check.mjs';

const sql = (name) => readFileSync(new URL(`../sql/${name}`, import.meta.url), 'utf8');
const DATA = `SELECT (SELECT count(*) FROM email_outreach.suppressions) AS suppressions,
  (SELECT count(*) FROM email_outreach.leads) AS leads, (SELECT count(*) FROM email_outreach.contacts) AS contacts,
  (SELECT count(*) FROM email_outreach.consent_evidence) AS evidence,
  (SELECT string_agg(id || status || approved_for_outreach, ',' ORDER BY id) FROM email_outreach.leads) AS lead_states`;
const B2B_OBJECTS = /policy_checks|import_batch|phone_suppressions|append_only|import_batches_guard|admin_events_action_check/;

const FUNNEL_DATA = `SELECT (SELECT count(*) FROM email_outreach.replies) AS replies,
  (SELECT count(*) FROM email_outreach.funnel_events) AS decisions, (SELECT count(*) FROM public.prospects) AS customers`;

test('the no-catch-all rollback returns to the runs-of-25 state exactly and keeps every record', async () => {
  const runs25 = await localFingerprint('runs25', { stripCr: true });
  const db = await createTestDatabase({ stripCr: true });
  try {
    await seedOutreachFixtures(db);
    const before = (await db.query(DATA)).rows[0];
    await db.exec(sql('outreach_no_catch_all_rollback.sql'));
    assert.deepEqual(diffFingerprints(runs25, await fingerprintOf(db)), [], 'back to the runs-of-25 state exactly');
    assert.deepEqual((await db.query(DATA)).rows[0], before, 'records are untouched');
  } finally {
    await db.close();
  }
});

test('the runs-of-25 rollback returns to the free-mail state exactly and keeps every record', async () => {
  const freemail = await localFingerprint('freemail', { stripCr: true });
  const db = await createTestDatabase({ stripCr: true });
  try {
    await seedOutreachFixtures(db);
    const before = (await db.query(DATA)).rows[0];
    await db.exec(sql('outreach_no_catch_all_rollback.sql'));
    await db.exec(sql('outreach_runs_of_25_rollback.sql'));
    assert.deepEqual(diffFingerprints(freemail, await fingerprintOf(db)), [], 'back to the free-mail state exactly');
    assert.deepEqual((await db.query(DATA)).rows[0], before, 'records are untouched');
  } finally {
    await db.close();
  }
});

test('the free-mail openings rollback returns to the wider-rule state exactly and keeps every record', async () => {
  const widerrule = await localFingerprint('widerrule', { stripCr: true });
  const db = await createTestDatabase({ stripCr: true });
  try {
    await seedOutreachFixtures(db);
    const before = (await db.query(DATA)).rows[0];
    await db.exec(sql('outreach_no_catch_all_rollback.sql'));
    await db.exec(sql('outreach_runs_of_25_rollback.sql'));
    await db.exec(sql('outreach_free_mail_openings_rollback.sql'));
    assert.deepEqual(diffFingerprints(widerrule, await fingerprintOf(db)), [], 'back to the wider-rule state exactly');
    assert.deepEqual((await db.query(DATA)).rows[0], before, 'records are untouched');
  } finally {
    await db.close();
  }
});

test('the wider email rule rollback returns to the automatic batch state exactly and keeps every record', async () => {
  const autobatch = await localFingerprint('autobatch', { stripCr: true });
  const db = await createTestDatabase({ stripCr: true });
  try {
    await seedOutreachFixtures(db);
    const before = (await db.query(DATA)).rows[0];
    await db.exec(sql('outreach_no_catch_all_rollback.sql'));
    await db.exec(sql('outreach_runs_of_25_rollback.sql'));
    await db.exec(sql('outreach_free_mail_openings_rollback.sql'));
    await db.exec(sql('outreach_wider_email_rule_rollback.sql'));
    assert.deepEqual(diffFingerprints(autobatch, await fingerprintOf(db)), [], 'back to the automatic batch state exactly');
    assert.deepEqual((await db.query(DATA)).rows[0], before, 'records are untouched');
  } finally {
    await db.close();
  }
});

test('the automatic batch rollback returns to the discovery state exactly and keeps every batch', async () => {
  const discovery = await localFingerprint('discovery', { stripCr: true });
  const db = await createTestDatabase({ stripCr: true });
  try {
    await seedOutreachFixtures(db);
    await db.query(`INSERT INTO email_outreach.import_batches (campaign_id, created_by, expires_at, notes)
      VALUES ('3ca4788a-d636-477d-af93-c67ae4425700', 'system:auto_batch', now() + interval '50 minutes', 'Automatic batch kept')`);
    const before = (await db.query(DATA)).rows[0];
    await db.exec(sql('outreach_no_catch_all_rollback.sql'));
    await db.exec(sql('outreach_runs_of_25_rollback.sql'));
    await db.exec(sql('outreach_free_mail_openings_rollback.sql'));
    await db.exec(sql('outreach_wider_email_rule_rollback.sql'));
    await db.exec(sql('outreach_auto_batch_rollback.sql'));
    assert.deepEqual(diffFingerprints(discovery, await fingerprintOf(db)), [], 'back to the discovery state exactly');
    assert.deepEqual((await db.query(DATA)).rows[0], before, 'records are untouched');
    const [{ n }] = (await db.query(`SELECT count(*)::int AS n FROM email_outreach.import_batches WHERE created_by = 'system:auto_batch'`)).rows;
    assert.equal(n, 1, 'the batch history is kept');
  } finally {
    await db.close();
  }
});

test('the discovery sources rollback returns to the reply hand-off state exactly and keeps Instantly-sourced leads', async () => {
  const handoff = await localFingerprint('handoff', { stripCr: true });
  const db = await createTestDatabase({ stripCr: true });
  try {
    await seedOutreachFixtures(db);
    await db.query(`SELECT public.plw_outreach_store_lead($1::jsonb)`, [JSON.stringify({ google_place_id: 'fixture-rb-ilbs',
      business_name: 'Fixture Rollback Plumbing', domain: 'fixture-rb.test', country: 'US', source: 'instantly_local_search',
      discovery: { source: 'instantly_local_search', instantly_business_id: 'x1' }, contacts: [] })]);
    const before = (await db.query(DATA)).rows[0];
    await db.exec(sql('outreach_no_catch_all_rollback.sql'));
    await db.exec(sql('outreach_runs_of_25_rollback.sql'));
    await db.exec(sql('outreach_free_mail_openings_rollback.sql'));
    await db.exec(sql('outreach_wider_email_rule_rollback.sql'));
    await db.exec(sql('outreach_auto_batch_rollback.sql'));
    await db.exec(sql('outreach_discovery_sources_rollback.sql'));
    assert.deepEqual(diffFingerprints(handoff, await fingerprintOf(db)), [], 'back to the reply hand-off state exactly');
    assert.deepEqual((await db.query(DATA)).rows[0], before, 'records are untouched');
    const [kept] = (await db.query(`SELECT source, ai_analysis->'discovery'->>'instantly_business_id' AS id FROM email_outreach.leads
      WHERE google_place_id = 'fixture-rb-ilbs'`)).rows;
    assert.deepEqual(kept, { source: 'instantly_local_search', id: 'x1' }, 'an Instantly-sourced lead keeps its source');
    const [{ r }] = (await db.query(`SELECT public.plw_outreach_check_leads(ARRAY['fixture-rb-ilbs']) AS r`)).rows;
    assert.deepEqual(r, { status: 'success', existing_place_ids: ['fixture-rb-ilbs'] }, 'the previous duplicate check');
  } finally {
    await db.close();
  }
});

test('the reply hand-off rollback returns to the no-policy-gate state and keeps replies, even demo requests', async () => {
  const nogate = await localFingerprint('nogate', { stripCr: true });
  const db = await createTestDatabase({ stripCr: true });
  try {
    await seedOutreachFixtures(db);
    await db.query(`SELECT public.plw_outreach_record_reply('someone@elsewhere.test', '3ca4788a-d636-477d-af93-c67ae4425700',
      now() - interval '1 minute', 'Re: Quick question', 'Demo', NULL, 'demo')`);
    const before = [(await db.query(DATA)).rows[0], (await db.query(FUNNEL_DATA)).rows[0]];
    await db.exec(sql('outreach_no_catch_all_rollback.sql'));
    await db.exec(sql('outreach_runs_of_25_rollback.sql'));
    await db.exec(sql('outreach_free_mail_openings_rollback.sql'));
    await db.exec(sql('outreach_wider_email_rule_rollback.sql'));
    await db.exec(sql('outreach_auto_batch_rollback.sql'));
    await db.exec(sql('outreach_discovery_sources_rollback.sql'));
    await db.exec(sql('outreach_reply_handoff_rollback.sql'));
    const left = diffFingerprints(nogate, await fingerprintOf(db));
    assert.ok(left.length > 0 && left.every((line) => /replies_signal_check/.test(line)),
      `only the signal check differs while a demo reply exists (NOT VALID): ${left.join(' | ')}`);
    assert.deepEqual([(await db.query(DATA)).rows[0], (await db.query(FUNNEL_DATA)).rows[0]], before, 'records are untouched');
    await assert.rejects(db.query(`SELECT public.plw_outreach_record_reply('b@elsewhere.test', '3ca4788a-d636-477d-af93-c67ae4425700',
      now(), 's', 'Demo', NULL, 'demo')`), /replies_signal_check/, 'new rows follow the old check');
  } finally {
    await db.close();
  }
});

test('the no-policy-gate rollback returns eligibility to the opening facts state exactly and keeps every record', async () => {
  const facts = await localFingerprint('facts', { stripCr: true });
  const db = await createTestDatabase({ stripCr: true });
  try {
    await seedOutreachFixtures(db);
    const before = (await db.query(DATA)).rows[0];
    await db.exec(sql('outreach_no_catch_all_rollback.sql'));
    await db.exec(sql('outreach_runs_of_25_rollback.sql'));
    await db.exec(sql('outreach_free_mail_openings_rollback.sql'));
    await db.exec(sql('outreach_wider_email_rule_rollback.sql'));
    await db.exec(sql('outreach_auto_batch_rollback.sql'));
    await db.exec(sql('outreach_discovery_sources_rollback.sql'));
    await db.exec(sql('outreach_reply_handoff_rollback.sql'));
    await db.exec(sql('outreach_no_policy_gate_rollback.sql'));
    assert.deepEqual(diffFingerprints(facts, await fingerprintOf(db)), [], 'back to the opening facts state exactly');
    assert.deepEqual((await db.query(DATA)).rows[0], before, 'records are untouched');
  } finally {
    await db.close();
  }
});

test('the opening facts rollback returns the lead list to the funnel state exactly and keeps every record', async () => {
  const funnel = await localFingerprint('funnel', { stripCr: true });
  const db = await createTestDatabase({ stripCr: true });
  try {
    await seedOutreachFixtures(db);
    const before = (await db.query(DATA)).rows[0];
    await db.exec(sql('outreach_no_catch_all_rollback.sql'));
    await db.exec(sql('outreach_runs_of_25_rollback.sql'));
    await db.exec(sql('outreach_free_mail_openings_rollback.sql'));
    await db.exec(sql('outreach_wider_email_rule_rollback.sql'));
    await db.exec(sql('outreach_auto_batch_rollback.sql'));
    await db.exec(sql('outreach_discovery_sources_rollback.sql'));
    await db.exec(sql('outreach_reply_handoff_rollback.sql'));
    await db.exec(sql('outreach_no_policy_gate_rollback.sql'));
    await db.exec(sql('outreach_opening_facts_rollback.sql'));
    assert.deepEqual(diffFingerprints(funnel, await fingerprintOf(db)), [], 'back to the funnel state exactly');
    assert.deepEqual((await db.query(DATA)).rows[0], before, 'records are untouched');
  } finally {
    await db.close();
  }
});

test('the funnel rollback removes only its functions; replies, decisions and call-center customers are kept', async () => {
  const reply = await localFingerprint('reply', { stripCr: true });
  const db = await createTestDatabase({ stripCr: true });
  try {
    await seedOutreachFixtures(db);
    await db.query(`SELECT public.plw_outreach_record_reply('owner@fixture-roofing.test', '3ca4788a-d636-477d-af93-c67ae4425700', now(),
      'Re: Quick question', 'Call me.', NULL, 'reply')`);
    await db.query(`INSERT INTO email_outreach.funnel_events (contact_id, stage, notes, decided_by)
                    SELECT contact_id, 'interested', 'Asked for the price.', 'admin-1' FROM email_outreach.replies`);
    await db.query(`INSERT INTO email_outreach.admin_events (actor_id, action, outcome) VALUES ('admin-1', 'funnel.stage', 'success')`);
    const before = [(await db.query(DATA)).rows[0], (await db.query(FUNNEL_DATA)).rows[0]];
    await db.exec(sql('outreach_no_catch_all_rollback.sql'));
    await db.exec(sql('outreach_runs_of_25_rollback.sql'));
    await db.exec(sql('outreach_free_mail_openings_rollback.sql'));
    await db.exec(sql('outreach_wider_email_rule_rollback.sql'));
    await db.exec(sql('outreach_auto_batch_rollback.sql'));
    await db.exec(sql('outreach_discovery_sources_rollback.sql'));
    await db.exec(sql('outreach_reply_handoff_rollback.sql'));
    await db.exec(sql('outreach_no_policy_gate_rollback.sql'));
    await db.exec(sql('outreach_opening_facts_rollback.sql'));
    await db.exec(sql('outreach_funnel_rollback.sql'));
    const left = diffFingerprints(reply, await fingerprintOf(db));
    assert.ok(left.length > 0 && left.every((line) => /replies|funnel_events|admin_events_action_check/.test(line)),
      `only the kept tables and the widened audit check differ:\n${left.join('\n')}`);
    assert.deepEqual([(await db.query(DATA)).rows[0], (await db.query(FUNNEL_DATA)).rows[0]], before, 'records are untouched');

    await db.exec(sql('outreach_funnel_rollback_drop_tables.sql'));
    const after = diffFingerprints(reply, await fingerprintOf(db));
    assert.ok(after.length > 0 && after.every((line) => /admin_events_action_check/.test(line)),
      `only the widened audit check is left:\n${after.join('\n')}`);
    assert.deepEqual((await db.query(DATA)).rows[0], before[0]);
  } finally {
    await db.close();
  }
});

test('the reply opt-out rollback removes only its function and keeps the suppressions', async () => {
  const b2b = await localFingerprint('b2b', { stripCr: true });
  const db = await createTestDatabase({ stripCr: true });
  try {
    await seedOutreachFixtures(db);
    await db.query(`SELECT public.plw_outreach_record_reply_optout('owner@fixture-rollback.test', '3ca4788a-d636-477d-af93-c67ae4425700', now())`);
    const before = (await db.query(DATA)).rows[0];
    await db.exec(sql('outreach_no_catch_all_rollback.sql'));
    await db.exec(sql('outreach_runs_of_25_rollback.sql'));
    await db.exec(sql('outreach_free_mail_openings_rollback.sql'));
    await db.exec(sql('outreach_wider_email_rule_rollback.sql'));
    await db.exec(sql('outreach_auto_batch_rollback.sql'));
    await db.exec(sql('outreach_discovery_sources_rollback.sql'));
    await db.exec(sql('outreach_reply_handoff_rollback.sql'));
    await db.exec(sql('outreach_no_policy_gate_rollback.sql'));
    await db.exec(sql('outreach_opening_facts_rollback.sql'));
    await db.exec(sql('outreach_funnel_rollback.sql'));
    await db.exec(sql('outreach_funnel_rollback_drop_tables.sql'));
    await db.exec(sql('outreach_reply_optout_rollback.sql'));
    // The funnel's widened audit check stays (audit rows may use it), as after the B2B rollback.
    const left = diffFingerprints(b2b, await fingerprintOf(db));
    assert.ok(left.every((line) => /admin_events_action_check/.test(line)), `back to the B2B state:\n${left.join('\n')}`);
    assert.deepEqual((await db.query(DATA)).rows[0], before, 'the recorded opt-out is kept');
  } finally {
    await db.close();
  }
});

test('the B2B rollback restores the consent-only rules and keeps every record and decision', async () => {
  const recovery = await localFingerprint('recovery', { stripCr: true });
  const db = await createTestDatabase({ stripCr: true });
  try {
    await seedOutreachFixtures(db);
    await db.query(`UPDATE email_outreach.policy_checks SET status = 'verified', decided_by = 'admin-1',
      decided_at = now(), evidence_reference = 'Fixture review' WHERE key = 'requirement:instantly_policy'`);
    await db.query(`INSERT INTO email_outreach.phone_suppressions (phone, reason, source) VALUES ('8135550100', 'Asked not to be called', 'fixture')`);
    await db.query(`INSERT INTO email_outreach.admin_events (actor_id, action, outcome) VALUES ('admin-1', 'policy.decide', 'success')`);
    const before = (await db.query(DATA)).rows[0];

    await db.exec(sql('outreach_no_catch_all_rollback.sql'));
    await db.exec(sql('outreach_runs_of_25_rollback.sql'));
    await db.exec(sql('outreach_free_mail_openings_rollback.sql'));
    await db.exec(sql('outreach_wider_email_rule_rollback.sql'));
    await db.exec(sql('outreach_auto_batch_rollback.sql'));
    await db.exec(sql('outreach_discovery_sources_rollback.sql'));
    await db.exec(sql('outreach_reply_handoff_rollback.sql'));
    await db.exec(sql('outreach_no_policy_gate_rollback.sql'));
    await db.exec(sql('outreach_opening_facts_rollback.sql'));
    await db.exec(sql('outreach_funnel_rollback.sql'));
    await db.exec(sql('outreach_funnel_rollback_drop_tables.sql'));
    await db.exec(sql('outreach_reply_optout_rollback.sql'));
    await db.exec(sql('outreach_b2b_rollback.sql'));
    const left = diffFingerprints(recovery, await fingerprintOf(db));
    assert.ok(left.length > 0 && left.every((line) => B2B_OBJECTS.test(line)),
      `only the kept tables and the widened audit check differ:\n${left.join('\n')}`);
    assert.deepEqual((await db.query(DATA)).rows[0], before, 'records are untouched');
    assert.equal((await db.query(`SELECT count(*)::int AS n FROM email_outreach.policy_checks WHERE status = 'verified'`)).rows[0].n, 1,
      'decisions are kept');

    await db.exec(sql('outreach_b2b_rollback_drop_tables.sql'));
    const after = diffFingerprints(recovery, await fingerprintOf(db));
    assert.ok(after.length > 0 && after.every((line) => /admin_events_action_check/.test(line)),
      `only the widened audit check is left:\n${after.join('\n')}`);
    assert.deepEqual((await db.query(DATA)).rows[0], before);
  } finally {
    await db.close();
  }
});

test('the full rollback (reply opt-outs, B2B, then the admin module) removes only the additions and keeps every record', async () => {
  const baseline = await localFingerprint('baseline', { stripCr: true });
  const db = await createTestDatabase({ stripCr: true });
  try {
    await seedOutreachFixtures(db);
    await db.query(`INSERT INTO email_outreach.admin_events (actor_id, action, target_id, outcome, detail)
                    VALUES ('admin-1', 'lead.approve', gen_random_uuid(), 'rejected', '{"code":"consent_required"}')`);
    const before = (await db.query(DATA)).rows[0];

    await db.exec(sql('outreach_no_catch_all_rollback.sql'));
    await db.exec(sql('outreach_runs_of_25_rollback.sql'));
    await db.exec(sql('outreach_free_mail_openings_rollback.sql'));
    await db.exec(sql('outreach_wider_email_rule_rollback.sql'));
    await db.exec(sql('outreach_auto_batch_rollback.sql'));
    await db.exec(sql('outreach_discovery_sources_rollback.sql'));
    await db.exec(sql('outreach_reply_handoff_rollback.sql'));
    await db.exec(sql('outreach_no_policy_gate_rollback.sql'));
    await db.exec(sql('outreach_opening_facts_rollback.sql'));
    await db.exec(sql('outreach_funnel_rollback.sql'));
    await db.exec(sql('outreach_funnel_rollback_drop_tables.sql'));
    await db.exec(sql('outreach_reply_optout_rollback.sql'));
    await db.exec(sql('outreach_b2b_rollback.sql'));
    await db.exec(sql('outreach_b2b_rollback_drop_tables.sql'));
    await db.exec(sql('outreach_admin_rollback.sql'));
    const { rows: left } = await db.query(`SELECT proname FROM pg_proc WHERE proname LIKE 'plw\\_outreach\\_admin\\_%'`);
    assert.deepEqual(left, [], 'no admin wrapper is left');
    assert.deepEqual((await db.query(DATA)).rows[0], before, 'suppressions, leads, contacts and consent are untouched');
    assert.equal((await db.query('SELECT count(*)::int AS n FROM email_outreach.admin_events')).rows[0].n, 1, 'audit history kept');
    const kept = diffFingerprints(baseline, await fingerprintOf(db));
    assert.ok(kept.length > 0 && kept.every((line) => /admin_events/.test(line)), `only the audit table differs:\n${kept.join('\n')}`);

    await db.exec(sql('outreach_admin_rollback_drop_audit.sql'));
    assert.deepEqual(diffFingerprints(baseline, await fingerprintOf(db)), [], 'back to the live baseline exactly');
    assert.deepEqual((await db.query(DATA)).rows[0], before);
  } finally {
    await db.close();
  }
});
