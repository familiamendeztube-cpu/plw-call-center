// plw-outreach-api (the n8n gateway): request and answer checks with a fake database, then the
// workflows end to end (01 store → 02 content → batch → 03 import → 04 unsubscribe) through the real
// handlers and the real database functions as service_role (PGlite). Fictional data; no network.
import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { handleApiRequest, CAMPAIGN_ID } from '../../supabase/functions/plw-outreach-api/handlers.js';
import { createTestDatabase } from './testDatabase.mjs';
import { seedOutreachFixtures, inTransaction, F } from './outreachFixtures.mjs';

const REVIEW = '11111111-1111-4111-8111-111111111111';
const RESERVATION = '22222222-2222-4222-8222-222222222222';
const BATCH = '33333333-3333-4333-8333-333333333333';
const CONTACT = '44444444-4444-4444-8444-444444444444';
const BASE = '/functions/v1/plw-outreach-api';

const call = (route, { method = 'POST', body, rpc, contentType = 'application/json', raw } = {}) =>
  handleApiRequest({
    method,
    pathname: BASE + route,
    contentType: method === 'POST' ? contentType : null,
    contentLength: null,
    readBody: async () => raw ?? JSON.stringify(body ?? {}),
    rpc,
  });
const answering = (data, calls = []) => async (name, args) => {
  calls.push({ name, args });
  return { ok: true, data };
};
const contentBody = (extra = {}) => ({
  test_mode: false, content_validated: true, content_approved: false, sending_enabled: false, requires_manual_review: false,
  ready_for_import: false, campaign_id: CAMPAIGN_ID, contact_id: CONTACT, personalizedOpening: F.READY_OPENING,
  evidence_used: ['Website lists 24/7 emergency roof repair'], validation_warnings: [], ...extra,
});

// --- Requests ---------------------------------------------------------------------------------

test('routing, methods, content type, size and JSON are checked before the database', async () => {
  const calls = [];
  const rpc = answering({ status: 'success' }, calls);
  assert.equal((await call('/nope', { rpc })).status, 404);
  assert.equal((await call('/leads', { method: 'GET', rpc })).status, 405);
  assert.equal((await call('/content/approved', { method: 'POST', rpc })).status, 405);
  assert.equal((await call('/leads', { rpc, contentType: 'text/plain' })).status, 415);
  assert.equal((await call('/leads', { rpc, raw: 'x'.repeat(131073) })).status, 413);
  assert.equal((await call('/leads', { rpc, raw: '{' })).status, 400);
  assert.equal(calls.length, 0);
});

test('content: requires_manual_review must be a boolean and is passed on as sent', async () => {
  for (const flag of [undefined, 'false', null, 1]) {
    const calls = [];
    const r = await call('/content/reviews', { body: contentBody({ requires_manual_review: flag }), rpc: answering({}, calls) });
    assert.equal(r.status, 400, String(flag));
    assert.equal(calls.length, 0);
  }
  for (const flag of [true, false]) {
    const calls = [];
    await call('/content/reviews', { body: contentBody({ requires_manual_review: flag }), rpc: answering({}, calls) });
    assert.equal(calls[0].name, 'plw_outreach_store_content');
    assert.equal(calls[0].args.payload.requires_manual_review, flag);
    assert.equal(calls[0].args.payload.sending_enabled, false);
  }
  const forced = [];
  await call('/content/reviews', { body: contentBody({ sending_enabled: true }), rpc: answering({}, forced) });
  assert.equal(forced.length, 0, 'a request to enable sending never reaches the database');
});

