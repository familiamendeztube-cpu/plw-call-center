// The n8n Code nodes in n8n/ (what is pasted into Workflows 01, 02, 03, 07 and 08), run as n8n runs them and wired
// to the real plw-outreach-api handlers and database functions (PGlite, as service_role). Outscraper, Claude
// and Instantly are replaced by fictional answers; nothing leaves this machine.
import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { handleApiRequest } from '../../supabase/functions/plw-outreach-api/handlers.js';
import { createTestDatabase } from './testDatabase.mjs';
import { seedOutreachFixtures, inTransaction, F } from './outreachFixtures.mjs';

const AsyncFunction = (async () => {}).constructor;
const source = (file) => readFileSync(new URL(`../../n8n/${file}`, import.meta.url), 'utf8');

/** One Code node: `input` are the incoming items, `nodes` the items other nodes produced ($('Name')). */
function codeNode(file) {
  const run = new AsyncFunction('$input', '$', source(file));
  return (input, nodes = {}) =>
    run({ all: () => input, first: () => input[0] }, (name) => {
      if (!nodes[name]) throw new Error(`${file} read node "${name}", which the test did not provide`);
      return { all: () => nodes[name], first: () => nodes[name][0], itemMatching: (i) => nodes[name][i] };
    });
}
const items = (list) => list.map((json) => ({ json }));
const jsonOf = (list) => list.map((item) => item.json);

let db;
before(async () => {
  db = await createTestDatabase();
  await seedOutreachFixtures(db);
});
after(async () => {
  await db?.close();
});

/** The n8n HTTP Request nodes: the real API handlers on the real database functions. */
function http(service) {
  const rpc = async (name, args) => {
    const entries = Object.entries(args);
    const isJson = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);
    const sql = `SELECT public.${name}(${entries.map(([k, v], i) => `${k} => $${i + 1}${isJson(v) ? '::jsonb' : ''}`).join(', ')}) AS r`;
    try {
      const [{ r }] = await service(sql, entries.map(([, v]) => (isJson(v) ? JSON.stringify(v) : v)));
      return { ok: true, data: r };
    } catch {
      return { ok: false };
    }
  };
  const send = async (method, route, body) => {
    const answer = await handleApiRequest({
      method, pathname: `/functions/v1/plw-outreach-api${route}`, contentType: 'application/json', contentLength: null,
      readBody: async () => JSON.stringify(body ?? {}), rpc,
    });
    assert.equal(answer.status, 200, `${method} ${route}: ${JSON.stringify(answer.body)}`);
    return answer.body;
  };
  return { get: (route) => send('GET', route), post: (route, body) => send('POST', route, body) };
}

// Fictional Outscraper answers for four Tampa roofers.
const BUSINESSES = [
  { key: 'a', country_code: 'US', source: 'https://fixture-wf01-a.test/contact' },
  { key: 'b', country_code: undefined, source: 'https://fixture-wf01-b.test/contact' },
  { key: 'c', country_code: 'US', source: undefined },
  { key: 'd', country_code: 'US', source: 'https://www.fixture-wf01-d.test/about' },
];
const domainOf = (key) => `fixture-wf01-${key}.test`;

