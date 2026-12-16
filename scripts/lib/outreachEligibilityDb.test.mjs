// B2B email eligibility, automated qualification and content validation, batch import authorization and
// separate telephone eligibility (migration 20261216120000), on the real migrations (PGlite). Every
// fixture is fictional; nothing reaches Instantly or sends email. Simultaneous requests are tested
// against a real PostgreSQL by scripts/outreach-concurrency.mjs.
import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
import { createTestDatabase } from './testDatabase.mjs';
import { seedOutreachFixtures, inTransaction, F } from './outreachFixtures.mjs';

let db;
before(async () => {
  db = await createTestDatabase();
  await seedOutreachFixtures(db);
});
after(async () => {
  await db?.close();
});
const inTx = (work) => inTransaction(db, work);

const one = async (rows) => (await rows)[0].r;
const eligibility = (run, contactId) => one(run('SELECT email_outreach.email_eligibility($1) AS r', [contactId]));
const failing = (e) => e.checks.filter((c) => !c.ok).map((c) => c.key);
const qualify = (admin, leadId, contactId) =>
  one(admin('SELECT public.plw_outreach_admin_approve_lead($1, $2, $3) AS r', [leadId, contactId, 'Checked website: active business.']));
const decide = (admin, key, status, evidence = 'Policy page read 2026-12-15', notes = 'Checked by the owner.') =>
  one(admin('SELECT public.plw_outreach_admin_decide_policy($1, $2, $3, $4) AS r', [key, status, evidence, notes]));
const content = (contactId, opening = F.READY_OPENING, extra = {}) => ({
  test_mode: false, content_validated: true, content_approved: false, sending_enabled: false,
  requires_manual_review: false, ready_for_import: false, campaign_id: F.CAMPAIGN, contact_id: contactId,
  personalizedOpening: opening, evidence_used: ['Website lists 24/7 emergency roof repair'], validation_warnings: [],
  ...extra,
});
const storeContent = (service, payload) => one(service('SELECT public.plw_outreach_store_content($1::jsonb) AS r', [JSON.stringify(payload)]));
const createBatch = (admin, ids, hours = 4, notes = 'First small batch, owner approved.') =>
  one(admin('SELECT public.plw_outreach_admin_create_import_batch($1, $2, $3) AS r', [ids, hours, notes]));
const revokeBatch = (admin, id, reason = 'Paused to check a reply.') =>
  one(admin('SELECT public.plw_outreach_admin_revoke_import_batch($1, $2) AS r', [id, reason]));
const reserve = (service, reviewId) => one(service('SELECT public.plw_outreach_reserve_import($1) AS r', [reviewId]));
const validate = (service, reviewId, reservationId) =>
  one(service('SELECT public.plw_outreach_validate_import($1, $2) AS r', [reviewId, reservationId]));
const approvedContent = (service) => one(service('SELECT public.plw_outreach_get_approved_content() AS r'));
const approvedLeads = (service) => one(service('SELECT public.plw_outreach_get_approved_leads() AS r'));
const unsubscribe = (service, email) =>
  one(service('SELECT public.plw_outreach_record_unsubscribe($1, $2, $3, now()) AS r', [email, F.CAMPAIGN, 'lead_unsubscribed']));

/** Policies verified, leadReady qualified and its opening auto-approved: returns the review id. */
async function readyReview({ admin, service, asPostgres }) {
  await F.verifyPolicies(asPostgres);
  await qualify(admin, F.leadReady, F.contactReady);
  const stored = await storeContent(service, content(F.contactReady));
  assert.equal(stored.review_status, 'approved');
  return stored.review_id;
}

/** A second eligible, auto-approved opening (leadNoConsent), for batches of two. */
async function secondReview({ admin, service }) {
  await qualify(admin, F.leadNoConsent, F.contactNoConsent);
  const opening = 'Noticed your plumbers list 24/7 emergency repairs, which few shops nearby still offer.';
  return (await storeContent(service, content(F.contactNoConsent, opening))).review_id;
}

// --- Fail closed on provider requirements and source rights ---------------------------------------

test('nothing is email-eligible until every provider requirement is verified, on either basis', async () => {
  await inTx(async ({ admin, asPostgres }) => {
    await qualify(admin, F.leadReady, F.contactReady);
    await admin('SELECT public.plw_outreach_admin_record_consent($1, $2, $3, $4, $5)', [
      F.contactReady, 'phone_call', 'Owner agreed on the phone to receive emails.', 'Call recording #A17', '2026-12-01T15:00:00Z',
    ]);
    let e = await eligibility(asPostgres, F.contactReady);
    assert.deepEqual([e.eligible, failing(e)], [false, ['policy_requirements_verified', 'lead_source_permitted', 'contact_source_permitted']]);

    await F.verifyPolicies(asPostgres, F.REQUIREMENTS.slice(1));
    assert.equal((await eligibility(asPostgres, F.contactReady)).eligible, false, 'five of six is not enough');

    await F.verifyPolicies(asPostgres, F.REQUIREMENTS);
    e = await eligibility(asPostgres, F.contactReady);
    assert.deepEqual([e.eligible, e.basis], [true, 'documented_consent'], 'genuine consent needs no source permission');
  });
});