test('reservation and validation identifiers are normalized; the unsubscribe contract is unchanged', async () => {
  const calls = [];
  await call('/import/reserve', { body: { review_id: REVIEW.toUpperCase() }, rpc: answering({}, calls) });
  assert.deepEqual(calls[0].args, { p_review_id: REVIEW });
  assert.equal((await call('/import/reserve', { body: { review_id: REVIEW, batch_id: BATCH }, rpc: answering({}) })).status, 400,
    'the workflow cannot choose a batch');
  const unsub = { email: ' Owner@Fixture.test ', campaign_id: CAMPAIGN_ID, event_type: 'lead_unsubscribed', event_timestamp: '2026-12-15T10:00:00Z' };
  const u = [];
  await call('/suppressions/unsubscribe', { body: unsub, rpc: answering({}, u) });
  assert.deepEqual(u[0].args, { p_email: 'owner@fixture.test', p_campaign_id: CAMPAIGN_ID, p_event_type: 'lead_unsubscribed', p_event_timestamp: '2026-12-15T10:00:00.000Z' });
  assert.equal((await call('/suppressions/unsubscribe', { body: { ...unsub, extra: 1 }, rpc: answering({}) })).status, 400);
  assert.equal((await call('/suppressions/unsubscribe', { body: { ...unsub, event_type: 'reply' }, rpc: answering({}) })).status, 400);
});

test('reply opt-out: exactly four fields, its own event type, and the same answer check as an unsubscribe', async () => {
  const optout = { email: ' Owner@Fixture.test ', campaign_id: CAMPAIGN_ID, event_type: 'reply_optout', event_timestamp: '2026-12-15T10:00:00Z' };
  const calls = [];
  await call('/suppressions/reply-optout', { body: optout, rpc: answering({}, calls) });
  assert.deepEqual(calls[0], { name: 'plw_outreach_record_reply_optout',
    args: { p_email: 'owner@fixture.test', p_campaign_id: CAMPAIGN_ID, p_event_timestamp: '2026-12-15T10:00:00.000Z' } });
  for (const bad of [{ ...optout, extra: 1 }, { ...optout, event_type: 'lead_unsubscribed' }, { ...optout, campaign_id: CONTACT },
    { ...optout, email: 'not-an-email' }, { ...optout, event_timestamp: new Date(Date.now() + 3600000).toISOString() }]) {
    const none = [];
    assert.equal((await call('/suppressions/reply-optout', { body: bad, rpc: answering({}, none) })).status, 400, JSON.stringify(bad));
    assert.equal(none.length, 0);
  }
  assert.equal((await call('/suppressions/reply-optout', { body: optout, rpc: answering({ status: 'success', email: 'owner@fixture.test' }) })).status,
    502, 'an answer that does not confirm the suppression is refused');
});

test('replies: exactly eight fields, an Instantly Unibox link or none, and an answer that never enables sending', async () => {
  const body = { event_type: 'reply_received', campaign_id: CAMPAIGN_ID, email: ' Owner@Fixture.test ', event_timestamp: '2026-12-15T10:00:00Z',
    subject: 'Re: Quick question', snippet: 'Yes, tell me more.', unibox_url: 'https://app.instantly.ai/app/unibox?thread=x', signal: 'reply' };
  const calls = [];
  const ok = { status: 'success', reply_id: REVIEW, email: 'owner@fixture.test', matched: true, handoff: { status: 'not_applicable', code: null },
    sending_enabled: false };
  assert.deepEqual((await call('/replies', { body, rpc: answering(ok, calls) })).body, ok);
  assert.deepEqual(calls[0], { name: 'plw_outreach_record_reply', args: { p_email: 'owner@fixture.test', p_campaign_id: CAMPAIGN_ID,
    p_event_timestamp: '2026-12-15T10:00:00.000Z', p_subject: body.subject, p_snippet: body.snippet, p_unibox_url: body.unibox_url, p_signal: 'reply' } });
  for (const signal of ['ambiguous', 'interested', 'demo', 'call']) {
    assert.equal((await call('/replies', { body: { ...body, unibox_url: null, signal }, rpc: answering(ok) })).status, 200, signal);
  }
  const { signal: _signal, ...missing } = body;
  for (const bad of [{ ...body, extra: 1 }, missing, { ...body, event_type: 'reply_optout' }, { ...body, campaign_id: CONTACT },
    { ...body, unibox_url: 'https://evil.test/app.instantly.ai/' }, { ...body, signal: 'optout' }, { ...body, snippet: 'x'.repeat(2001) },
    { ...body, subject: null }, { ...body, email: 'not-an-email' }]) {
    const none = [];
    assert.equal((await call('/replies', { body: bad, rpc: answering(ok, none) })).status, 400, JSON.stringify(bad).slice(0, 120));
    assert.equal(none.length, 0);
  }
  for (const wrong of [{ ...ok, sending_enabled: true }, { ...ok, email: 'other@fixture.test' }, { ...ok, status: 'duplicate' },
    { ...ok, matched: 'yes' }, { ...ok, handoff: undefined }, { ...ok, handoff: { status: 'maybe', code: null } },
    { ...ok, status: 'duplicate', reply_id: null, handoff: { status: 'success', code: null } }]) {
    assert.equal((await call('/replies', { body, rpc: answering(wrong) })).status, 502, JSON.stringify(wrong));
  }
});