/** Workflow 01 from the Outscraper answers to POST /leads, with the real Code nodes. */
async function runWorkflow01(n8n) {
  const maps = items([{ data: [BUSINESSES.map((b, i) => ({
    place_id: `fixture-wf01-place-${b.key}`, name: `Fixture WF01 ${b.key.toUpperCase()} Roofing`, business_status: 'OPERATIONAL',
    category: 'Roofing contractor', website: `https://www.${domainOf(b.key)}/`, phone: `(813) 555-01${30 + i}`,
    city: 'Tampa', state: 'FL', country_code: b.country_code, rating: 4.7, reviews: 52,
  }))] }]);
  const normalized = await codeNode('01-normalize-businesses.js')(maps);
  const contacts = items([{ data: [BUSINESSES.map((b) => ({
    query: domainOf(b.key),
    emails: [{ value: `Owner@${domainOf(b.key)}`, full_name: 'Fixture Owner', title: 'Owner', ...(b.source ? { source: b.source } : {}) }],
  }))] }]);
  const verified = items([{ data: [BUSINESSES.map((b) => ({ query: `owner@${domainOf(b.key)}`, status: 'RECEIVING', status_details: 'SMTP Validated' }))] }]);
  const merged = await codeNode('01-merge-lead-data.js')(verified, { 'Keep New Businesses': normalized, 'Fetch Business Contacts': contacts });
  const claude = items(BUSINESSES.map((b) => ({ content: [{ type: 'text', text: JSON.stringify({
    lead_score: 82, selected_email: `owner@${domainOf(b.key)}`, recommended_language: 'English', personalized_pitch: 'Fictional pitch.',
  }) }] })));
  const qualified = await codeNode('01-validate-ai-qualification.js')(claude, { 'Merge Lead Data': merged });
  const stored = [];
  for (const lead of jsonOf(qualified)) stored.push(await n8n.post('/leads', lead));
  return { normalized: jsonOf(normalized), merged: jsonOf(merged), qualified: jsonOf(qualified), stored };
}

test('workflow 01: an address Outscraper found on Facebook is never offered for selection (Meta terms)', async () => {
  const normalized = await codeNode('01-normalize-businesses.js')(items([{ data: [[{ place_id: 'fixture-fb-place', name: 'Fixture FB Plumbing',
    business_status: 'OPERATIONAL', website: 'https://fixture-fb.test', country_code: 'US' }]] }]));
  const emails = [['office', 'fb'], ['owner', 'https://fixture-fb.test/contact'], ['info', 'https://www.facebook.com/fixturefb'], ['help', ' FB ']];
  const contacts = items([{ data: [[{ query: 'fixture-fb.test', emails: emails.map(([user, source]) => ({ value: `${user}@fixture-fb.test`, source })) }]] }]);
  const verified = items([{ data: [emails.map(([user]) => ({ query: `${user}@fixture-fb.test`, status: 'RECEIVING', status_details: 'Verified' }))] }]);
  const [lead] = jsonOf(await codeNode('01-merge-lead-data.js')(verified, { 'Keep New Businesses': normalized, 'Fetch Business Contacts': contacts }));
  assert.deepEqual(lead.contacts.map((c) => [c.email, c.eligible_for_review]),
    [['office@fixture-fb.test', false], ['owner@fixture-fb.test', true], ['info@fixture-fb.test', false], ['help@fixture-fb.test', false]]);
  assert.equal(lead.verified_emails, 1);
});

test('workflow 01: a business with more than 100 addresses keeps 100, every emailable one first, and is stored', async () => {
  const normalized = await codeNode('01-normalize-businesses.js')(items([{ data: [[{ place_id: 'fixture-many-place',
    name: 'Fixture Many Handyman', business_status: 'OPERATIONAL', website: 'https://fixture-many.test', country_code: 'US' }]] }]));
  const users = Array.from({ length: 113 }, (_, i) => `branch${i}`);
  const contacts = items([{ data: [[{ query: 'fixture-many.test',
    emails: users.map((u) => ({ value: `${u}@fixture-many.test`, source: 'https://fixture-many.test/locations' })) }]] }]);
  // Only the last two addresses are receiving: they would be cut by a plain first-100.
  const verified = items([{ data: [users.map((u, i) => ({ query: `${u}@fixture-many.test`, status: i >= 111 ? 'RECEIVING' : 'INVALID' }))] }]);
  const [lead] = jsonOf(await codeNode('01-merge-lead-data.js')(verified, { 'Keep New Businesses': normalized, 'Fetch Business Contacts': contacts }));
  assert.equal(lead.contacts.length, 100);
  assert.equal(lead.total_emails, 100);
  assert.deepEqual(lead.contacts.slice(0, 2).map((c) => [c.email, c.eligible_for_review]),
    [['branch111@fixture-many.test', true], ['branch112@fixture-many.test', true]]);
  assert.equal(lead.contacts[2].email, 'branch0@fixture-many.test');
  assert.equal(lead.verified_emails, 2);
  await inTransaction(db, async ({ service }) => {
    const claude = items([{ content: [{ type: 'text', text: JSON.stringify({ lead_score: 70,
      selected_email: 'branch111@fixture-many.test', recommended_language: 'English', personalized_pitch: 'Fictional pitch.' }) }] }]);
    const [qualified] = jsonOf(await codeNode('01-validate-ai-qualification.js')(claude, { 'Merge Lead Data': [{ json: lead }] }));
    const stored = await http(service).post('/leads', qualified);
    assert.equal(stored.status, 'success');
    assert.equal(stored.contacts_saved, 100);
  });
});