test('the B2B basis needs a permitted lead source, a permitted contact source and a US business, and writes no consent', async () => {
  await inTx(async ({ admin, asPostgres }) => {
    await qualify(admin, F.leadNoConsent, F.contactNoConsent);
    await F.verifyPolicies(asPostgres, F.REQUIREMENTS);
    assert.equal((await eligibility(asPostgres, F.contactNoConsent)).basis, null);
    await F.verifyPolicies(asPostgres, ['lead_source:outscraper']);
    assert.equal((await eligibility(asPostgres, F.contactNoConsent)).eligible, false, 'the contact source is still unresolved');
    await F.verifyPolicies(asPostgres, ['contact_source:business_website']);
    const e = await eligibility(asPostgres, F.contactNoConsent);
    assert.deepEqual([e.eligible, e.basis, e.contact_source_class], [true, 'b2b_policy', 'business_website']);

    const [contact] = await asPostgres('SELECT consent_status FROM email_outreach.contacts WHERE id = $1', [F.contactNoConsent]);
    assert.equal(contact.consent_status, 'unknown');
    assert.deepEqual(await asPostgres('SELECT id FROM email_outreach.consent_evidence WHERE contact_id = $1', [F.contactNoConsent]), []);

    await decide(admin, 'contact_source:business_website', 'rejected', 'Provider terms forbid it');
    assert.equal((await eligibility(asPostgres, F.contactNoConsent)).eligible, false, 'a rejected source stops the basis');
  });
});

test('a Facebook-found address waits for its own source decision; unknown sources never qualify', async () => {
  await inTx(async ({ admin, asPostgres }) => {
    await F.verifyPolicies(asPostgres);
    await qualify(admin, F.leadFacebook, F.contactFacebook);
    let e = await eligibility(asPostgres, F.contactFacebook);
    assert.deepEqual([e.eligible, e.contact_source_class, failing(e)],
      [false, 'fb', ['documented_consent', 'contact_source_permitted', 'eligibility_basis']]);
    await F.verifyPolicies(asPostgres, ['contact_source:fb']);
    assert.equal((await eligibility(asPostgres, F.contactFacebook)).basis, 'b2b_policy');

    // A page on another site is its own class; a blank or odd source is unknown and cannot be allowed.
    const classOf = async (source) => {
      await asPostgres('UPDATE email_outreach.contacts SET source = $2 WHERE id = $1', [F.contactFacebook, source]);
      return eligibility(asPostgres, F.contactFacebook);
    };
    assert.deepEqual(await classOf('https://directory.example/listing/12').then((x) => [x.contact_source_class, x.eligible]), ['other_website', false]);
    assert.deepEqual(await classOf('https://www.fixture-electric.test/about').then((x) => [x.contact_source_class, x.eligible]), ['business_website', true]);
    for (const source of [null, '', '  ', 'javascript:alert(1)', 'Some Site!', 'a'.repeat(41)]) {
      const x = await classOf(source);
      assert.deepEqual([x.contact_source_class, x.eligible], ['unknown', false], JSON.stringify(source));
    }
    assert.equal((await decide(admin, 'contact_source:unknown', 'verified')).code, 'invalid_request');
    await asPostgres(`INSERT INTO email_outreach.policy_checks (key, label, status, evidence_reference, decided_by, decided_at)
                      VALUES ('contact_source:unknown', 'Forced row', 'verified', 'forced', 'admin-1', now())`);
    assert.equal((await classOf(null)).eligible, false, 'even a forced decision cannot allow unknown sources');
  });
});

test('a non-US business is never eligible on the B2B basis', async () => {
  await inTx(async ({ admin, asPostgres }) => {
    await F.verifyPolicies(asPostgres);
    assert.equal((await qualify(admin, F.leadForeign, F.contactForeign)).status, 'success', 'qualification is about the business');
    const e = await eligibility(asPostgres, F.contactForeign);
    assert.deepEqual([e.eligible, failing(e)], [false, ['documented_consent', 'us_business', 'eligibility_basis']]);
    await asPostgres('UPDATE email_outreach.leads SET country = NULL WHERE id = $1', [F.leadForeign]);
    assert.equal((await eligibility(asPostgres, F.contactForeign)).eligible, false, 'a missing country is not the US');
  });
});

test('suppression, opt-out and unsubscribe override both bases', async () => {
  await inTx(async ({ admin, service, asPostgres }) => {
    await F.verifyPolicies(asPostgres);
    await qualify(admin, F.leadReady, F.contactReady);
    assert.equal((await approvedLeads(service)).leads.some((l) => l.contact_id === F.contactReady), true);
    await unsubscribe(service, 'owner@fixture-roofing.test');
    const e = await eligibility(asPostgres, F.contactReady);
    assert.equal(e.eligible, false);
    assert.ok(failing(e).includes('not_suppressed'));
    assert.equal((await approvedLeads(service)).leads.some((l) => l.contact_id === F.contactReady), false);
  });
  await inTx(async ({ admin, asPostgres }) => {
    await F.verifyPolicies(asPostgres);
    await qualify(admin, F.leadNoConsent, F.contactNoConsent);
    await asPostgres(`UPDATE email_outreach.contacts SET consent_status = 'opted_out' WHERE id = $1`, [F.contactNoConsent]);
    assert.deepEqual(failing(await eligibility(asPostgres, F.contactNoConsent)), ['not_opted_out', 'documented_consent']);
  });
  await inTx(async ({ asPostgres }) => {
    // Consent evidence on file never beats a suppression.
    await F.verifyPolicies(asPostgres);
    await asPostgres(`UPDATE email_outreach.leads SET status = 'approved', approved_for_outreach = true WHERE id = $1`, [F.leadSuppressed]);
    const e = await eligibility(asPostgres, F.contactSuppressed);
    assert.equal(e.eligible, false);
    assert.ok(failing(e).includes('not_suppressed'));
  });
});

