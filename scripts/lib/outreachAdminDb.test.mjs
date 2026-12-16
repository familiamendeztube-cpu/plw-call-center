// Outreach Manager database rules, on the real migrations (PGlite). PGlite has a single connection,
// so the "repeat" tests here run one request after another; true simultaneous requests are tested
// against a real PostgreSQL by scripts/outreach-concurrency.mjs (npm run test:concurrency).
// Every fixture is fictional; nothing reaches Instantly or sends email.
import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { createTestDatabase } from './testDatabase.mjs';
import { seedOutreachFixtures, inTransaction, GATEWAY_KEY, ADMIN, AGENT, F } from './outreachFixtures.mjs';

let db;

before(async () => {
  db = await createTestDatabase();
  await seedOutreachFixtures(db);
});

after(async () => {
  await db?.close();
});

const inTx = (work) => inTransaction(db, work);

async function fails(promise, pattern) {
  await assert.rejects(promise, pattern);
}

const approve = (leadId, contactId, notes = 'Checked website, consent form on file.') => [
  'SELECT public.plw_outreach_admin_approve_lead($1, $2, $3) AS r',
  [leadId, contactId, notes],
];
const recordConsent = (contactId, { at = '2026-12-01T15:00:00Z', channel = 'phone_call' } = {}) => [
  'SELECT public.plw_outreach_admin_record_consent($1, $2, $3, $4, $5) AS r',
  [contactId, channel, 'Owner agreed on the phone to receive PLW marketing emails.', 'Call recording 2026-12-01 #A17', at],
];
const review = (reviewId, decision, opening, { notes = 'Opening matches the business website.', checks = [true, true, true] } = {}) => [
  'SELECT public.plw_outreach_admin_review_content($1, $2, $3, $4, $5, $6, $7) AS r',
  [reviewId, decision, notes, opening, ...checks],
];
const reconcile = (reviewId, leadId, verified) => [
  'SELECT public.plw_outreach_admin_reconcile_import($1, $2, $3, $4, $5, $6, $7) AS r',
  [reviewId, leadId, verified.leadId, verified.campaignId, verified.email, verified.reviewId, verified.opening],
];

// --- Who may call --------------------------------------------------------------------------------

test('an administrator with the gateway key can read the overview', async () => {
  await inTx(async ({ admin }) => {
    const [{ r }] = await admin('SELECT public.plw_outreach_admin_overview() AS r');
    assert.equal(typeof r.businesses, 'number');
  });
});

test('a signed-in administrator calling directly (no gateway key) is refused', async () => {
  await inTx(async ({ admin }) => {
    await fails(admin('SELECT public.plw_outreach_admin_overview()', [], { gateway: null }), /not_authorized/);
    await fails(admin(...approve(F.leadReady, F.contactReady), { gateway: null }), /not_authorized/);
  });
});

test('a wrong gateway key is refused', async () => {
  await inTx(async ({ admin }) => {
    await fails(admin('SELECT public.plw_outreach_admin_overview()', [], { gateway: 'x'.repeat(64) }), /not_authorized/);
  });
});