const eligibilityOf = async (asPostgres, key) =>
  (await asPostgres(`SELECT email_outreach.email_eligibility(c.id) AS e FROM email_outreach.contacts c WHERE c.email = $1`,
    [`owner@${domainOf(key)}`]))[0].e;

test('workflow 01: an unknown country stays unknown and is never emailed; an unknown address source is only reported', async () => {
  await inTransaction(db, async ({ service, asPostgres }) => {
    const n8n = http(service);
    const run = await runWorkflow01(n8n);
    assert.deepEqual(run.normalized.map((b) => b.country), ['US', null, 'US', 'US'], 'no default to US');
    assert.deepEqual(run.merged.map((b) => b.contacts[0].source),
      ['https://fixture-wf01-a.test/contact', 'https://fixture-wf01-b.test/contact', null, 'https://www.fixture-wf01-d.test/about']);
    assert.deepEqual(run.qualified.map((b) => b.status), Array(4).fill('pending_review'));
    assert.deepEqual(run.stored.map((s) => [s.status, s.auto_qualified]), Array(4).fill(['success', true]),
      'business qualification does not depend on email policy');

    const decided = {};
    for (const { key } of BUSINESSES) {
      const e = await eligibilityOf(asPostgres, key);
      decided[key] = [e.eligible, e.basis, e.contact_source_class];
    }
    assert.deepEqual(decided, {
      a: [true, 'b2b_policy', 'business_website'],
      b: [false, null, 'business_website'],
      c: [true, 'b2b_policy', 'unknown'],
      d: [true, 'b2b_policy', 'business_website'],
    });
  });
});