test('approved leads list the basis and stay de-duplicated and capped', async () => {
  await inTx(async ({ admin, service, asPostgres }) => {
    await F.verifyPolicies(asPostgres);
    await qualify(admin, F.leadReady, F.contactReady);
    await qualify(admin, F.leadNoConsent, F.contactNoConsent);
    const r = await approvedLeads(service);
    assert.equal(r.sending_enabled, false);
    assert.deepEqual(r.leads.map((l) => [l.domain, l.email_eligible, l.eligibility_basis]).sort(), [
      ['fixture-plumbing.test', true, 'b2b_policy'],
      ['fixture-roofing.test', true, 'b2b_policy'],
    ]);
    await storeContent(service, content(F.contactReady));
    assert.deepEqual((await approvedLeads(service)).leads.map((l) => l.domain), ['fixture-plumbing.test'], 'one opening per business');
  });
});

test('approved leads give Workflow 02 facts about the business, never the PLW pitch', async () => {
  await inTx(async ({ admin, service, asPostgres }) => {
    await F.verifyPolicies(asPostgres);
    await asPostgres(`UPDATE email_outreach.leads SET rating = 4.8, review_count = 143, has_online_booking = true,
      personalized_pitch = 'Our 24/7 AI virtual receptionist could help you.',
      ai_analysis = '{"qualification": {"reasoning": "PLW bilingual offering fits."},
        "company_details": {"industry": ["roofing", "gutters"], "address": "1 Fixture St"},
        "service_options": {"Language assistance": "English, Spanish", "Onsite services": true},
        "working_hours": {"Saturday": ["9AM-5PM"], "Sunday": ["Closed"]},
        "site_data": {"title": "Roof repair in Tampa | Fixture Roofing", "description": "Same-day leak repair.", "generator": "WordPress"}}'
      WHERE id = $1`, [F.leadReady]);
    await qualify(admin, F.leadReady, F.contactReady);
    await qualify(admin, F.leadNoConsent, F.contactNoConsent);
    const leads = (await approvedLeads(service)).leads;
    const ready = leads.find((l) => l.contact_id === F.contactReady);
    assert.deepEqual(ready.facts, {
      google_rating: 4.8, google_review_count: 143, online_booking: true, industry: ['roofing', 'gutters'],
      languages_offered: 'English, Spanish', opening_hours: { Saturday: ['9AM-5PM'], Sunday: ['Closed'] },
      website_title: 'Roof repair in Tampa | Fixture Roofing', website_description: 'Same-day leak repair.',
    });
    assert.equal(JSON.stringify(leads).match(/receptionist|PLW|personalized_pitch|reasoning|WordPress/), null);
    assert.deepEqual(leads.find((l) => l.contact_id === F.contactNoConsent).facts, {}, 'a field with no data is left out');
  });
});

// --- Automated business qualification -----------------------------------------------------------

const leadPayload = (n, { score = 75, email, verified = 'SMTP validated', status = 'pending_review', source } = {}) => {
  const domain = `fixture-auto-${n}.test`;
  const address = email ?? `owner@${domain}`;
  return {
    google_place_id: `fixture-auto-place-${n}`, business_name: `Fixture Auto ${n}`, business_category: 'Roofing contractor',
    website: `https://${domain}`, domain, phone: '(813) 555-0110', city: 'Tampa', state: 'FL', country: 'US',
    lead_score: score, status, selected_email: address, ai_analysis: { summary: 'Fictional' },
    contacts: [{ email: address, full_name: 'Fixture Owner', job_title: 'Owner', source: source ?? `https://${domain}/contact`,
      verification_status: 'RECEIVING', verification_details: verified }],
  };
};
const storeLead = (service, payload) => one(service('SELECT public.plw_outreach_store_lead($1::jsonb) AS r', [JSON.stringify(payload)]));

test('a stored lead that meets the rules is qualified automatically, with a system reviewer on record', async () => {
  await inTx(async ({ service, asPostgres }) => {
    const r = await storeLead(service, leadPayload(1));
    assert.deepEqual([r.status, r.auto_qualified, r.approved_for_outreach], ['success', true, true]);
    const [approval] = await asPostgres('SELECT reviewed_by, review_notes FROM email_outreach.lead_approvals WHERE lead_id = $1', [r.lead_id]);
    assert.equal(approval.reviewed_by, 'system:auto_qualification');
    assert.match(approval.review_notes, /rules v1/);
    const [contact] = await asPostgres('SELECT consent_status FROM email_outreach.contacts WHERE lead_id = $1', [r.lead_id]);
    assert.equal(contact.consent_status, 'unknown', 'qualification never writes consent');

    assert.equal((await storeLead(service, leadPayload(1))).status, 'duplicate', 'the same place is stored once');
    assert.equal((await storeLead(service, leadPayload(2, { score: 59 }))).auto_qualified, false);
    assert.equal((await storeLead(service, leadPayload(3, { verified: 'Unknown' }))).auto_qualified, false);
    assert.equal((await storeLead(service, leadPayload(4, { status: 'low_priority' }))).auto_qualified, false);
    assert.equal((await storeLead(service, leadPayload(5, { email: 'owner@elsewhere.test' }))).auto_qualified, false, 'email off the business domain');
    assert.equal((await storeLead(service, leadPayload(6, { email: 'webhook@plw-fixture.invalid' }))).auto_qualified, false, 'suppressed');
    const statuses = await asPostgres(`SELECT google_place_id, status FROM email_outreach.leads WHERE google_place_id LIKE 'fixture-auto-place-%' ORDER BY 1`);
    assert.deepEqual(statuses.map((s) => s.status), ['approved', 'pending_review', 'pending_review', 'low_priority', 'pending_review', 'pending_review']);
  });
});