// Every wrapper with arguments it would accept, so a refusal can only come from the gateway or login check.
const EVERY_WRAPPER = [
  ['SELECT public.plw_outreach_admin_overview()', []],
  ['SELECT public.plw_outreach_admin_list_leads()', []],
  ['SELECT public.plw_outreach_admin_lead_detail($1)', [F.leadReady]],
  ['SELECT public.plw_outreach_admin_list_contacts()', []],
  ['SELECT public.plw_outreach_admin_list_content()', []],
  ['SELECT public.plw_outreach_admin_get_review($1)', [F.OTHER_UUID]],
  ['SELECT public.plw_outreach_admin_list_suppressions()', []],
  ['SELECT public.plw_outreach_admin_audit()', []],
  ['SELECT public.plw_outreach_admin_mark_for_reconciliation($1,$2,$3,$4,$5)',
    [F.OTHER_UUID, F.OTHER_UUID, '203', 'Execution stopped.', true]],
  approve(F.leadReady, F.contactReady),
  recordConsent(F.contactNoConsent),
  ['SELECT public.plw_outreach_admin_revoke_consent($1, $2)', [F.contactReady, 'Asked us to stop emailing.']],
  review(F.OTHER_UUID, 'approved', F.READY_OPENING),
  reconcile(F.OTHER_UUID, F.INSTANTLY_LEAD, {
    leadId: F.INSTANTLY_LEAD, campaignId: F.CAMPAIGN, email: 'owner@fixture-roofing.test', reviewId: F.OTHER_UUID, opening: 'x',
  }),
  ['SELECT public.plw_outreach_admin_policy_checks()', []],
  ['SELECT public.plw_outreach_admin_decide_policy($1,$2,$3,$4)',
    ['requirement:instantly_policy', 'verified', 'Instantly AUP read 2026-12-15', 'Cold B2B allowed with opt-out.']],
  ['SELECT public.plw_outreach_admin_run_qualification()', []],
  ['SELECT public.plw_outreach_admin_list_batches()', []],
  ['SELECT public.plw_outreach_admin_create_import_batch($1,$2,$3)', [[F.OTHER_UUID], 4, 'First small batch.']],
  ['SELECT public.plw_outreach_admin_revoke_import_batch($1,$2)', [F.OTHER_UUID, 'Paused for a check.']],
  ['SELECT public.plw_outreach_admin_record_do_not_call($1,$2)', [F.leadReady, 'Asked not to be called.']],
  ['SELECT public.plw_outreach_admin_list_funnel()', []],
  ['SELECT public.plw_outreach_admin_set_funnel_stage($1,$2,$3)', [F.contactReady, 'interested', 'Asked for the price.']],
  ['SELECT public.plw_outreach_admin_create_callback($1,$2,NULL,$3)', [F.contactReady, new Date(Date.now() + 86400000).toISOString(), 'Agreed to a call.']],
];
const gatewayHeader = (value) => JSON.stringify({ 'x-plw-outreach-gateway': value });
const BAD_GATEWAY = {
  'request.headers not set': '',
  'no gateway header': '{}',
  'empty key': gatewayHeader(''),
  'blank key': gatewayHeader('    '),
  'null key': gatewayHeader(null),
  'numeric key': gatewayHeader(12345),
  'wrong key of the same length': gatewayHeader(`g${GATEWAY_KEY.slice(1)}`),
  'key in upper case': gatewayHeader(GATEWAY_KEY.toUpperCase()),
  'key with a trailing space': gatewayHeader(`${GATEWAY_KEY} `),
  'key missing its last character': gatewayHeader(GATEWAY_KEY.slice(0, -1)),
  'key sent twice': gatewayHeader(GATEWAY_KEY.repeat(2)),
  'key over 256 characters': gatewayHeader(GATEWAY_KEY.padEnd(300, 'f')),
  'the stored hash sent as the key': gatewayHeader(createHash('sha256').update(GATEWAY_KEY).digest('hex')),
  'header name in another case': JSON.stringify({ 'X-PLW-Outreach-Gateway': GATEWAY_KEY }),
  'key under another header name': JSON.stringify({ 'x-plw-outreach-key': GATEWAY_KEY }),
  'headers as an array': JSON.stringify([GATEWAY_KEY]),
  'malformed headers JSON': '{"x-plw-outreach-gateway":',
};
const sideEffects = (asPostgres) =>
  asPostgres(`SELECT (SELECT count(*) FROM email_outreach.admin_events) AS events,
    (SELECT count(*) FROM email_outreach.lead_approvals) AS approvals,
    (SELECT count(*) FROM email_outreach.consent_evidence) AS evidence,
    (SELECT count(*) FROM email_outreach.suppressions) AS suppressions,
    (SELECT count(*) FROM email_outreach.phone_suppressions) AS phone_suppressions,
    (SELECT count(*) FROM email_outreach.import_batches) AS batches,
    (SELECT count(*) FROM email_outreach.funnel_events) AS funnel,
    (SELECT count(*) FROM public.followups) AS followups,
    (SELECT string_agg(key || status, ',' ORDER BY key) FROM email_outreach.policy_checks) AS policies,
    (SELECT string_agg(id || status || approved_for_outreach, ',' ORDER BY id) FROM email_outreach.leads) AS leads,
    (SELECT string_agg(id || consent_status, ',' ORDER BY id) FROM email_outreach.contacts) AS contacts`);

test('every wrapper fails closed for a missing, empty, malformed or wrong gateway key, and writes nothing', async () => {
  const { rows } = await db.query(`SELECT proname FROM pg_proc WHERE pronamespace = 'public'::regnamespace AND proname LIKE 'plw\\_outreach\\_admin\\_%'`);
  const covered = EVERY_WRAPPER.map(([sql]) => sql.match(/plw_outreach_admin_\w+/)[0]).sort();
  assert.deepEqual(covered, rows.map((r) => r.proname).sort(), 'the matrix covers every admin wrapper');

  await inTx(async ({ admin, call, asPostgres }) => {
    const before = await sideEffects(asPostgres);
    // The guard runs before anything else in every wrapper, so each refusal must be not_authorized
    // (or, for unparseable headers, the JSON cast error inside the guard), never a business answer.
    await admin(...EVERY_WRAPPER[0]);
    for (const [label, headers] of Object.entries(BAD_GATEWAY)) {
      for (const [sql, params] of EVERY_WRAPPER) {
        await assert.rejects(admin(sql, params, { headers }), /not_authorized|invalid input syntax for type json/, `${label}: ${sql}`);
      }
    }
    for (const [sql, params] of EVERY_WRAPPER) {
      await assert.rejects(call(null, sql, params), /permission denied/, `anon with the right key: ${sql}`);
      await assert.rejects(call(AGENT, sql, params), /not_authorized/, `agent with the right key: ${sql}`);
    }
    assert.deepEqual(await sideEffects(asPostgres), before);
  });
});

test('a missing or malformed gateway hash in Vault refuses even the right key', async () => {
  const right = createHash('sha256').update(GATEWAY_KEY).digest('hex');
  for (const stored of [null, '', '   ', 'not-a-hash', right.slice(0, 63), right.toUpperCase(), `${right} `]) {
    await inTx(async ({ admin, asPostgres }) => {
      await asPostgres(`DELETE FROM vault.secrets WHERE name = 'outreach_admin_gateway_sha256'`);
      if (stored !== null) await asPostgres(`SELECT vault.create_secret($1, 'outreach_admin_gateway_sha256', '')`, [stored]);
      for (const [sql, params] of EVERY_WRAPPER) {
        await assert.rejects(admin(sql, params), /outreach_gateway_not_configured/, `${JSON.stringify(stored)}: ${sql}`);
      }
    });
  }
});