test('workflows 02 and 03: clean openings are approved, flagged ones wait, and only a batch lets an import through', async () => {
  await inTransaction(db, async ({ service, admin }) => {
    const n8n = http(service);
    await runWorkflow01(n8n);

    // Workflow 02: the openings Claude wrote (fictional) for the eligible leads.
    const approvedLeads = await n8n.get('/leads/approved');
    assert.deepEqual(approvedLeads.leads.map((l) => l.domain).sort(), [domainOf('a'), domainOf('c'), domainOf('d')]);
    const generated = approvedLeads.leads.map((l) => ({
      contact_id: l.contact_id,
      personalizedOpening: l.domain === domainOf('a') ? F.READY_OPENING : 'Saw your crew lists 24/7 emergency roof repair on the site.',
      evidence_used: ['Website lists 24/7 emergency roof repair'],
      validation_warnings: l.domain === domainOf('d') ? ['Could not confirm the service area.'] : [],
    }));
    const payloads = await codeNode('02-build-review-payload.js')(items(generated));
    assert.deepEqual(jsonOf(payloads).map((p) => p.requires_manual_review), generated.map((g) => g.validation_warnings.length > 0));
    const answers = [];
    for (const payload of jsonOf(payloads)) answers.push(await n8n.post('/content/reviews', payload));
    const routed = jsonOf(await codeNode('02-route-review-answer.js')(items(answers)));
    const byContact = Object.fromEntries(routed.map((r) => [r.contact_id, r]));
    const [a, d] = [domainOf('a'), domainOf('d')].map((domain) => approvedLeads.leads.find((l) => l.domain === domain));
    assert.deepEqual([byContact[a.contact_id].auto_approved, byContact[a.contact_id].needs_person], [true, false]);
    assert.deepEqual([byContact[d.contact_id].needs_person, byContact[d.contact_id].reasons], [true, ['has_warnings']]);
    const again = jsonOf(await codeNode('02-route-review-answer.js')(items([await n8n.post('/content/reviews', jsonOf(payloads)[0])])));
    assert.equal(again[0].summary, 'Contact already has an opening.');

    // Workflow 03 without a batch: nothing is authorized.
    const authorize = codeNode('03-authorize-batch-import.js');
    assert.deepEqual(await authorize(items([await n8n.get('/content/approved')])), []);

    // An administrator authorizes the approved opening; Workflow 03 imports exactly it.
    const reviewA = byContact[a.contact_id].review_id;
    const [{ r: batch }] = await admin('SELECT public.plw_outreach_admin_create_import_batch($1, 4, $2) AS r', [[reviewA], 'First batch.']);
    const authorized = jsonOf(await authorize(items([await n8n.get('/content/approved')])));
    assert.deepEqual(authorized, [{ review_id: reviewA, batch_id: batch.batch_id }]);
    const reserved = await n8n.post('/import/reserve', { review_id: authorized[0].review_id });
    const validated = await n8n.post('/import/validate', { review_id: reviewA, reservation_id: reserved.reservation_id });
    const [checked] = jsonOf(await codeNode('03-confirm-final-check.js')(items([validated])));
    assert.deepEqual([checked.proceed, checked.batch_id, checked.personalizedOpening], [true, batch.batch_id, F.READY_OPENING]);
    const imported = await n8n.post('/import/result', { review_id: reviewA, reservation_id: reserved.reservation_id,
      outcome: 'imported', instantly_lead_id: F.INSTANTLY_LEAD, error: null });
    assert.equal(imported.status, 'success');

    // The flagged opening, approved by a person, goes into a new batch; revoking it mid-import stops it.
    await admin('SELECT public.plw_outreach_admin_review_content($1, $2, $3, $4, true, true, true)',
      [byContact[d.contact_id].review_id, 'approved', 'Service area is on the website.', generated[approvedLeads.leads.indexOf(d)].personalizedOpening]);
    await admin('SELECT public.plw_outreach_admin_revoke_import_batch($1, $2)', [batch.batch_id, 'Done; closing the batch.']);
    const [{ r: second }] = await admin('SELECT public.plw_outreach_admin_create_import_batch($1, 2, $2) AS r', [[byContact[d.contact_id].review_id], 'Second batch.']);
    const [next] = jsonOf(await authorize(items([await n8n.get('/content/approved')])));
    const reservedD = await n8n.post('/import/reserve', { review_id: next.review_id });
    await admin('SELECT public.plw_outreach_admin_revoke_import_batch($1, $2)', [second.batch_id, 'Owner paused imports.']);
    const blocked = await n8n.post('/import/validate', { review_id: next.review_id, reservation_id: reservedD.reservation_id });
    const [stop] = jsonOf(await codeNode('03-confirm-final-check.js')(items([blocked])));
    assert.equal(stop.proceed, false);
    const recorded = await n8n.post('/import/result', stop.result);
    assert.deepEqual([recorded.status, recorded.reconciliation_required], ['success', true]);
  });
});

test('workflow 03 run against the old API (v13) imports nothing: its answers carry no batch', async () => {
  const v13 = {
    status: 'success', sending_enabled: false, total_leads: 1,
    leads: [{ review_id: '11111111-1111-4111-8111-111111111111', campaign_id: F.CAMPAIGN, review_status: 'approved',
      import_status: 'not_imported', approved_for_outreach: true, consent_status: 'opted_in', consent_evidence_valid: true,
      verification_status: 'RECEIVING', sending_enabled: false }],
  };
  assert.deepEqual(await codeNode('03-authorize-batch-import.js')(items([v13])), []);
  const [old] = jsonOf(await codeNode('03-confirm-final-check.js')(items([{ status: 'validated', review_id: v13.leads[0].review_id,
    reservation_id: '22222222-2222-4222-8222-222222222222', final_eligibility_validated: true, reservation_validated: true,
    ready_for_import: false, sending_enabled: false }])));
  assert.equal(old.proceed, false, 'a validation without a batch never reaches Instantly');
});