test('run_qualification qualifies waiting leads by the same rules and audits the run', async () => {
  await inTx(async ({ admin, asPostgres }) => {
    const r = await one(admin('SELECT public.plw_outreach_admin_run_qualification() AS r'));
    // Ready, plumbing, Facebook and foreign leads pass; suppressed, no-primary and low-score ones wait.
    assert.deepEqual([r.status, r.checked, r.qualified], ['success', 7, 4]);
    const approved = await asPostgres(`SELECT lead_id FROM email_outreach.lead_approvals WHERE reviewed_by = 'system:auto_qualification' ORDER BY lead_id`);
    assert.deepEqual(approved.map((a) => a.lead_id), [F.leadReady, F.leadNoConsent, F.leadFacebook, F.leadForeign]);
    const [event] = await asPostgres(`SELECT actor_id, detail FROM email_outreach.admin_events WHERE action = 'lead.qualify'`);
    assert.deepEqual([event.actor_id, event.detail.qualified], ['admin-1', 4]);
    assert.deepEqual(await one(admin('SELECT public.plw_outreach_admin_run_qualification() AS r')).then((x) => [x.checked, x.qualified]), [3, 0]);
  });
});

// --- Automated content validation ----------------------------------------------------------------

test('a clean opening for an eligible contact is approved automatically and marked as automated', async () => {
  await inTx(async (ctx) => {
    const reviewId = await readyReview(ctx);
    const [row] = await ctx.asPostgres('SELECT review_status, reviewed_by, review_notes, import_status FROM email_outreach.content_reviews WHERE id = $1', [reviewId]);
    assert.deepEqual([row.review_status, row.reviewed_by, row.import_status], ['approved', 'system:auto_validation', 'not_imported']);
    const [{ r }] = await ctx.admin('SELECT public.plw_outreach_admin_get_review($1) AS r', [reviewId]);
    assert.deepEqual([r.auto_approved, r.rule_failures, r.email_eligible, r.email_basis, r.batch_id], [true, [], true, 'b2b_policy', null]);
  });
});

test('the content rules flag anything that needs a person', async () => {
  const ev = ['Website lists 24/7 emergency roof repair'];
  const cases = [
    [F.READY_OPENING, ev, [], []],
    ['Your free estimate page stands out among Tampa roofers.', ev, [], ['promotional_language']],
    ['We can guarantee faster jobs for your crew.', ev, [], ['repeated_pitch', 'promotional_language']],
    ['Loved your emergency roof repair page!', ev, [], ['promotional_language']],
    ['Crews like yours save 40% with us.', ev, [], ['promotional_language', 'unsupported_number']],
    ['Saw your team has finished 300 roofs in Tampa.', ev, [], ['unsupported_number']],
    ['Saw PLW mentioned on your emergency roof repair page.', ev, [], ['repeated_pitch']],
    // The one live opening (12-16): PLW's services, without naming PLW, citing PLW's own offering as evidence.
    ['We help businesses streamline customer communications with 24/7 AI virtual receptionists, bilingual support, appointment scheduling, and integrated web presence.',
      ['PLW service offerings: 24/7 AI virtual receptionists, English and Spanish assistance, appointment scheduling'], [], ['repeated_pitch']],
    ['Your Tampa office could use a bilingual receptionist after hours.', ev, [], ['repeated_pitch']],
    ['Our team noticed your emergency roof repair page.', ev, [], ['repeated_pitch']],
    ['Saw your crew posts promotional videos about roof repair.', ev, [], ['repeated_pitch']],
    // Facts about the business pass, including words that only contain "ai" or "our".
    ['Saw your crew repaired hail damage across Tampa and offers Spanish assistance on Saturdays.', ev, [], []],
    ['Noticed your four-hour emergency window is posted right on your Tampa contact page.', ev, [], []],
    ['Saw your page at www.fixture-roofing.test about roof repair.', ev, [], ['disallowed_content']],
    ['Saw your emergency roof repair page.', [], [], ['evidence_missing']],
    ['Saw your emergency roof repair page.', ev, ['Model was unsure'], ['has_warnings']],
    ['', ev, [], ['empty', 'unsupported_number'].slice(0, 1)],
  ];
  for (const [opening, evidence, warnings, expected] of cases) {
    const { rows } = await db.query('SELECT email_outreach.content_rule_failures($1, $2::jsonb, $3::jsonb) AS f',
      [opening, JSON.stringify(evidence), JSON.stringify(warnings)]);
    assert.deepEqual(rows[0].f, expected, opening);
  }
});

