// Automatic hourly import batches (migration 20261222120000), on the real migrations (PGlite). Fictional
// fixtures only; nothing reaches Instantly or sends email.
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
const qualify = (admin, leadId, contactId) =>
  one(admin('SELECT public.plw_outreach_admin_approve_lead($1, $2, $3) AS r', [leadId, contactId, 'Checked website: active business.']));
const content = (contactId, opening = F.READY_OPENING, extra = {}) => ({
  test_mode: false, content_validated: true, content_approved: false, sending_enabled: false,
  requires_manual_review: false, ready_for_import: false, campaign_id: F.CAMPAIGN, contact_id: contactId,
  personalizedOpening: opening, evidence_used: ['Website lists 24/7 emergency roof repair'], validation_warnings: [],
  ...extra,
});
const storeContent = (service, payload) => one(service('SELECT public.plw_outreach_store_content($1::jsonb) AS r', [JSON.stringify(payload)]));
const autoBatch = (asPostgres) => one(asPostgres('SELECT email_outreach.auto_authorize_batch() AS r'));
const createBatch = (admin, ids, hours = 4, notes = 'First small batch, owner approved.') =>
  one(admin('SELECT public.plw_outreach_admin_create_import_batch($1, $2, $3) AS r', [ids, hours, notes]));
const revokeBatch = (admin, id, reason = 'Paused to check a reply.') =>
  one(admin('SELECT public.plw_outreach_admin_revoke_import_batch($1, $2) AS r', [id, reason]));
const reserve = (service, reviewId) => one(service('SELECT public.plw_outreach_reserve_import($1) AS r', [reviewId]));
const validate = (service, reviewId, reservationId) =>
  one(service('SELECT public.plw_outreach_validate_import($1, $2) AS r', [reviewId, reservationId]));
const approvedContent = (service) => one(service('SELECT public.plw_outreach_get_approved_content() AS r'));
const unsubscribe = (service, email) =>
  one(service('SELECT public.plw_outreach_record_unsubscribe($1, $2, $3, now()) AS r', [email, F.CAMPAIGN, 'lead_unsubscribed']));
const batches = (asPostgres) =>
  asPostgres(`SELECT b.id, b.created_by, b.revoked_at, round(extract(epoch FROM b.expires_at - b.created_at) / 60)::int AS minutes,
                     array_agg(i.review_id ORDER BY i.review_id) AS items
              FROM email_outreach.import_batches b JOIN email_outreach.import_batch_items i ON i.batch_id = b.id
              GROUP BY b.id ORDER BY b.created_at`);

async function readyReview({ admin, service }) {
  await qualify(admin, F.leadReady, F.contactReady);
  const stored = await storeContent(service, content(F.contactReady));
  assert.equal(stored.review_status, 'approved');
  return stored.review_id;
}

async function secondReview({ admin, service }) {
  await qualify(admin, F.leadNoConsent, F.contactNoConsent);
  const opening = 'Noticed your plumbers list 24/7 emergency repairs, which few shops nearby still offer.';
  return (await storeContent(service, content(F.contactNoConsent, opening))).review_id;
}

test('with nothing approved, no batch is created', async () => {
  await inTx(async ({ asPostgres }) => {
    const r = await autoBatch(asPostgres);
    assert.deepEqual([r.status, r.reason, r.sending_enabled], ['skipped', 'no_authorizable_openings', false]);
    assert.deepEqual(await asPostgres('SELECT id FROM email_outreach.import_batches'), []);
  });
});

test('approved, eligible openings get a 50-minute system batch that Workflow 03 can list, reserve and validate', async () => {
  await inTx(async (ctx) => {
    const first = await readyReview(ctx);
    const second = await secondReview(ctx);
    const r = await autoBatch(ctx.asPostgres);
    assert.deepEqual([r.status, r.items, r.sending_enabled], ['success', 2, false]);

    const [batch] = await batches(ctx.asPostgres);
    assert.deepEqual([batch.created_by, batch.minutes, batch.revoked_at, batch.items], ['system:auto_batch', 50, null, [first, second].sort()]);
    const audit = await ctx.asPostgres(`SELECT actor_id, outcome, detail->>'automatic' AS automatic FROM email_outreach.admin_events WHERE action = 'batch.create'`);
    assert.deepEqual(audit, [{ actor_id: 'system:auto_batch', outcome: 'success', automatic: 'true' }]);

    const listed = await approvedContent(ctx.service);
    assert.deepEqual(listed.leads.map((l) => [l.batch_id, l.batch_authorized]).sort(), [[r.batch_id, true], [r.batch_id, true]]);
    const reserved = await reserve(ctx.service, first);
    assert.deepEqual([reserved.status, reserved.batch_id], ['reserved', r.batch_id]);
    const validated = await validate(ctx.service, first, reserved.reservation_id);
    assert.deepEqual([validated.status, validated.final_eligibility_validated], ['validated', true]);
  });
});