test('every way an administrator session ends is refused', async () => {
  const ended = {
    'signed out (session deleted)': [`DELETE FROM auth.sessions WHERE id = $1`, [ADMIN.sessionId]],
    'past its hard expiry': [`UPDATE auth.sessions SET not_after = now() - interval '1 minute' WHERE id = $1`, [ADMIN.sessionId]],
    'idle over 12 hours': [`UPDATE auth.sessions SET updated_at = now() - interval '12 hours 1 minute' WHERE id = $1`, [ADMIN.sessionId]],
    'all sessions revoked': [`UPDATE public.staff_profiles SET sessions_revoked_at = now() + interval '1 second' WHERE id = 'admin-1'`, []],
    'staff profile disabled': [`UPDATE public.staff_profiles SET is_enabled = false WHERE id = 'admin-1'`, []],
    'login unlinked from the profile': [`UPDATE public.staff_profiles SET auth_user_id = NULL WHERE id = 'admin-1'`, []],
  };
  for (const [label, [sql, params]] of Object.entries(ended)) {
    await inTx(async ({ admin, asPostgres }) => {
      await asPostgres(sql, params);
      await assert.rejects(admin('SELECT public.plw_outreach_admin_overview()'), /not_authorized/, label);
    });
  }
  const forged = {
    'no session_id claim': { userId: ADMIN.userId },
    "another user's session": { userId: ADMIN.userId, sessionId: AGENT.sessionId },
    'an unknown session': { userId: ADMIN.userId, sessionId: F.OTHER_UUID },
    'an unknown user': { userId: F.OTHER_UUID, sessionId: ADMIN.sessionId },
  };
  for (const [label, person] of Object.entries(forged)) {
    await inTx(async ({ call }) => {
      await assert.rejects(call(person, 'SELECT public.plw_outreach_admin_overview()'), /not_authorized/, label);
    });
  }
});

test('nothing works until the gateway hash is configured in Vault', async () => {
  await inTx(async ({ admin, asPostgres }) => {
    await asPostgres(`DELETE FROM vault.secrets WHERE name = 'outreach_admin_gateway_sha256'`);
    await fails(admin('SELECT public.plw_outreach_admin_overview()'), /outreach_gateway_not_configured/);
  });
});

test('an agent, even with the gateway key, is refused', async () => {
  await inTx(async ({ call }) => {
    await fails(call(AGENT, 'SELECT public.plw_outreach_admin_overview()'), /not_authorized/);
    await fails(call(AGENT, ...approve(F.leadReady, F.contactReady)), /not_authorized/);
  });
});

test('a revoked or expired administrator session is refused', async () => {
  await inTx(async ({ admin, asPostgres }) => {
    await asPostgres(`UPDATE public.staff_profiles SET sessions_revoked_at = now() + interval '1 second' WHERE id = 'admin-1'`);
    await fails(admin('SELECT public.plw_outreach_admin_overview()'), /not_authorized/);
  });
  await inTx(async ({ admin, asPostgres }) => {
    await asPostgres(`UPDATE auth.sessions SET updated_at = now() - interval '13 hours' WHERE id = $1`, [ADMIN.sessionId]);
    await fails(admin('SELECT public.plw_outreach_admin_overview()'), /not_authorized/);
  });
});

test('anon and service_role cannot execute any admin wrapper; the inner functions stay postgres-only', async () => {
  const { rows } = await db.query(`
    SELECT p.proname,
           has_function_privilege('anon', p.oid, 'EXECUTE') AS anon,
           has_function_privilege('service_role', p.oid, 'EXECUTE') AS service,
           has_function_privilege('authenticated', p.oid, 'EXECUTE') AS authenticated,
           p.prosecdef, pg_get_userbyid(p.proowner) AS owner
    FROM pg_proc p WHERE p.pronamespace = 'public'::regnamespace AND p.proname LIKE 'plw\\_outreach\\_admin\\_%'`);
  assert.equal(rows.length, EVERY_WRAPPER.length);
  for (const row of rows) {
    assert.deepEqual([row.proname, row.anon, row.service, row.authenticated, row.prosecdef, row.owner],
      [row.proname, false, false, true, true, 'postgres']);
  }
  const inner = await db.query(`
    SELECT p.proname, array_agg(r.rolname ORDER BY r.rolname) FILTER (WHERE has_function_privilege(r.oid, p.oid, 'EXECUTE')) AS can
    FROM pg_proc p CROSS JOIN pg_roles r
    WHERE p.pronamespace = 'email_outreach'::regnamespace
      AND p.proname IN ('approve_lead', 'record_email_consent', 'revoke_email_consent', 'review_content')
      AND r.rolname IN ('anon', 'authenticated', 'service_role', 'plw_n8n_outreach')
    GROUP BY p.proname`);
  for (const row of inner.rows) assert.equal(row.can, null, `${row.proname} must stay postgres-only`);
  const helpers = await db.query(`
    SELECT p.proname FROM pg_proc p WHERE p.pronamespace = 'email_outreach'::regnamespace
      AND p.proname IN ('admin_actor', 'admin_reject', 'admin_record', 'lead_eligibility', 'review_json')
      AND (has_function_privilege('authenticated', p.oid, 'EXECUTE') OR has_function_privilege('service_role', p.oid, 'EXECUTE'))`);
  assert.deepEqual(helpers.rows, []);
});