test('flagged openings and manual-review requests stay pending for a person, who can still decide them', async () => {
  await inTx(async ({ admin, service, asPostgres }) => {
    await F.verifyPolicies(asPostgres);
    await qualify(admin, F.leadReady, F.contactReady);
    await qualify(admin, F.leadNoConsent, F.contactNoConsent);
    const promo = 'Your free estimate page stands out among Tampa roofers.';
    const flagged = await storeContent(service, content(F.contactReady, promo));
    assert.deepEqual([flagged.review_status, flagged.auto_approved, flagged.validation_failures], ['pending_review', false, ['promotional_language']]);

    const asked = await storeContent(service, content(F.contactNoConsent, 'Noticed your plumbers handle 24/7 emergency calls.', { requires_manual_review: true }));
    assert.deepEqual([asked.review_status, asked.validation_failures], ['pending_review', ['has_warnings']]);
    const [row] = await asPostgres('SELECT validation_warnings FROM email_outreach.content_reviews WHERE id = $1', [asked.review_id]);
    assert.deepEqual(row.validation_warnings, ['Workflow requested manual review.']);

    const [{ r }] = await admin('SELECT public.plw_outreach_admin_review_content($1, $2, $3, $4, true, true, true) AS r',
      [flagged.review_id, 'approved', 'Read the site: they do offer free estimates.', promo]);
    assert.deepEqual([r.status, r.reviewed_by], ['success', 'admin-1']);
  });
});

test('content for an ineligible contact, a non-boolean manual flag or a second opening is refused', async () => {
  await inTx(async ({ admin, service, asPostgres }) => {
    await qualify(admin, F.leadReady, F.contactReady);
    await assert.rejects(storeContent(service, content(F.contactReady)), /Contact is not eligible/, 'requirements not verified');
    await F.verifyPolicies(asPostgres);
    await assert.rejects(storeContent(service, content(F.contactReady, F.READY_OPENING, { requires_manual_review: 'false' })), /Content safety checks failed/);
    await assert.rejects(storeContent(service, content(F.contactReady, F.READY_OPENING, { requires_manual_review: null })), /Content safety checks failed/);
    assert.equal((await storeContent(service, content(F.contactReady))).status, 'success');
    assert.equal((await storeContent(service, content(F.contactReady, 'Another opening about 24/7 repairs.'))).status, 'duplicate');
    await assert.rejects(storeContent(service, content(F.contactNotPrimary)), /Contact is not eligible/);
  });
});

test('an opening that loses eligibility before validation is left for a person', async () => {
  await inTx(async ({ admin, service, asPostgres }) => {
    await F.verifyPolicies(asPostgres);
    await qualify(admin, F.leadReady, F.contactReady);
    const id = await F.addReview(asPostgres, F.contactReady, F.READY_OPENING);
    await unsubscribe(service, 'owner@fixture-roofing.test');
    const r = await one(asPostgres('SELECT email_outreach.auto_validate_review($1) AS r', [id]));
    assert.deepEqual(r, { approved: false, failures: ['contact_not_eligible'] });
  });
});

// --- Batch import authorization ------------------------------------------------------------------

test('approved openings wait for a batch: none is listed or reservable without one', async () => {
  await inTx(async (ctx) => {
    const reviewId = await readyReview(ctx);
    assert.equal((await approvedContent(ctx.service)).total_leads, 0);
    const r = await reserve(ctx.service, reviewId);
    assert.deepEqual([r.status, r.batch_authorized], ['not_reserved', false]);
    const [row] = await ctx.asPostgres('SELECT import_status, import_reservation_id FROM email_outreach.content_reviews WHERE id = $1', [reviewId]);
    assert.deepEqual(row, { import_status: 'not_imported', import_reservation_id: null });
  });
});

test('a batch is bounded, all-or-nothing, one at a time and audited', async () => {
  await inTx(async (ctx) => {
    const { admin, asPostgres } = ctx;
    const reviewId = await readyReview(ctx);
    const pending = await F.addReview(asPostgres, F.contactNotPrimary, 'Saw your emergency roof repair page.');
    const tooMany = Array.from({ length: 26 }, (_, i) => `e0000000-0000-4000-8000-${String(i).padStart(12, '0')}`);
    assert.equal((await createBatch(admin, [])).code, 'invalid_request');
    assert.equal((await createBatch(admin, tooMany)).code, 'invalid_request');
    assert.equal((await createBatch(admin, [reviewId, reviewId])).code, 'invalid_request');
    assert.equal((await createBatch(admin, [reviewId, null])).code, 'invalid_request');
    assert.equal((await createBatch(admin, [reviewId], 0)).code, 'invalid_request');
    assert.equal((await createBatch(admin, [reviewId], 25)).code, 'invalid_request');
    assert.equal((await createBatch(admin, [reviewId], 4, ' ')).code, 'notes_required');
    const refused = await createBatch(admin, [reviewId, pending, F.OTHER_UUID]);
    assert.equal(refused.code, 'reviews_not_authorizable');
    assert.deepEqual(await asPostgres('SELECT id FROM email_outreach.import_batches'), [], 'all or nothing');
    const [event] = await asPostgres(`SELECT detail FROM email_outreach.admin_events WHERE detail->>'code' = 'reviews_not_authorizable'`);
    assert.deepEqual(event.detail.refused.sort(), [pending, F.OTHER_UUID].sort());

    const ok = await createBatch(admin, [reviewId], 24);
    assert.deepEqual([ok.status, ok.items, ok.sending_enabled], ['success', 1, false]);
    assert.equal((await createBatch(admin, [reviewId])).code, 'active_batch_exists');
    const [batch] = await asPostgres(`SELECT created_by, expires_at - created_at AS span FROM email_outreach.import_batches`);
    assert.equal(batch.created_by, 'admin-1');
    const audit = await asPostgres(`SELECT outcome, count(*)::int AS n FROM email_outreach.admin_events WHERE action = 'batch.create' GROUP BY 1 ORDER BY 1`);
    assert.deepEqual(audit, [{ outcome: 'rejected', n: 9 }, { outcome: 'success', n: 1 }]);
  });
});