test('a lead is stored with approved_for_outreach forced false and a low score demoted', async () => {
  const calls = [];
  await call('/leads', {
    body: { google_place_id: 'p1', business_name: 'X', contacts: [], lead_score: 40, status: 'pending_review', approved_for_outreach: true, ai_analysis: { approved_for_outreach: true } },
    rpc: answering({ status: 'success' }, calls),
  });
  const p = calls[0].args.payload;
  assert.deepEqual([p.approved_for_outreach, p.ai_analysis.approved_for_outreach, p.status], [false, false, 'low_priority']);
});

// --- Answers ------------------------------------------------------------------------------------

test('approved leads must each carry an email basis; an opted-out contact is never accepted', async () => {
  const lead = { approved_for_outreach: true, email_eligible: true, eligibility_basis: 'b2b_policy', consent_status: 'unknown',
    verification_status: 'RECEIVING', verification_details: 'Verified' };
  const get = (leads) => call('/leads/approved', { method: 'GET', rpc: answering({ status: 'success', sending_enabled: false, total_leads: leads.length, leads }) });
  assert.equal((await get([lead])).status, 200, 'B2B policy basis without consent');
  for (const bad of [{ email_eligible: false }, { eligibility_basis: 'scraped' }, { eligibility_basis: null }, { consent_status: 'opted_out' },
    { approved_for_outreach: false }, { verification_status: 'INVALID' }, { verification_status: null }]) {
    assert.equal((await get([{ ...lead, ...bad }])).status, 502, JSON.stringify(bad));
  }
  // Wider email rule: the database's email_eligible decides; a catch-all/role or a website-listed free-mail address passes.
  for (const ok of [{ verification_details: 'Catch All' }, { verification_details: 'Role' },
    { email: 'owner@gmail.com', verification_status: 'UNKNOWN', verification_details: '' }]) {
    assert.equal((await get([{ ...lead, ...ok }])).status, 200, JSON.stringify(ok));
  }
  assert.equal((await get(Array(25).fill(lead))).status, 200, 'up to 25 a run (migration 20261225120000)');
  assert.equal((await get(Array(26).fill(lead))).status, 502, 'more than 25 a run');
});

test('approved content must be batch-authorized and eligible; consent is reported, not required', async () => {
  const row = { campaign_id: CAMPAIGN_ID, review_status: 'approved', import_status: 'not_imported', approved_for_outreach: true,
    consent_status: 'unknown', consent_evidence_valid: false, email_eligible: true, eligibility_basis: 'b2b_policy',
    batch_authorized: true, batch_id: BATCH, verification_status: 'RECEIVING', sending_enabled: false, review_id: REVIEW,
    email: 'owner@fixture.test', personalizedOpening: F.READY_OPENING };
  const get = (leads) => call('/content/approved', { method: 'GET', rpc: answering({ status: 'success', sending_enabled: false, total_leads: leads.length, leads }) });
  assert.equal((await get([row])).status, 200);
  for (const bad of [{ batch_authorized: false }, { batch_id: null }, { batch_id: 'nope' }, { email_eligible: false },
    { eligibility_basis: undefined }, { consent_evidence_valid: 'yes' }, { sending_enabled: true }, { consent_status: 'opted_out' },
    { verification_status: 'INVALID' }]) {
    assert.equal((await get([{ ...row, ...bad }])).status, 502, JSON.stringify(bad));
  }
  assert.equal((await get([{ ...row, email: 'owner@gmail.com', verification_status: 'UNKNOWN' }])).status, 200, 'website-listed free mail');
});