test('nobody but postgres can read or change the audit table, and it is append-only', async () => {
  const { rows } = await db.query(`
    SELECT r.rolname FROM pg_roles r
    WHERE r.rolname IN ('anon', 'authenticated', 'service_role')
      AND (has_table_privilege(r.oid, 'email_outreach.admin_events', 'SELECT')
        OR has_table_privilege(r.oid, 'email_outreach.admin_events', 'INSERT')
        OR has_table_privilege(r.oid, 'email_outreach.admin_events', 'DELETE'))`);
  assert.deepEqual(rows, []);
  await inTx(async ({ admin, asPostgres }) => {
    await admin(...approve(F.leadNoConsent, F.contactNoConsent));
    await fails(asPostgres('DELETE FROM email_outreach.admin_events'), /append-only/);
    await fails(asPostgres(`UPDATE email_outreach.admin_events SET outcome = 'success'`), /append-only/);
  });
});

test('service_role still cannot delete suppressions', async () => {
  const { rows } = await db.query(
    `SELECT has_table_privilege('service_role', 'email_outreach.suppressions', 'DELETE') AS can`
  );
  assert.equal(rows[0].can, false);
});

// --- Lead approval -------------------------------------------------------------------------------

test('approval with genuine recorded consent succeeds, records the reviewer and audits it', async () => {
  await inTx(async ({ admin, asPostgres }) => {
    const [{ r: consent }] = await admin(...recordConsent(F.contactReady));
    assert.equal(consent.status, 'success');
    assert.equal(consent.recorded_by, 'admin-1');

    const [{ r }] = await admin(...approve(F.leadReady, F.contactReady));
    assert.equal(r.status, 'success');
    assert.equal(r.reviewed_by, 'admin-1');
    assert.equal(r.sending_enabled, false);

    const [lead] = await asPostgres('SELECT status, approved_for_outreach FROM email_outreach.leads WHERE id = $1', [F.leadReady]);
    assert.deepEqual(lead, { status: 'approved', approved_for_outreach: true });
    const approvals = await asPostgres('SELECT reviewed_by, review_notes FROM email_outreach.lead_approvals WHERE lead_id = $1', [F.leadReady]);
    assert.deepEqual(approvals, [{ reviewed_by: 'admin-1', review_notes: 'Checked website, consent form on file.' }]);
    const events = await asPostgres(`SELECT actor_id, action, outcome FROM email_outreach.admin_events ORDER BY id`);
    assert.deepEqual(events, [
      { actor_id: 'admin-1', action: 'consent.record', outcome: 'success' },
      { actor_id: 'admin-1', action: 'lead.approve', outcome: 'success' },
    ]);
  });
});

test('business qualification no longer needs consent, and records none', async () => {
  await inTx(async ({ admin, asPostgres }) => {
    const [{ r }] = await admin(...approve(F.leadNoConsent, F.contactNoConsent, 'Checked website: active roofing business.'));
    assert.equal(r.status, 'success');
    const [contact] = await asPostgres('SELECT consent_status FROM email_outreach.contacts WHERE id = $1', [F.contactNoConsent]);
    assert.equal(contact.consent_status, 'unknown', 'qualification never writes consent');
    assert.deepEqual(await asPostgres('SELECT id FROM email_outreach.consent_evidence WHERE contact_id = $1', [F.contactNoConsent]), []);
  });
});

test('an opted-out contact cannot be qualified and the refusal is audited', async () => {
  await inTx(async ({ admin, asPostgres }) => {
    await asPostgres(`UPDATE email_outreach.contacts SET consent_status = 'opted_out' WHERE id = $1`, [F.contactNoConsent]);
    const [{ r }] = await admin(...approve(F.leadNoConsent, F.contactNoConsent));
    assert.deepEqual([r.status, r.code], ['rejected', 'contact_not_eligible']);
    const [lead] = await asPostgres('SELECT approved_for_outreach FROM email_outreach.leads WHERE id = $1', [F.leadNoConsent]);
    assert.equal(lead.approved_for_outreach, false);
    const events = await asPostgres(`SELECT action, outcome, detail->>'code' AS code FROM email_outreach.admin_events`);
    assert.deepEqual(events, [{ action: 'lead.approve', outcome: 'rejected', code: 'contact_not_eligible' }]);
  });
});

test('a suppressed contact cannot be approved, even with consent evidence on file', async () => {
  await inTx(async ({ admin, asPostgres }) => {
    const [{ r }] = await admin(...approve(F.leadSuppressed, F.contactSuppressed));
    assert.deepEqual([r.status, r.code], ['rejected', 'contact_suppressed']);
    assert.deepEqual(await asPostgres('SELECT id FROM email_outreach.lead_approvals'), []);
  });
});

test('a contact that belongs to another lead cannot be used to approve a lead', async () => {
  await inTx(async ({ admin }) => {
    await admin(...recordConsent(F.contactReady));
    const [{ r }] = await admin(...approve(F.leadNoConsent, F.contactReady));
    assert.deepEqual([r.status, r.code], ['rejected', 'contact_not_found']);
  });
});