test('a batch authorizes listing, reservation, final validation and the result, carrying its id', async () => {
  await inTx(async (ctx) => {
    const { admin, service } = ctx;
    const reviewId = await readyReview(ctx);
    const { batch_id: batchId } = await createBatch(admin, [reviewId]);
    const listed = await approvedContent(service);
    assert.deepEqual(listed.leads.map((l) => [l.review_id, l.batch_id, l.batch_authorized, l.email_eligible, l.eligibility_basis, l.consent_evidence_valid]),
      [[reviewId, batchId, true, true, 'b2b_policy', false]]);
    const reserved = await reserve(service, reviewId);
    assert.deepEqual([reserved.status, reserved.batch_id, reserved.eligibility_basis], ['reserved', batchId, 'b2b_policy']);
    assert.equal((await reserve(service, reviewId)).status, 'not_reserved', 'one reservation per opening');
    const validated = await validate(service, reviewId, reserved.reservation_id);
    assert.deepEqual([validated.status, validated.batch_id, validated.final_eligibility_validated], ['validated', batchId, true]);
    const result = await one(service('SELECT public.plw_outreach_record_import_result($1, $2, $3, $4, NULL) AS r',
      [reviewId, reserved.reservation_id, 'imported', F.INSTANTLY_LEAD]));
    assert.equal(result.status, 'success');
    const [{ r: batches }] = await admin('SELECT public.plw_outreach_admin_list_batches() AS r');
    assert.deepEqual([batches[0].state, batches[0].items[0].import_status], ['active', 'imported']);
  });
});

test('revocation stops listing, reservation and final validation at once, and keeps the record', async () => {
  await inTx(async (ctx) => {
    const { admin, service, asPostgres } = ctx;
    const first = await readyReview(ctx);
    const second = await secondReview(ctx);
    const { batch_id: batchId } = await createBatch(admin, [first, second]);
    const reserved = await reserve(service, first);

    assert.equal((await revokeBatch(admin, batchId, ' ')).code, 'reason_required');
    const revoked = await revokeBatch(admin, batchId);
    assert.deepEqual([revoked.status, revoked.in_flight, revoked.imported], ['success', 1, 0]);
    assert.equal((await validate(service, first, reserved.reservation_id)).status, 'blocked');
    assert.deepEqual(await reserve(service, second).then((r) => [r.status, r.batch_authorized]), ['not_reserved', false]);
    assert.equal((await approvedContent(service)).total_leads, 0);
    assert.equal((await revokeBatch(admin, batchId)).code, 'batch_already_revoked');
    assert.equal((await revokeBatch(admin, F.OTHER_UUID)).code, 'batch_not_found');

    // The in-flight import can still record what happened in Instantly, for reconciliation.
    const failed = await one(service('SELECT public.plw_outreach_record_import_result($1, $2, $3, NULL, $4) AS r',
      [first, reserved.reservation_id, 'import_failed', 'Stopped: batch revoked']));
    assert.equal(failed.reconciliation_required, true);

    const [batch] = await asPostgres('SELECT revoked_by, revoke_reason, notes FROM email_outreach.import_batches WHERE id = $1', [batchId]);
    assert.deepEqual(batch, { revoked_by: 'admin-1', revoke_reason: 'Paused to check a reply.', notes: 'First small batch, owner approved.' });
    assert.equal((await asPostgres('SELECT 1 FROM email_outreach.import_batch_items WHERE batch_id = $1', [batchId])).length, 2);

    const again = await createBatch(admin, [second]);
    assert.equal(again.status, 'success', 'a new batch can follow a revoked one');
    assert.equal((await reserve(service, second)).batch_id, again.batch_id);
  });
});

test('an expired batch authorizes nothing', async () => {
  await inTx(async (ctx) => {
    const reviewId = await readyReview(ctx);
    const [batch] = await ctx.asPostgres(`INSERT INTO email_outreach.import_batches (campaign_id, created_by, created_at, expires_at, notes)
      VALUES ($1, 'admin-1', now() - interval '3 hours', now() - interval '1 second', 'Old batch') RETURNING id`, [F.CAMPAIGN]);
    await ctx.asPostgres('INSERT INTO email_outreach.import_batch_items (batch_id, review_id) VALUES ($1, $2)', [batch.id, reviewId]);
    assert.equal((await approvedContent(ctx.service)).total_leads, 0);
    assert.equal((await reserve(ctx.service, reviewId)).batch_authorized, false);
    assert.equal((await createBatch(ctx.admin, [reviewId])).status, 'success', 'an expired batch is not active');
  });
});