test('workflow 07 reads the replies the email templates ask for: "Demo" and one-word yeses go to a person, "unsubscribe" opts out', async () => {
  // The footer of instantly/*.html, as a Gmail, Outlook or Apple Mail reply quotes it.
  const footer = 'This email is an advertisement from Professional Latino Workers (PLW), 6725 Sunset Blvd, Los Angeles, CA 90028.\n'
    + 'If you\'d rather not hear from us, unsubscribe here or reply “unsubscribe”.';
  const quotes = [
    `\n\nOn Tue, Dec 16, 2026 at 9:00 AM Jordan <jordan@mail.plw-fixture.invalid> wrote:\n> ${footer.replace('\n', '\n> ')}`,
    `\r\n________________________________\r\nFrom: Jordan <jordan@mail.plw-fixture.invalid>\r\nSent: Tuesday\r\n${footer}`,
    `\n\nOn Dec 16, 2026, at 9:00 AM, Jordan <jordan@mail.plw-fixture.invalid> wrote:\n\n${footer}`,
  ];
  const reply = (text) => ({ body: { event_type: 'reply_received', campaign_id: F.CAMPAIGN, timestamp: new Date().toISOString(),
    lead_email: 'owner@fixture.invalid', reply_subject: 'Re: Quick question about Fixture Roofing', reply_text: text } });
  const words = ['Demo', 'Yes', 'Sure, how does it work?', 'unsubscribe', '“Unsubscribe”'];
  const detected = jsonOf(await codeNode('07-detect-reply-optout.js')(items(
    words.flatMap((w) => quotes.map((q) => reply(w + q))))));
  assert.deepEqual(detected.map((d) => d.optout), words.flatMap((w) => quotes.map(() => /unsubscribe/i.test(w))));
});

test('workflow 07 sorts every reply: a no opts out, a mixed answer goes to a person, only an explicit call goes to Alejandro', async () => {
  const cases = [
    ['Demo', 'demo'], ['Demo please, Tuesday works', 'demo'], ['Can you show me how it works?', 'demo'], ['Quiero una demostración', 'demo'],
    ['Yes', 'interested'], ['Sure, how does it work?', 'interested'], ['What does it cost?', 'interested'],
    ['Me interesa, ¿cuánto cuesta?', 'interested'], ['Sounds good.\nJordan Fixture\nFixture Plumbing\n(813) 555-0100', 'interested'],
    ['Call me at 813-555-0100', 'call'], ['Sí, llámame', 'call'], ['Yes, give me a call tomorrow at 10', 'call'],
    ['Demo please, my cell is 813-555-0100', 'call'], ['Can we set up a quick call Tuesday?', 'call'],
    ['No thanks, we\u2019re all set.', 'optout'], ['No', 'optout'], ['We already have an answering service.', 'optout'],
    ['Not right now.', 'optout'], ['We are not really interested.', 'optout'], ['No gracias', 'optout'], ['Unsubscribe', 'optout'],
    ['Not interested in a demo', 'optout'], ['Yes, remove me', 'optout'],
    ['No thanks, but send me pricing for next year', 'ambiguous'], ['Who is this?', 'ambiguous'], ['Maybe, not sure yet.', 'ambiguous'],
    ['¿Quién es?', 'ambiguous'], ['Quizá más adelante', 'ambiguous'], ['I\'d rather you email me than call me.', 'ambiguous'],
    ['Thanks for reaching out.', 'reply'], ['Out of office until Monday.', 'reply'],
  ];
  const reply = (text, subject = 'Re: Quick question about Fixture Roofing') => ({ body: { event_type: 'reply_received',
    campaign_id: F.CAMPAIGN, timestamp: new Date().toISOString(), lead_email: 'owner@fixture.invalid', reply_subject: subject, reply_text: text } });
  const detected = jsonOf(await codeNode('07-detect-reply-optout.js')(items(cases.map(([text]) => reply(text)))));
  assert.deepEqual(detected.map((d, i) => [cases[i][0], d.category]), cases);
  assert.deepEqual(detected.map((d) => d.optout), cases.map(([, c]) => c === 'optout'), 'the IF node opts out exactly the no answers');
  // Our own subject names the business: "Sure Plumbing" or "All Set Electric" says nothing about the reply.
  const named = jsonOf(await codeNode('07-detect-reply-optout.js')(items([reply('Thanks', 'RE: Quick question about All Set Electric'),
    reply('Thanks', 'Re: Quick question about Sure Plumbing'), reply('', 'Not interested')])));
  assert.deepEqual(named.map((d) => d.category), ['reply', 'reply', 'optout']);
});