test('non-primary contacts, low scores, missing notes and the internal test lead are refused', async () => {
  await inTx(async ({ admin }) => {
    await admin(...recordConsent(F.contactNotPrimary));
    assert.equal((await admin(...approve(F.leadNotPrimary, F.contactNotPrimary)))[0].r.code, 'contact_not_eligible');
    await admin(...recordConsent(F.contactLowScore));
    assert.equal((await admin(...approve(F.leadLowScore, F.contactLowScore)))[0].r.code, 'lead_not_eligible');
    assert.equal((await admin(...approve(F.leadReady, F.contactReady, '  ')))[0].r.code, 'notes_required');
    assert.equal((await admin(...approve(F.leadTest, F.contactTest)))[0].r.code, 'lead_not_eligible');
  });
});

test('a repeated approval of the same lead is refused as already approved (one approval row)', async () => {
  await inTx(async ({ admin, asPostgres }) => {
    await admin(...recordConsent(F.contactReady));
    assert.equal((await admin(...approve(F.leadReady, F.contactReady)))[0].r.status, 'success');
    const [{ r }] = await admin(...approve(F.leadReady, F.contactReady));
    assert.deepEqual([r.status, r.code], ['rejected', 'already_approved']);
    assert.equal((await asPostgres('SELECT id FROM email_outreach.lead_approvals')).length, 1);
  });
});

test('the reviewer is always the signed-in administrator: there is no reviewer parameter', async () => {
  const { rows } = await db.query(`
    SELECT p.proname, pg_get_function_identity_arguments(p.oid) AS args FROM pg_proc p
    WHERE p.pronamespace = 'public'::regnamespace AND p.proname LIKE 'plw\\_outreach\\_admin\\_%'`);
  for (const row of rows) assert.doesNotMatch(row.args, /reviewer|recorded_by|actor|session/i, row.proname);
});

// --- Consent --------------------------------------------------------------------------------------

test('consent cannot be dated in the future or recorded twice while active', async () => {
  await inTx(async ({ admin }) => {
    const future = new Date(Date.now() + 86_400_000).toISOString();
    assert.equal((await admin(...recordConsent(F.contactReady, { at: future })))[0].r.code, 'invalid_consent_date');
    assert.equal((await admin(...recordConsent(F.contactReady, { channel: 'scraped_website' })))[0].r.code, 'invalid_request');
    assert.equal((await admin(...recordConsent(F.contactReady)))[0].r.status, 'success');
    assert.equal((await admin(...recordConsent(F.contactReady)))[0].r.code, 'already_active');
  });
});

test('revocation needs a reason, opts out, suppresses and blocks a later approval', async () => {
  await inTx(async ({ admin, asPostgres }) => {
    await admin(...recordConsent(F.contactReady));
    const noReason = await admin('SELECT public.plw_outreach_admin_revoke_consent($1, $2) AS r', [F.contactReady, ' ']);
    assert.equal(noReason[0].r.code, 'reason_required');

    const [{ r }] = await admin('SELECT public.plw_outreach_admin_revoke_consent($1, $2) AS r', [F.contactReady, 'Asked by phone to stop.']);
    assert.deepEqual([r.status, r.suppression_recorded, r.instantly_sync, r.evidence_revoked], ['success', true, 'scheduled', 1]);

    const [contact] = await asPostgres('SELECT email, consent_status FROM email_outreach.contacts WHERE id = $1', [F.contactReady]);
    assert.equal(contact.consent_status, 'opted_out');
    const [suppression] = await asPostgres('SELECT reason, source FROM email_outreach.suppressions WHERE email = $1', [contact.email]);
    assert.deepEqual(suppression, { reason: 'Asked by phone to stop.', source: 'manual_revocation:admin-1' });
    const evidence = await asPostgres('SELECT revoked_at IS NOT NULL AS revoked FROM email_outreach.consent_evidence WHERE contact_id = $1', [F.contactReady]);
    assert.deepEqual(evidence, [{ revoked: true }]);

    assert.equal((await admin(...approve(F.leadReady, F.contactReady)))[0].r.status, 'rejected');
    assert.equal((await admin(...recordConsent(F.contactReady)))[0].r.code, 'contact_suppressed');
    const again = await admin('SELECT public.plw_outreach_admin_revoke_consent($1, $2) AS r', [F.contactReady, 'Asked by phone to stop.']);
    assert.equal(again[0].r.code, 'already_revoked');
  });
});

// --- AI content review --------------------------------------------------------------------------

test('an opening is approved only by an administrator with notes, the three checks and the exact text', async () => {
  await inTx(async ({ admin, asPostgres }) => {
    await F.verifyPolicies(asPostgres, F.REQUIREMENTS);
    await admin(...recordConsent(F.contactReady));
    await admin(...approve(F.leadReady, F.contactReady));
    const reviewId = await F.addReview(asPostgres, F.contactReady, F.READY_OPENING);

    assert.equal((await admin(...review(reviewId, 'approved', F.READY_OPENING, { checks: [true, false, true] })))[0].r.code, 'attestation_required');
    assert.equal((await admin(...review(reviewId, 'approved', F.READY_OPENING, { notes: '' })))[0].r.code, 'notes_required');
    assert.equal((await admin(...review(reviewId, 'approved', `${F.READY_OPENING} `)))[0].r.code, 'content_changed');

    const [{ r }] = await admin(...review(reviewId, 'approved', F.READY_OPENING));
    assert.deepEqual([r.status, r.reviewed_by, r.sending_enabled], ['success', 'admin-1', false]);
    assert.equal((await admin(...review(reviewId, 'rejected', F.READY_OPENING)))[0].r.code, 'already_processed');
  });
});