test('losing eligibility after batching blocks the import; un-verifying a requirement is an emergency stop', async () => {
  await inTx(async (ctx) => {
    const { admin, service } = ctx;
    const first = await readyReview(ctx);
    const second = await secondReview(ctx);
    await createBatch(admin, [first, second]);
    const reserved = await reserve(service, first);
    await unsubscribe(service, 'owner@fixture-plumbing.test');
    assert.deepEqual(await reserve(service, second).then((r) => [r.status, r.batch_authorized]), ['not_reserved', true]);

    const stop = await decide(admin, 'requirement:mailbox_policy', 'unverified', null, 'Mailbox provider changed terms; stop.');
    assert.deepEqual([stop.status, stop.previous_status, stop.requirements_ready], ['success', 'verified', false]);
    assert.equal((await validate(service, first, reserved.reservation_id)).status, 'blocked');
    assert.equal((await approvedLeads(service)).total_leads, 0);
  });
});

test('batches change only by revocation, once; items and phone suppressions are append-only', async () => {
  await inTx(async (ctx) => {
    const { admin, asPostgres } = ctx;
    const reviewId = await readyReview(ctx);
    const { batch_id: id } = await createBatch(admin, [reviewId]);
    const refused = /append-only|only the addition of a revocation/;
    await assert.rejects(asPostgres(`UPDATE email_outreach.import_batches SET expires_at = now() + interval '30 days' WHERE id = $1`, [id]), refused);
    await assert.rejects(asPostgres(`UPDATE email_outreach.import_batches SET notes = 'changed' WHERE id = $1`, [id]), refused);
    await assert.rejects(asPostgres('DELETE FROM email_outreach.import_batches WHERE id = $1', [id]), refused);
    await assert.rejects(asPostgres('DELETE FROM email_outreach.import_batch_items'), refused);
    await assert.rejects(asPostgres('INSERT INTO email_outreach.import_batches (campaign_id, created_by, expires_at, notes) VALUES ($1, $2, now() + interval $$25 hours$$, $3)',
      [F.CAMPAIGN, 'admin-1', 'Too long']), /check constraint/);
    await revokeBatch(admin, id);
    await assert.rejects(asPostgres('UPDATE email_outreach.import_batches SET revoked_at = NULL, revoked_by = NULL, revoke_reason = NULL WHERE id = $1', [id]), refused);
    await asPostgres(`INSERT INTO email_outreach.phone_suppressions (phone, reason, source) VALUES ('8135550100', 'Asked not to call', 'fixture')`);
    await assert.rejects(asPostgres('DELETE FROM email_outreach.phone_suppressions'), refused);
    await assert.rejects(asPostgres(`UPDATE email_outreach.phone_suppressions SET reason = 'x'`), refused);
  });
});

// --- Telephone eligibility (manual calls) --------------------------------------------------------

const phone = (run, leadId) => one(run('SELECT email_outreach.phone_eligibility($1) AS r', [leadId]));
const doNotCall = (admin, leadId, reason = 'Owner asked us not to call.') =>
  one(admin('SELECT public.plw_outreach_admin_record_do_not_call($1, $2) AS r', [leadId, reason]));

test('phone eligibility ignores email consent, opt-outs and suppressions, and a do-not-call leaves email alone', async () => {
  await inTx(async ({ admin, service, asPostgres }) => {
    const callable = await phone(asPostgres, F.leadReady);
    assert.deepEqual([callable.eligible, callable.channel], [true, 'manual_call_only']);
    await unsubscribe(service, 'owner@fixture-roofing.test');
    await asPostgres(`UPDATE email_outreach.contacts SET consent_status = 'opted_out' WHERE id = $1`, [F.contactReady]);
    assert.equal((await phone(asPostgres, F.leadReady)).eligible, true, 'an email unsubscribe is not a do-not-call');
  });
  await inTx(async ({ admin, asPostgres }) => {
    await F.verifyPolicies(asPostgres);
    await qualify(admin, F.leadReady, F.contactReady);
    assert.equal((await doNotCall(admin, F.leadReady, ' ')).code, 'reason_required');
    const r = await doNotCall(admin, F.leadReady);
    assert.deepEqual([r.status, r.do_not_call], ['success', true]);
    const p = await phone(asPostgres, F.leadReady);
    assert.deepEqual([p.eligible, p.checks.filter((c) => !c.ok).map((c) => c.key)], [false, ['not_on_do_not_call']]);
    assert.equal((await eligibility(asPostgres, F.contactReady)).eligible, true, 'email is decided separately');
    assert.equal((await doNotCall(admin, F.leadReady)).code, 'already_do_not_call');
    const [row] = await asPostgres('SELECT phone, source FROM email_outreach.phone_suppressions');
    assert.deepEqual(row, { phone: F.READY_PHONE, source: 'manual_do_not_call:admin-1' });
    const [{ r: detail }] = await admin('SELECT public.plw_outreach_admin_lead_detail($1) AS r', [F.leadReady]);
    assert.equal(detail.phone_do_not_call, true);
  });
});

test('only valid US numbers of real US businesses are callable', async () => {
  await inTx(async ({ admin, asPostgres }) => {
    assert.deepEqual((await phone(asPostgres, F.leadNoConsent)).checks.find((c) => c.key === 'has_valid_us_phone').ok, false);
    assert.equal((await doNotCall(admin, F.leadNoConsent)).code, 'no_valid_phone');
    const foreign = await phone(asPostgres, F.leadForeign);
    assert.deepEqual(foreign.checks.filter((c) => !c.ok).map((c) => c.key), ['has_valid_us_phone', 'us_business']);
    assert.equal((await phone(asPostgres, F.leadTest)).eligible, false, 'internal test lead');
    assert.equal((await doNotCall(admin, F.OTHER_UUID)).code, 'lead_not_found');
    // asPostgres, not db.query: PGlite has one connection, held by this transaction.
    const rows = await asPostgres(`SELECT email_outreach.normalize_us_phone(p) AS n FROM unnest($1::text[]) p`,
      [['+1 (813) 555-0100', '813.555.0100', '18135550100', '1-813-555-0100', '555-0100', '0135550100', '8131555010', '+44 20 7946 0000', null]]);
    assert.deepEqual(rows.map((r) => r.n), ['8135550100', '8135550100', '8135550100', '8135550100', null, null, null, null, null]);
  });
});