test('the content answer must be consistent: approved only with no failures', async () => {
  const answer = (data) => call('/content/reviews', { body: contentBody(), rpc: answering({ status: 'success', review_id: REVIEW, contact_id: CONTACT, ready_for_import: false, sending_enabled: false, ...data }) });
  const ok = await answer({ review_status: 'approved', content_approved: true, auto_approved: true, validation_failures: [] });
  assert.deepEqual([ok.status, ok.body.review_status, ok.body.requires_manual_review, ok.body.sending_enabled], [200, 'approved', false, false]);
  const pending = await answer({ review_status: 'pending_review', content_approved: false, auto_approved: false, validation_failures: ['has_warnings'] });
  assert.deepEqual([pending.status, pending.body.requires_manual_review, pending.body.validation_failures], [200, true, ['has_warnings']]);
  for (const bad of [
    { review_status: 'approved', content_approved: true, auto_approved: true, validation_failures: ['has_warnings'] },
    { review_status: 'pending_review', content_approved: false, auto_approved: false, validation_failures: [] },
    { review_status: 'approved', content_approved: false, auto_approved: true, validation_failures: [] },
    { review_status: 'imported', content_approved: true, auto_approved: true, validation_failures: [] },
    { review_status: 'approved', content_approved: true, auto_approved: true, validation_failures: [], sending_enabled: true },
  ]) assert.equal((await answer(bad)).status, 502, JSON.stringify(bad));
});

test('reservation and final validation answers must name the authorizing batch', async () => {
  const reserved = { status: 'reserved', review_id: REVIEW, contact_id: CONTACT, campaign_id: CAMPAIGN_ID, reservation_id: RESERVATION,
    batch_id: BATCH, batch_authorized: true, eligibility_basis: 'b2b_policy', email: 'o@f.test', domain: 'f.test', business_name: 'F',
    personalizedOpening: 'Hi.', import_status: 'importing', import_reserved: true, ready_for_import: false, sending_enabled: false };
  const reserve = (data) => call('/import/reserve', { body: { review_id: REVIEW }, rpc: answering(data) });
  assert.equal((await reserve(reserved)).body.batch_id, BATCH);
  assert.equal((await reserve({ ...reserved, batch_id: undefined })).status, 502);
  assert.equal((await reserve({ ...reserved, batch_authorized: false })).status, 502);
  const refused = await reserve({ status: 'not_reserved', review_id: REVIEW, import_reserved: false, batch_authorized: false, ready_for_import: false, sending_enabled: false });
  assert.deepEqual([refused.status, refused.body.status, refused.body.batch_authorized], [200, 'not_reserved', false]);

  const validated = { ...reserved, status: 'validated', reservation_validated: true, final_eligibility_validated: true };
  const validate = (data) => call('/import/validate', { body: { review_id: REVIEW, reservation_id: RESERVATION }, rpc: answering(data) });
  assert.equal((await validate(validated)).body.batch_id, BATCH);
  assert.equal((await validate({ ...validated, eligibility_basis: 'none' })).status, 502);
  const blocked = await validate({ status: 'blocked', review_id: REVIEW, reservation_id: RESERVATION, final_eligibility_validated: false, ready_for_import: false, sending_enabled: false });
  assert.deepEqual([blocked.body.status, blocked.body.batch_authorized, blocked.body.final_eligibility_validated], ['blocked', false, false]);
});

test('a lead counts as qualified only when the database says so twice; database failures are 502', async () => {
  const store = (data) => call('/leads', { body: { google_place_id: 'p', business_name: 'B', contacts: [] }, rpc: answering(data) });
  assert.equal((await store({ status: 'success', auto_qualified: true, approved_for_outreach: true })).body.auto_qualified, true);
  assert.equal((await store({ status: 'success', auto_qualified: true, approved_for_outreach: false })).body.approved_for_outreach, false);
  assert.equal((await store({ status: 'weird' })).status, 502);
  const down = await call('/content/approved', { method: 'GET', rpc: async () => ({ ok: false }) });
  assert.deepEqual([down.status, down.body.error], [502, 'Approved content retrieval failed']);
});