test('one batch at a time: an active batch (automatic or an administrator\'s) is left alone', async () => {
  await inTx(async (ctx) => {
    const first = await readyReview(ctx);
    assert.equal((await autoBatch(ctx.asPostgres)).status, 'success');
    const again = await autoBatch(ctx.asPostgres);
    assert.deepEqual([again.status, again.reason], ['skipped', 'active_batch_exists']);
    assert.equal((await createBatch(ctx.admin, [first])).code, 'active_batch_exists', 'an administrator revokes the automatic batch first');
    assert.equal((await batches(ctx.asPostgres)).length, 1);
  });
  await inTx(async (ctx) => {
    const first = await readyReview(ctx);
    await secondReview(ctx);
    const manual = await createBatch(ctx.admin, [first]);
    assert.equal(manual.status, 'success');
    assert.equal((await autoBatch(ctx.asPostgres)).reason, 'active_batch_exists');
    assert.deepEqual((await batches(ctx.asPostgres)).map((b) => b.created_by), ['admin-1']);
  });
});

test('after a revocation or expiry, the next hour batches what is still waiting; a revoked batch stops its items', async () => {
  await inTx(async (ctx) => {
    const first = await readyReview(ctx);
    const { batch_id: batchId } = await autoBatch(ctx.asPostgres);
    await revokeBatch(ctx.admin, batchId);
    assert.deepEqual(await reserve(ctx.service, first).then((r) => [r.status, r.batch_authorized]), ['not_reserved', false]);
    const next = await autoBatch(ctx.asPostgres);
    assert.equal(next.status, 'success', 'revoking stops one batch; unscheduling the cron job stops new ones');
    assert.equal((await reserve(ctx.service, first)).batch_id, next.batch_id);
  });
  await inTx(async (ctx) => {
    const first = await readyReview(ctx);
    const [old] = await ctx.asPostgres(`INSERT INTO email_outreach.import_batches (campaign_id, created_by, created_at, expires_at, notes)
      VALUES ($1, 'system:auto_batch', now() - interval '2 hours', now() - interval '1 second', 'Expired automatic batch') RETURNING id`, [F.CAMPAIGN]);
    await ctx.asPostgres('INSERT INTO email_outreach.import_batch_items (batch_id, review_id) VALUES ($1, $2)', [old.id, first]);
    const r = await autoBatch(ctx.asPostgres);
    assert.equal(r.status, 'success');
    assert.deepEqual((await batches(ctx.asPostgres)).map((b) => b.items), [[first], [first]]);
  });
});

test('never batches an opening waiting for a person, an imported or reserved one, or a suppressed contact', async () => {
  await inTx(async (ctx) => {
    await qualify(ctx.admin, F.leadReady, F.contactReady);
    const flagged = await storeContent(ctx.service, content(F.contactReady, F.READY_OPENING, { requires_manual_review: true }));
    assert.equal(flagged.review_status, 'pending_review');
    assert.equal((await autoBatch(ctx.asPostgres)).reason, 'no_authorizable_openings');
  });
  await inTx(async (ctx) => {
    const first = await readyReview(ctx);
    await unsubscribe(ctx.service, (await ctx.asPostgres('SELECT email FROM email_outreach.content_reviews WHERE id = $1', [first]))[0].email);
    assert.equal((await autoBatch(ctx.asPostgres)).reason, 'no_authorizable_openings');
  });
  await inTx(async (ctx) => {
    const first = await readyReview(ctx);
    await ctx.asPostgres(`UPDATE email_outreach.content_reviews SET import_status = 'imported', instantly_lead_id = $2, imported_at = now() WHERE id = $1`,
      [first, F.INSTANTLY_LEAD]);
    assert.equal((await autoBatch(ctx.asPostgres)).reason, 'no_authorizable_openings');
  });
});