// --- Policy decisions -----------------------------------------------------------------------------

test('policy decisions need notes and evidence, refuse made-up requirements and are audited', async () => {
  await inTx(async ({ admin, asPostgres }) => {
    assert.equal((await decide(admin, 'requirement:instantly_policy', 'verified', 'Instantly AUP 2026-12', '')).code, 'notes_required');
    assert.equal((await decide(admin, 'requirement:instantly_policy', 'verified', null)).code, 'evidence_required');
    assert.equal((await decide(admin, 'requirement:instantly_policy', 'approved')).code, 'invalid_request');
    assert.equal((await decide(admin, 'requirement:made_up', 'verified')).code, 'policy_key_unknown');
    assert.equal((await decide(admin, 'Contact_Source:FB', 'verified')).code, 'invalid_request');

    for (const key of F.REQUIREMENTS.slice(0, -1)) assert.equal((await decide(admin, key, 'verified')).requirements_ready, false);
    const last = await decide(admin, F.REQUIREMENTS.at(-1), 'verified');
    assert.deepEqual([last.status, last.requirements_ready, last.sending_enabled], ['success', true, false]);
    assert.equal((await decide(admin, 'contact_source:fb', 'rejected', 'Source terms unclear')).status, 'success', 'new source keys may be decided');

    const events = await asPostgres(`SELECT outcome, detail->>'key' AS key, detail->>'previous_status' AS prev
      FROM email_outreach.admin_events WHERE action = 'policy.decide' AND outcome = 'success' ORDER BY id`);
    assert.equal(events.length, 7);
    assert.ok(events.every((e) => e.prev === 'unverified'));
    const [{ r: overview }] = await admin('SELECT public.plw_outreach_admin_overview() AS r');
    assert.deepEqual(overview.policy, { ready: true, required: 6, verified: 6 });
  });
});

test('the policy list shows every requirement and the sources actually seen', async () => {
  await inTx(async ({ admin, asPostgres }) => {
    await asPostgres('UPDATE email_outreach.contacts SET source = NULL WHERE id = $1', [F.contactLowScore]);
    const [{ r }] = await admin('SELECT public.plw_outreach_admin_policy_checks() AS r');
    const byKey = Object.fromEntries(r.rows.map((row) => [row.key, row]));
    assert.equal(r.ready, false);
    for (const key of F.REQUIREMENTS) assert.deepEqual([byKey[key].required, byKey[key].status], [true, 'unverified'], key);
    assert.deepEqual([byKey['contact_source:fb'].records, byKey['contact_source:fb'].decidable], [1, true]);
    assert.deepEqual([byKey['contact_source:fb'].status, /Meta forbids automated collection/.test(byKey['contact_source:fb'].label)], ['unverified', true]);
    assert.deepEqual([byKey['contact_source:unknown'].records, byKey['contact_source:unknown'].decidable], [1, false]);
    assert.equal(byKey['lead_source:outscraper'].records, 7);
    assert.equal(byKey['lead_source:manual_e2e_test'], undefined, 'internal test sources are not offered');
  });
});

// --- Privileges -----------------------------------------------------------------------------------

test('no API role can read or change the new tables; service_role gets only the fixed decisions', async () => {
  const { rows } = await db.query(`
    SELECT t, r FROM unnest(ARRAY['policy_checks', 'import_batches', 'import_batch_items', 'phone_suppressions']) t
    CROSS JOIN unnest(ARRAY['anon', 'authenticated', 'service_role']) r
    WHERE has_table_privilege(r, 'email_outreach.' || t, 'SELECT,INSERT,UPDATE,DELETE')`);
  assert.deepEqual(rows, []);
  const fns = await db.query(`
    SELECT p.proname, has_function_privilege('service_role', p.oid, 'EXECUTE') AS service,
           has_function_privilege('authenticated', p.oid, 'EXECUTE') AS authenticated,
           has_function_privilege('anon', p.oid, 'EXECUTE') AS anon
    FROM pg_proc p WHERE p.pronamespace = 'email_outreach'::regnamespace
      AND p.proname IN ('email_eligibility', 'is_email_eligible', 'email_basis', 'active_batch_for', 'auto_qualify_lead',
        'auto_validate_review', 'content_rule_failures', 'phone_eligibility', 'policy_key_verified', 'approve_lead', 'review_content')
    ORDER BY 1`);
  assert.deepEqual(fns.rows.map((f) => [f.proname, f.service, f.authenticated, f.anon]), [
    ['active_batch_for', true, false, false],
    ['approve_lead', false, false, false],
    ['auto_qualify_lead', true, false, false],
    ['auto_validate_review', true, false, false],
    ['content_rule_failures', false, false, false],
    ['email_basis', true, false, false],
    ['email_eligibility', true, false, false],
    ['is_email_eligible', true, false, false],
    ['phone_eligibility', false, false, false],
    ['policy_key_verified', false, false, false],
    ['review_content', false, false, false],
  ]);
});