test('openings over 25 words or that repeat the PLW pitch cannot be approved, but can be rejected', async () => {
  await inTx(async ({ admin, asPostgres }) => {
    const long = Array.from({ length: 30 }, (_, i) => `word${i}`).join(' ');
    const longId = await F.addReview(asPostgres, F.contactNoConsent, long);
    assert.equal((await admin(...review(longId, 'approved', long)))[0].r.code, 'too_many_words');

    const pitch = 'Professional Latino Workers can staff your roofing crew this winter.';
    const pitchId = await F.addReview(asPostgres, F.contactNotPrimary, pitch);
    assert.equal((await admin(...review(pitchId, 'approved', pitch)))[0].r.code, 'repeated_pitch');
    assert.equal((await admin(...review(pitchId, 'rejected', pitch, { notes: 'Repeats our pitch.' })))[0].r.status, 'success');
  });
});

// --- Import reconciliation --------------------------------------------------------------------------

test('only an import_failed review whose every verified field matches can be reconciled', async () => {
  await inTx(async ({ admin, asPostgres }) => {
    const failed = await F.addImportedState(asPostgres, 'import_failed');
    const good = { leadId: F.INSTANTLY_LEAD, campaignId: F.CAMPAIGN, email: failed.email, reviewId: failed.id, opening: failed.opening };

    for (const [field, change] of [
      ['lead_id', { leadId: F.OTHER_INSTANTLY_LEAD }],
      ['campaign', { campaignId: F.OTHER_UUID }],
      ['email', { email: 'someone@else.test' }],
      ['plw_review_id', { reviewId: F.OTHER_UUID }],
      ['personalized_opening', { opening: `${failed.opening}!` }],
    ]) {
      const [{ r }] = await admin(...reconcile(failed.id, F.INSTANTLY_LEAD, { ...good, ...change }));
      assert.equal(r.code, 'verification_mismatch', field);
    }
    const mismatch = await asPostgres(`SELECT detail->'mismatched' AS m FROM email_outreach.admin_events WHERE detail->>'code' = 'verification_mismatch' ORDER BY id`);
    assert.deepEqual(mismatch.map((row) => row.m), [['lead_id'], ['campaign'], ['email'], ['plw_review_id'], ['personalized_opening']]);

    const [{ r }] = await admin(...reconcile(failed.id, F.INSTANTLY_LEAD, good));
    assert.deepEqual([r.status, r.import_status], ['success', 'imported']);
    const [row] = await asPostgres('SELECT import_status, instantly_lead_id, import_error, imported_at IS NOT NULL AS has_time FROM email_outreach.content_reviews WHERE id = $1', [failed.id]);
    assert.deepEqual(row, { import_status: 'imported', instantly_lead_id: F.INSTANTLY_LEAD, import_error: null, has_time: true });
    const [event] = await asPostgres(`SELECT detail FROM email_outreach.admin_events WHERE action = 'import.reconcile' AND outcome = 'success'`);
    assert.equal(event.detail.previous_import_error, 'Instantly timeout after lead create');
    assert.equal(event.detail.previous_import_status, 'import_failed');

    const [{ r: twice }] = await admin(...reconcile(failed.id, F.INSTANTLY_LEAD, good));
    assert.equal(twice.code, 'not_reconcilable');
  });
});

test('reconciliation refuses reserved, imported or duplicate-lead cases', async () => {
  await inTx(async ({ admin, asPostgres }) => {
    const stale = await F.addImportedState(asPostgres, 'importing', { reservedMinutesAgo: 30 });
    const v = { leadId: F.INSTANTLY_LEAD, campaignId: F.CAMPAIGN, email: stale.email, reviewId: stale.id, opening: stale.opening };
    assert.equal((await admin(...reconcile(stale.id, F.INSTANTLY_LEAD, v)))[0].r.code, 'not_reconcilable');

    const failed = await F.addImportedState(asPostgres, 'import_failed', { variant: 2 });
    await F.addImportedState(asPostgres, 'imported', { variant: 3, instantlyLeadId: F.OTHER_INSTANTLY_LEAD });
    const dup = { leadId: F.OTHER_INSTANTLY_LEAD, campaignId: F.CAMPAIGN, email: failed.email, reviewId: failed.id, opening: failed.opening };
    assert.equal((await admin(...reconcile(failed.id, F.OTHER_INSTANTLY_LEAD, dup)))[0].r.code, 'duplicate_instantly_lead');
    assert.equal((await admin(...reconcile(failed.id, 'not-a-uuid', dup)))[0].r.code, 'invalid_request');
  });
});

// --- Internal test records -----------------------------------------------------------------------