test('the Deno shell keeps the constant-time token check and sends no client-chosen headers', () => {
  const shell = readFileSync(new URL('../../supabase/functions/plw-outreach-api/index.ts', import.meta.url), 'utf8');
  assert.match(shell, /X-PLW-Outreach-Token/);
  assert.match(shell, /expected\.length < 32/);
  assert.match(shell, /mismatch \|= u\[i\] \^ v\[i\]/);
  assert.doesNotMatch(shell, /console\.(log|error)/, 'logs nothing');
  assert.doesNotMatch(shell, /req\.headers\.get\('(apikey|authorization)'\)/i, 'never forwards the caller\'s keys');
});

// --- End to end on the real database functions -----------------------------------------------

let db;
before(async () => {
  db = await createTestDatabase();
  await seedOutreachFixtures(db);
});
after(async () => {
  await db?.close();
});

/** PostgREST stand-in: named arguments, as service_role; a database error is a failed call. */
const dbRpc = (service) => async (name, args) => {
  const entries = Object.entries(args);
  const params = entries.map(([, v]) => (v !== null && typeof v === 'object' && !Array.isArray(v) ? JSON.stringify(v) : v));
  const named = entries.map(([k, v], i) => `${k} => $${i + 1}${v !== null && typeof v === 'object' && !Array.isArray(v) ? '::jsonb' : ''}`);
  try {
    const [{ r }] = await service(`SELECT public.${name}(${named.join(', ')}) AS r`, params);
    return { ok: true, data: r };
  } catch {
    return { ok: false };
  }
};
const api = (service) => (route, opts = {}) => call(route, { ...opts, rpc: dbRpc(service) });
const workflowLead = (n) => ({
  google_place_id: `fixture-wf-place-${n}`, business_name: `Fixture Workflow ${n}`, business_category: 'Roofing contractor',
  website: `https://fixture-wf-${n}.test`, domain: `fixture-wf-${n}.test`, phone: '(813) 555-0120', city: 'Tampa', state: 'FL',
  country: 'US', lead_score: 78, status: 'pending_review', selected_email: `owner@fixture-wf-${n}.test`, ai_analysis: { summary: 'Fictional' },
  contacts: [{ email: `owner@fixture-wf-${n}.test`, full_name: 'Fixture Owner', job_title: 'Owner', source: `https://fixture-wf-${n}.test/contact`,
    verification_status: 'RECEIVING', verification_details: 'Verified' }],
});
const batch = (admin, ids) => admin('SELECT public.plw_outreach_admin_create_import_batch($1, 4, $2) AS r', [ids, 'Workflow test batch.']).then((x) => x[0].r);

test('workflows 01→03: a stored lead is qualified, its clean opening approved, and imported only through a batch', async () => {
  await inTransaction(db, async ({ service, admin, asPostgres }) => {
    const n8n = api(service);
    await F.verifyPolicies(asPostgres);
    const stored = await n8n('/leads', { body: workflowLead(1) });
    assert.deepEqual([stored.status, stored.body.auto_qualified], [200, true]);
    assert.deepEqual((await n8n('/leads/check', { body: { place_ids: ['fixture-wf-place-1', 'other'] } })).body.existing_place_ids, ['fixture-wf-place-1']);
    assert.equal((await n8n('/leads', { body: workflowLead(1) })).body.status, 'duplicate');

    const leads = await n8n('/leads/approved', { method: 'GET' });
    const lead = leads.body.leads.find((l) => l.domain === 'fixture-wf-1.test');
    assert.deepEqual([leads.status, lead.eligibility_basis, lead.consent_status], [200, 'b2b_policy', 'unknown']);

    const content = await n8n('/content/reviews', { body: contentBody({ contact_id: lead.contact_id }) });
    assert.deepEqual([content.status, content.body.review_status, content.body.auto_approved], [200, 'approved', true]);
    assert.equal((await n8n('/leads/approved', { method: 'GET' })).body.leads.some((l) => l.domain === 'fixture-wf-1.test'), false, 'one opening per business');

    assert.equal((await n8n('/content/approved', { method: 'GET' })).body.total_leads, 0, 'nothing to import without a batch');
    assert.equal((await n8n('/import/reserve', { body: { review_id: content.body.review_id } })).body.batch_authorized, false);
    const created = await batch(admin, [content.body.review_id]);
    const queue = await n8n('/content/approved', { method: 'GET' });
    assert.deepEqual([queue.status, queue.body.leads[0].batch_id], [200, created.batch_id]);

    const reserved = await n8n('/import/reserve', { body: { review_id: content.body.review_id } });
    assert.deepEqual([reserved.status, reserved.body.status, reserved.body.batch_id], [200, 'reserved', created.batch_id]);
    const validated = await n8n('/import/validate', { body: { review_id: content.body.review_id, reservation_id: reserved.body.reservation_id } });
    assert.deepEqual([validated.body.status, validated.body.batch_id, validated.body.sending_enabled], ['validated', created.batch_id, false]);
    const result = await n8n('/import/result', { body: { review_id: content.body.review_id, reservation_id: reserved.body.reservation_id,
      outcome: 'imported', instantly_lead_id: F.INSTANTLY_LEAD, error: null } });
    assert.deepEqual([result.status, result.body.status], [200, 'success']);
    assert.equal((await n8n('/content/approved', { method: 'GET' })).body.total_leads, 0, 'imported once');
  });
});