const autoApprove = (asPostgres) => one(asPostgres('SELECT email_outreach.auto_approve_flagged() AS r'));
const flaggedReview = async ({ admin, service }, leadId = F.leadReady, contactId = F.contactReady) => {
  await qualify(admin, leadId, contactId);
  const stored = await storeContent(service, content(contactId, 'Premium Roofing is open 24 hours with a 4.9 rating across 547 reviews.', {
    requires_manual_review: true, validation_warnings: ['evidence_not_in_facts: opening_hours', 'Workflow requested manual review.'],
  }));
  assert.equal(stored.review_status, 'pending_review');
  return stored.review_id;
};

test('flagged openings are approved as written, audited, then batched like any approved opening', async () => {
  await inTx(async (ctx) => {
    const id = await flaggedReview(ctx);
    const r = await autoApprove(ctx.asPostgres);
    assert.deepEqual([r.approved, r.still_pending, r.sending_enabled], [1, 0, false]);
    const [row] = await ctx.asPostgres('SELECT review_status, reviewed_by, personalized_opening FROM email_outreach.content_reviews WHERE id = $1', [id]);
    assert.deepEqual([row.review_status, row.reviewed_by], ['approved', 'system:auto_approve_all']);
    assert.match(row.personalized_opening, /547 reviews/, 'the opening is kept exactly as written');
    const audit = await ctx.asPostgres(`SELECT actor_id, outcome, detail->>'automatic' AS automatic FROM email_outreach.admin_events
      WHERE action = 'content.review' AND target_id = $1`, [id]);
    assert.deepEqual(audit, [{ actor_id: 'system:auto_approve_all', outcome: 'success', automatic: 'true' }]);
    assert.equal((await autoApprove(ctx.asPostgres)).approved, 0, 'nothing left to approve');

    const batch = await autoBatch(ctx.asPostgres);
    assert.deepEqual([batch.status, batch.items], ['success', 1]);
  });
});

test('a flagged opening for a contact that is no longer eligible stays pending; a rejection is never undone', async () => {
  await inTx(async (ctx) => {
    const id = await flaggedReview(ctx);
    const [{ email }] = await ctx.asPostgres('SELECT email FROM email_outreach.content_reviews WHERE id = $1', [id]);
    await unsubscribe(ctx.service, email);
    const r = await autoApprove(ctx.asPostgres);
    assert.deepEqual([r.approved, r.still_pending], [0, 1]);
    const [row] = await ctx.asPostgres('SELECT review_status FROM email_outreach.content_reviews WHERE id = $1', [id]);
    assert.equal(row.review_status, 'pending_review');
    assert.equal((await autoBatch(ctx.asPostgres)).reason, 'no_authorizable_openings');
  });
  await inTx(async (ctx) => {
    const id = await flaggedReview(ctx);
    const [{ personalized_opening: text }] = await ctx.asPostgres('SELECT personalized_opening FROM email_outreach.content_reviews WHERE id = $1', [id]);
    await ctx.asPostgres(`SELECT email_outreach.review_content($1, 'rejected', 'admin-1', 'Wrong business.', $2)`, [id, text]);
    assert.equal((await autoApprove(ctx.asPostgres)).approved, 0);
    const [row] = await ctx.asPostgres('SELECT review_status FROM email_outreach.content_reviews WHERE id = $1', [id]);
    assert.equal(row.review_status, 'rejected');
  });
});

test('no API role can run either function; both are postgres-owned definer functions', async () => {
  await inTx(async ({ asPostgres }) => {
    for (const fn of ['email_outreach.auto_authorize_batch()', 'email_outreach.auto_approve_flagged()']) {
      const rows = await asPostgres(`
        SELECT r AS role, has_function_privilege(r, $1, 'EXECUTE') AS can
        FROM unnest(ARRAY['anon', 'authenticated', 'service_role']) r ORDER BY 1`, [fn]);
      assert.deepEqual(rows.map((x) => x.can), [false, false, false], fn);
      const [def] = await asPostgres(`SELECT p.prosecdef, pg_get_userbyid(p.proowner) AS owner FROM pg_proc p
        WHERE p.oid = $1::regprocedure`, [fn]);
      assert.deepEqual(def, { prosecdef: true, owner: 'postgres' }, fn);
    }
  });
});