test('internal test records are left out of counts and queues but stay in suppressions and audit', async () => {
  await inTx(async ({ admin }) => {
    const [{ r: overview }] = await admin('SELECT public.plw_outreach_admin_overview() AS r');
    assert.equal(overview.suppressed, 1, 'only the real (fictional) production suppression counts');
    assert.deepEqual(overview.excluded_internal_test, { leads: 1, suppressions: 3 });
    assert.equal(overview.businesses, F.PRODUCTION_LEADS);

    const [{ r: leads }] = await admin('SELECT public.plw_outreach_admin_list_leads(NULL, NULL, NULL, NULL, 100, 0) AS r');
    assert.ok(!leads.rows.some((row) => row.id === F.leadTest));
    const [{ r: contacts }] = await admin('SELECT public.plw_outreach_admin_list_contacts(NULL, NULL, 100, 0) AS r');
    assert.ok(!contacts.rows.some((row) => row.email.endsWith('@plw-fixture.invalid') || row.id === F.contactTest));

    const [{ r: suppressions }] = await admin('SELECT public.plw_outreach_admin_list_suppressions(NULL, 100, 0) AS r');
    const tests = suppressions.rows.filter((row) => row.is_internal_test).map((row) => row.email).sort();
    assert.deepEqual(tests, ['recipient@plw-internal-test.test', 'sync@plw-fixture.invalid', 'webhook@plw-fixture.invalid']);

    const [{ r: audit }] = await admin(`SELECT public.plw_outreach_admin_audit('suppression', 100) AS r`);
    assert.equal(audit.filter((row) => row.is_internal_test).length, 3);
  });
});

test('list filters are validated and search cannot use LIKE wildcards', async () => {
  await inTx(async ({ admin }) => {
    await fails(admin('SELECT public.plw_outreach_admin_list_leads(NULL, NULL, NULL, NULL, 101, 0)'), /invalid_request/);
    await fails(admin(`SELECT public.plw_outreach_admin_list_leads(NULL, NULL, 'maybe', NULL, 10, 0)`), /invalid_request/);
    const [{ r }] = await admin(`SELECT public.plw_outreach_admin_list_leads('%', NULL, NULL, NULL, 10, 0) AS r`);
    assert.equal(r.total, 0);
  });
});

test('lead detail shows the nine business conditions plus separate email and phone decisions', async () => {
  await inTx(async ({ admin, asPostgres }) => {
    const detail = async () => (await admin('SELECT public.plw_outreach_admin_lead_detail($1) AS r', [F.leadReady]))[0].r;
    const failing = (checks) => checks.filter((c) => !c.ok).map((c) => c.key);
    const before = await detail();
    assert.equal(before.eligibility.conditions.length, 9);
    assert.deepEqual(failing(before.eligibility.conditions), []);
    assert.equal(before.eligibility.email.eligible, false);
    assert.deepEqual(failing(before.eligibility.email.checks),
      ['lead_qualified', 'policy_requirements_verified', 'documented_consent', 'lead_source_permitted', 'contact_source_permitted', 'eligibility_basis']);
    assert.equal(before.eligibility.phone.eligible, true, 'the phone decision does not wait for email rules');

    await F.verifyPolicies(asPostgres);
    await admin(...approve(F.leadReady, F.contactReady, 'Checked website: active roofing business.'));
    const after = await detail();
    assert.deepEqual([after.eligibility.email.eligible, after.eligibility.email.basis], [true, 'b2b_policy']);
    assert.deepEqual(failing(after.eligibility.email.checks), ['documented_consent'], 'consent is shown, but not required');
  });
});

const mark = (reviewId, reservationId, executionId = '203', reason = 'Worker stopped after reservation.', stopped = true) => [
  'SELECT public.plw_outreach_admin_mark_for_reconciliation($1,$2,$3,$4,$5) AS r',
  [reviewId, reservationId, executionId, reason, stopped],
];