test('wider email rule through the real API: a website-listed Gmail and a role info@ get openings and import through a batch; a catch-all does not qualify', async () => {
  await inTransaction(db, async ({ service, admin }) => {
    const n8n = api(service);
    const gmail = { ...workflowLead(7), selected_email: 'fixturewf7@gmail.com',
      contacts: [{ email: 'fixturewf7@gmail.com', full_name: null, job_title: null, source: 'https://fixture-wf-7.test/contact',
        verification_status: 'UNKNOWN', verification_details: '' }] };
    const catchAll = { ...workflowLead(8), selected_email: 'info@fixture-wf-8.test',
      contacts: [{ email: 'info@fixture-wf-8.test', full_name: null, job_title: null, source: 'duckduckgo',
        verification_status: 'RECEIVING', verification_details: 'Role' }] };
    for (const lead of [gmail, catchAll]) assert.equal((await n8n('/leads', { body: lead })).body.auto_qualified, true, lead.domain);
    const realCatchAll = { ...workflowLead(9), selected_email: 'info@fixture-wf-9.test',
      contacts: [{ email: 'info@fixture-wf-9.test', full_name: null, job_title: null, source: 'duckduckgo',
        verification_status: 'RECEIVING', verification_details: 'Catch All' }] };
    assert.equal((await n8n('/leads', { body: realCatchAll })).body.auto_qualified, false, 'catch-all (migration 20261226120000)');

    const leads = await n8n('/leads/approved', { method: 'GET' });
    assert.equal(leads.status, 200, 'the API accepts the database\'s wider rule');
    const byDomain = Object.fromEntries(leads.body.leads.map((l) => [l.domain, l]));
    assert.deepEqual([byDomain['fixture-wf-7.test']?.email, byDomain['fixture-wf-8.test']?.email], ['fixturewf7@gmail.com', 'info@fixture-wf-8.test']);

    const reviews = [];
    for (const d of ['fixture-wf-7.test', 'fixture-wf-8.test']) {
      const content = await n8n('/content/reviews', { body: contentBody({ contact_id: byDomain[d].contact_id }) });
      assert.deepEqual([content.status, content.body.review_status], [200, 'approved'], d);
      reviews.push(content.body.review_id);
    }
    await batch(admin, reviews);
    const queue = await n8n('/content/approved', { method: 'GET' });
    assert.deepEqual([queue.status, queue.body.total_leads], [200, 2]);
    for (const id of reviews) {
      const reserved = await n8n('/import/reserve', { body: { review_id: id } });
      const validated = await n8n('/import/validate', { body: { review_id: id, reservation_id: reserved.body.reservation_id } });
      assert.deepEqual([reserved.body.status, validated.body.status], ['reserved', 'validated']);
    }
  });
});