test('workflow 07: a reply asking to stop is suppressed automatically; quoted footers and other replies are not', async () => {
  await inTransaction(db, async ({ service, asPostgres }) => {
    const n8n = http(service);
    await F.verifyPolicies(asPostgres);
    await runWorkflow01(n8n);
    assert.equal((await eligibilityOf(asPostgres, 'a')).eligible, true);

    const now = new Date().toISOString();
    const quoted = '\n\nOn Mon, Dec 15, 2026 at 10:00 AM PLW <hello@plw-fixture.invalid> wrote:\n> Saw your crew...\n> Unsubscribe: reply STOP';
    const reply = (text, extra = {}) => ({ body: { event_type: 'reply_received', campaign_id: F.CAMPAIGN, timestamp: now,
      lead_email: `Owner@${domainOf('a')}`, reply_subject: 'Re: Quick question', reply_text: text, ...extra } });
    const detected = jsonOf(await codeNode('07-detect-reply-optout.js')(items([
      reply('Please take me off your list.' + quoted), // 0 opt-out
      reply('Yes, send me the details. What does it cost?' + quoted), // 1 interested; the footer is quoted
      reply('No me interesa, gracias.'), // 2 Spanish
      reply('STOP'), // 3
      reply('Not interested at this time.\r\n-----Original Message-----\r\nFrom: PLW'), // 4
      reply('Stop emailing me', { campaign_id: '99999999-9999-4999-8999-999999999999' }), // 5 another campaign
      reply('Remove me', { lead_email: null }), // 6 no usable address
      { event_type: 'reply_received', campaign_id: F.CAMPAIGN, timestamp: now, lead_email: `owner@${domainOf('d')}`,
        reply_subject: 'Unsubscribe', reply_text: '' }, // 7 already unwrapped; asked in the subject
      reply('Who are you? On 2026 plans we are busy.\nThanks'), // 8 nothing to act on
    ])));
    assert.deepEqual(detected.map((d) => d.optout), [true, false, true, true, true, false, true, true, false]);
    assert.deepEqual(detected.map((d) => d.needs_person), [false, false, false, false, false, false, true, false, false]);
    assert.equal(detected[6].request, null);
    assert.equal(detected[1].body.reply_text.startsWith('Yes'), true, 'the webhook item passes through for normal handling');
    assert.deepEqual(detected[0].request, { event_type: 'reply_optout', campaign_id: F.CAMPAIGN, email: `owner@${domainOf('a')}`, event_timestamp: now });

    const recorded = [];
    for (const d of detected.filter((x) => x.request)) recorded.push(await n8n.post('/suppressions/reply-optout', d.request));
    assert.deepEqual(recorded.map((r) => [r.email, r.suppressed]), [
      [`owner@${domainOf('a')}`, true], [`owner@${domainOf('a')}`, true], [`owner@${domainOf('a')}`, true],
      [`owner@${domainOf('a')}`, true], [`owner@${domainOf('d')}`, true]]);
    assert.deepEqual(recorded.map((r) => r.contacts_updated), [1, 0, 0, 0, 1], 'repeats change nothing');

    const rows = await asPostgres(`SELECT email, reason, source FROM email_outreach.suppressions WHERE email = ANY($1) ORDER BY email`,
      [[`owner@${domainOf('a')}`, `owner@${domainOf('d')}`]]);
    assert.deepEqual(rows.map((r) => [r.email, r.reason, r.source]), [
      [`owner@${domainOf('a')}`, 'reply_optout', 'instantly_reply'], [`owner@${domainOf('d')}`, 'reply_optout', 'instantly_reply']]);
    const after = await eligibilityOf(asPostgres, 'a');
    assert.equal(after.eligible, false);
    assert.ok((await n8n.get('/leads/approved')).leads.every((l) => ![domainOf('a'), domainOf('d')].includes(l.domain)));
    const list = await n8n.get('/suppressions');
    assert.ok(list.suppression_list.some((s) => s.email === `owner@${domainOf('a')}`), 'Workflow 04 pushes it to Instantly');
  });
});