test('stale recovery preserves review fields and consent, records one immutable event, and never reopens imports', async () => {
  await inTx(async ({ admin, asPostgres }) => {
    const fixture = await F.addImportedState(asPostgres, 'importing', { variant: 70 });
    const snapshot = async () => (await asPostgres(
      'SELECT * FROM email_outreach.content_reviews WHERE id = $1', [fixture.id]))[0];
    const auxiliary = async () => asPostgres(`
      SELECT (SELECT jsonb_agg(to_jsonb(c) ORDER BY id) FROM email_outreach.consent_evidence c) AS consent,
             (SELECT jsonb_agg(to_jsonb(s) ORDER BY email) FROM email_outreach.suppressions s) AS suppressions`);
    await asPostgres(`
      INSERT INTO email_outreach.consent_evidence (contact_id,email,consent_channel,consent_statement,evidence_reference,consent_given_at,recorded_by)
      SELECT contact_id,email,'website_form','Fictional e-mail opt-in','Synthetic fixture',now()-interval '1 day','fixture'
      FROM email_outreach.content_reviews WHERE id=$1`, [fixture.id]);
    const prior = await snapshot();
    const untouched = await auxiliary();
    const reservationId = prior.import_reservation_id;
    const validate = () => asPostgres('SELECT public.plw_outreach_validate_import($1,$2) AS r', [fixture.id, reservationId]);
    assert.equal((await validate())[0].r.status, 'blocked');
    const [success] = await admin(...mark(fixture.id, reservationId));
    assert.equal(success.r.status, 'success');
    const after = await snapshot();
    assert.equal(after.import_status, 'import_failed');
    assert.match(after.import_error, /outcome unknown/);
    const preserve = ({ import_status, import_error, updated_at, ...rest }) => rest;
    assert.deepEqual(preserve(after), preserve(prior));
    assert.deepEqual(await auxiliary(), untouched);
    assert.equal((await validate())[0].r.status, 'blocked');
    // Workflow 03 cannot take it again: reservation needs not_imported and no reservation ID.
    const [again] = await asPostgres('SELECT public.plw_outreach_reserve_import($1) AS r', [fixture.id]);
    assert.equal(again.r.status, 'not_reserved');
    assert.deepEqual(await snapshot(), after, 'the refused reservation changed nothing');
    assert.equal((await admin(...mark(fixture.id, reservationId)))[0].r.code, 'reservation_not_recoverable');
    const events = await asPostgres("SELECT * FROM email_outreach.admin_events WHERE target_id=$1 AND action='import.mark_for_reconciliation' AND outcome='success'", [fixture.id]);
    assert.equal(events.length, 1);
    const refused = await asPostgres("SELECT detail FROM email_outreach.admin_events WHERE target_id=$1 AND action='import.mark_for_reconciliation' AND outcome='rejected'", [fixture.id]);
    assert.deepEqual(refused.map((e) => [e.detail.code, e.detail.import_status]), [['reservation_not_recoverable', 'import_failed']]);
    assert.equal(events[0].actor_id, ADMIN.staffId);
    assert.equal(events[0].outcome, 'success');
    assert.ok(events[0].occurred_at);
    assert.deepEqual(events[0].detail, {
      previous_import_status: 'importing', new_import_status: 'import_failed', previous_import_error: null,
      reservation_id: reservationId, reserved_at: events[0].detail.reserved_at,
      execution_id: '203', execution_stopped_confirmed: true, reason: 'Worker stopped after reservation.',
    });
    const [reserved] = await asPostgres("SELECT to_jsonb(import_reserved_at) AS stamp FROM email_outreach.content_reviews WHERE id=$1", [fixture.id]);
    assert.equal(events[0].detail.reserved_at, reserved.stamp);
    await assert.rejects(asPostgres('DELETE FROM email_outreach.admin_events WHERE target_id=$1', [fixture.id]), /append-only/);
    const [review] = await admin('SELECT public.plw_outreach_admin_get_review($1) AS r', [fixture.id]);
    assert.equal(review.r.reconcilable, true);
    const [approved] = await asPostgres('SELECT public.plw_outreach_get_approved_content() AS r');
    assert.ok(!approved.r.leads.some((lead) => lead.review_id === fixture.id));
  });
});

test('recovery refuses fresh, mismatched, completed, and incomplete reservations', async () => {
  await inTx(async ({ admin, asPostgres }) => {
    const cases = [
      await F.addImportedState(asPostgres, 'importing', { variant: 71, reservedMinutesAgo: 2 }),
      await F.addImportedState(asPostgres, 'imported', { variant: 72, instantlyLeadId: F.INSTANTLY_LEAD }),
      await F.addImportedState(asPostgres, 'importing', { variant: 73 }),
    ];
    const ids = [];
    for (const { id } of cases) {
      const [row] = await asPostgres('SELECT import_reservation_id FROM email_outreach.content_reviews WHERE id=$1', [id]);
      ids.push(row.import_reservation_id);
    }
    for (const [id, reservation] of [[cases[0].id, ids[0]], [cases[1].id, ids[1]],
      [cases[2].id, F.OTHER_UUID], [F.OTHER_UUID, ids[2]]]) {
      assert.equal((await admin(...mark(id, reservation)))[0].r.code, 'reservation_not_recoverable');
    }
    for (const input of [mark(cases[2].id, ids[2], null),
      mark(cases[2].id, ids[2], '203', ' '), mark(cases[2].id, ids[2], '203', 'Confirmed stopped', false)]) {
      assert.equal((await admin(...input))[0].r.code, 'invalid_request');
    }
    const audited = await asPostgres(`SELECT detail->>'code' AS code, count(*)::int AS n FROM email_outreach.admin_events
      WHERE action='import.mark_for_reconciliation' GROUP BY outcome, detail->>'code' ORDER BY 1`);
    assert.deepEqual(audited, [{ code: 'invalid_request', n: 3 }, { code: 'reservation_not_recoverable', n: 4 }],
      'every refusal is audited as rejected, and nothing succeeded');
    const statuses = await asPostgres('SELECT import_status FROM email_outreach.content_reviews WHERE id = ANY($1) ORDER BY id',
      [cases.map((c) => c.id)]);
    assert.ok(statuses.every((s) => s.import_status !== 'import_failed'), 'no refused case changed status');
  });
});

test('recovery denies agents, anonymous and expired sessions, and direct RPC without gateway header', async () => {
  await inTx(async ({ call, asPostgres }) => {
    const [sql, params] = mark(F.OTHER_UUID, F.OTHER_UUID);
    await assert.rejects(call(AGENT, sql, params), /not_authorized/);
    await assert.rejects(call(null, sql, params), /permission denied/);
    await assert.rejects(call(ADMIN, sql, params, { gateway: null }), /not_authorized/);
    await assert.rejects(call({ ...ADMIN, sessionId: F.OTHER_UUID }, sql, params), /not_authorized/);
    await asPostgres("UPDATE auth.sessions SET not_after=now()-interval '1 second' WHERE id=$1", [ADMIN.sessionId]);
    await assert.rejects(call(ADMIN, sql, params), /not_authorized/);
  });
});