test('no Compliance gate: with every policy unverified, a qualified US lead gets an opening; a non-US one does not', async () => {
  await inTransaction(db, async ({ service }) => {
    const n8n = api(service);
    assert.equal((await n8n('/leads', { body: workflowLead(2) })).body.auto_qualified, true);
    assert.equal((await n8n('/leads', { body: { ...workflowLead(5), country: 'CA' } })).body.auto_qualified, true);
    const leads = (await n8n('/leads/approved', { method: 'GET' })).body.leads;
    assert.equal(leads.find((l) => l.domain === 'fixture-wf-2.test')?.eligibility_basis, 'b2b_policy');
    assert.equal(leads.some((l) => l.domain === 'fixture-wf-5.test'), false, 'outside the US the B2B basis does not apply');
    const contactOf = async (n) => (await service(`SELECT jsonb_build_object('id', id) AS r FROM email_outreach.contacts WHERE email = $1`, [`owner@fixture-wf-${n}.test`]))[0].r.id;
    const content = await n8n('/content/reviews', { body: contentBody({ contact_id: await contactOf(2) }) });
    assert.deepEqual([content.status, content.body.review_status], [200, 'approved']);
    const refused = await n8n('/content/reviews', { body: contentBody({ contact_id: await contactOf(5) }) });
    assert.deepEqual([refused.status, refused.body.error], [502, 'Content review storage failed']);
  });
});

test('workflow 02: flagged or manual-review openings wait for a person', async () => {
  await inTransaction(db, async ({ service, asPostgres }) => {
    const n8n = api(service);
    await F.verifyPolicies(asPostgres);
    await n8n('/leads', { body: workflowLead(3) });
    await n8n('/leads', { body: workflowLead(4) });
    const contactOf = async (n) => (await service(`SELECT jsonb_build_object('id', id) AS r FROM email_outreach.contacts WHERE email = $1`, [`owner@fixture-wf-${n}.test`]))[0].r.id;
    const promo = await n8n('/content/reviews', { body: contentBody({ contact_id: await contactOf(3), personalizedOpening: 'Get a free roof check, guaranteed!' }) });
    assert.deepEqual([promo.body.review_status, promo.body.validation_failures], ['pending_review', ['promotional_language']]);
    const manual = await n8n('/content/reviews', { body: contentBody({ contact_id: await contactOf(4), requires_manual_review: true }) });
    assert.deepEqual([manual.body.review_status, manual.body.requires_manual_review], ['pending_review', true]);
  });
});

test('workflows 03 and 04: an unsubscribe or a revoked batch stops the import; the outcome is still recorded', async () => {
  await inTransaction(db, async ({ service, admin, asPostgres }) => {
    const n8n = api(service);
    await F.verifyPolicies(asPostgres);
    const ids = [];
    for (const n of [5, 6]) {
      await n8n('/leads', { body: workflowLead(n) });
      const lead = (await n8n('/leads/approved', { method: 'GET' })).body.leads.find((l) => l.domain === `fixture-wf-${n}.test`);
      ids.push((await n8n('/content/reviews', { body: contentBody({ contact_id: lead.contact_id }) })).body.review_id);
    }
    const created = await batch(admin, ids);

    const unsub = await n8n('/suppressions/unsubscribe', { body: { email: 'owner@fixture-wf-5.test', campaign_id: CAMPAIGN_ID,
      event_type: 'lead_unsubscribed', event_timestamp: new Date().toISOString() } });
    assert.deepEqual([unsub.status, unsub.body.suppressed], [200, true]);
    const refused = await n8n('/import/reserve', { body: { review_id: ids[0] } });
    assert.deepEqual([refused.body.status, refused.body.batch_authorized], ['not_reserved', true]);
    const list = await n8n('/suppressions', { method: 'GET' });
    assert.ok(list.body.suppression_list.some((s) => s.email === 'owner@fixture-wf-5.test'), 'Workflow 04 syncs it to Instantly');

    const reserved = await n8n('/import/reserve', { body: { review_id: ids[1] } });
    assert.equal(reserved.body.status, 'reserved');
    await admin('SELECT public.plw_outreach_admin_revoke_import_batch($1, $2)', [created.batch_id, 'Owner paused imports.']);
    const blocked = await n8n('/import/validate', { body: { review_id: ids[1], reservation_id: reserved.body.reservation_id } });
    assert.equal(blocked.body.status, 'blocked');
    const failed = await n8n('/import/result', { body: { review_id: ids[1], reservation_id: reserved.body.reservation_id,
      outcome: 'import_failed', instantly_lead_id: null, error: 'Final check blocked: batch revoked.' } });
    assert.deepEqual([failed.body.status, failed.body.reconciliation_required], ['success', true]);
  });
});