test('workflow 07: every reply that is not an automatic opt-out is stored with its category and a deadline', async () => {
  const flag = codeNode('07-flag-reply-for-person.js');
  const friday = '2026-12-18T15:00:00.000Z';
  const [plain, soft, demo, unrecorded, unwrapped, other] = jsonOf(await flag(items([
    { body: { campaign_id: F.CAMPAIGN, lead_email: ' Owner@fixture-wf01-a.test', timestamp: friday, reply_subject: 'Re: Quick question',
      reply_text_snippet: 'Thanks, got it.', unibox_url: 'https://app.instantly.ai/unibox/x' }, optout: false, needs_person: false },
    { body: { campaign_id: F.CAMPAIGN, lead_email: 'owner@fixture-wf01-d.test', timestamp: friday, reply_text: 'Who is this?',
      unibox_url: 'https://elsewhere.test/x' }, optout: false, needs_person: false, category: 'ambiguous' },
    { body: { campaign_id: F.CAMPAIGN, lead_email: 'owner@fixture-wf01-a.test', timestamp: friday, reply_text: 'Demo' },
      optout: false, needs_person: false, category: 'demo' },
    { body: { campaign_id: F.CAMPAIGN, lead_email: null, timestamp: friday, reply_text: 'Remove me' }, optout: true, needs_person: true, request: null },
    { campaign_id: F.CAMPAIGN, lead_email: 'x@fixture.test', timestamp: 'not a time', reply_text: 'Sounds good' },
    { campaign_id: '99999999-9999-4999-8999-999999999999', lead_email: 'x@fixture.test', timestamp: friday, reply_text: 'Sounds good' },
  ])));
  assert.deepEqual([plain.priority, plain.due, plain.needs_person], ['reply', '2026-12-22', true], 'Friday + 2 business days = Tuesday');
  assert.match(plain.text, /unibox\/x/);
  assert.deepEqual(plain.record, { event_type: 'reply_received', campaign_id: F.CAMPAIGN, email: 'owner@fixture-wf01-a.test', event_timestamp: friday,
    subject: 'Re: Quick question', snippet: 'Thanks, got it.', unibox_url: 'https://app.instantly.ai/unibox/x', signal: 'reply' });
  assert.equal(soft.priority, 'ambiguous');
  assert.deepEqual([soft.record.signal, soft.record.unibox_url], ['ambiguous', null], 'only Instantly links are stored');
  assert.match(soft.subject, /^\[Ambiguous reply\] owner@fixture-wf01-d\.test: read by 2026-12-22$/);
  assert.deepEqual([demo.record.signal, demo.due, demo.subject],
    ['demo', '2026-12-21', '[Priority: demo request] owner@fixture-wf01-a.test: follow up by 2026-12-21'], 'a demo request: 1 business day');
  assert.match(demo.text, /coordinate the demonstration/);
  assert.deepEqual([unrecorded.priority, unrecorded.lead_email, unrecorded.record], ['ambiguous', null, null]);
  assert.match(unrecorded.text, /could not be recorded automatically/);
  assert.match(unwrapped.due, /^\d{4}-\d{2}-\d{2}$/, 'a bad timestamp still gets a deadline');
  assert.deepEqual([unwrapped.record, other.record], [null, null], 'no usable time, or another campaign: alert only');

  // POST /replies stores it once, through the real gateway and database; nothing about sending changes.
  await inTransaction(db, async ({ service }) => {
    const n8n = http(service);
    const record = { ...plain.record, event_timestamp: new Date(Date.now() - 60000).toISOString() };
    const stored = await n8n.post('/replies', record);
    assert.deepEqual([stored.status, stored.matched, stored.handoff, stored.sending_enabled], ['success', false, { status: 'not_applicable', code: null }, false]);
    assert.equal((await n8n.post('/replies', record)).status, 'duplicate', 'a retried webhook is stored once');
  });
});

test('workflow 08: failed runs and failed Instantly deliveries raise alerts; opt-out paths are urgent', async () => {
  const format = codeNode('08-format-workflow-error.js');
  const [optout, lead, trigger] = jsonOf(await format(items([
    { execution: { id: '231', url: 'https://n8n.fixture.test/execution/231', error: { message: 'Reply opt-out recording failed' },
      lastNodeExecuted: 'POST reply-optout', mode: 'webhook' }, workflow: { id: '7', name: 'PLW - 07 - Reply Opt-out Sync' } },
    { execution: { id: '232', error: { message: 'Lead storage failed' }, lastNodeExecuted: 'POST leads' }, workflow: { id: '1', name: 'PLW - 01 - Lead Generation (B2B)' } },
    { trigger: { error: { message: 'Webhook auth failed' }, mode: 'trigger' }, workflow: { id: '4', name: 'PLW - 04 - Unsubscribe Sync' } },
  ])));
  assert.deepEqual([optout.urgent, lead.urgent, trigger.urgent], [true, false, true]);
  assert.match(optout.text, /execution\/231/);
  assert.match(lead.text, /not saved/);
  assert.match(trigger.text, /Failed node: the trigger/);

  const check = codeNode('08-check-failed-webhooks.js');
  assert.deepEqual(await check(items([{ items: [] }])), [], 'quiet when nothing failed');
  assert.deepEqual(await check(items([{ items: [{ success: false, retry_successful: true }, { success: true }] }])), [],
    'a delivery that succeeded on retry is not an alert');
  const [alert] = jsonOf(await check(items([{ items: [
    { success: false, will_retry: false, status_code: 401, lead_email: 'owner@fixture-wf01-a.test', timestamp_created: '2026-12-17T10:00:00Z', error_message: 'Unauthorized' },
    { success: false, will_retry: true, status_code: 502, lead_email: 'owner@fixture-wf01-d.test' },
  ] }])));
  assert.deepEqual([alert.urgent, alert.failed], [true, 2]);
  assert.match(alert.text, /owner@fixture-wf01-a\.test → HTTP 401: Unauthorized/);
  assert.match(alert.text, /HTTP 502 \(will retry\)/);
  const [broken] = jsonOf(await check(items([{ statusCode: 401, message: 'bad key' }])));
  assert.match(broken.subject, /webhook check failed/, 'a broken check is an alert, never silence');
});

test('the workflow code holds no review IDs, enables nothing and reads no other node it does not name', () => {
  const uuid = /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/gi;
  const MONITORING = ['07-flag-reply-for-person.js', '08-format-workflow-error.js', '08-check-failed-webhooks.js'];
  for (const file of ['02-route-review-answer.js', '03-authorize-batch-import.js', '03-confirm-final-check.js', ...MONITORING.slice(1)]) {
    assert.deepEqual(source(file).match(uuid), null, `${file} has no hard-coded IDs`);
  }
  for (const file of ['02-build-review-payload.js', '07-detect-reply-optout.js', '07-flag-reply-for-person.js']) {
    assert.deepEqual(source(file).match(uuid), [F.CAMPAIGN], `${file}: only the campaign ID`);
  }
  for (const file of ['02-build-review-payload.js', '02-route-review-answer.js', '03-authorize-batch-import.js', '03-confirm-final-check.js',
    '07-detect-reply-optout.js', ...MONITORING]) {
    assert.doesNotMatch(source(file), /sending_enabled:\s*true|activate|resume|launch/i, file);
    assert.doesNotMatch(source(file), /\$\(['"]/, `${file} depends only on its own input`);
  }
});
