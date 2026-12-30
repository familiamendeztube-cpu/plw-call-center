// The hourly outreach automation (2026-12-17): Workflow 01 with two lead sources (Outscraper and Instantly Local
// Business Search) and a rotation of US cities and trades, Workflow 02 writing up to five fact-checked openings a run,
// Workflow 03 importing only through an administrator's batch. The n8n/ Code nodes run as n8n runs them, wired to the
// real plw-outreach-api handlers and database functions (PGlite, as service_role). Outscraper, Instantly and Claude
// are fictional answers; nothing leaves this machine.
import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';
import { handleApiRequest } from '../../supabase/functions/plw-outreach-api/handlers.js';
import { createTestDatabase } from './testDatabase.mjs';
import { seedOutreachFixtures, inTransaction, F } from './outreachFixtures.mjs';

const AsyncFunction = (async () => {}).constructor;
const N8N = new URL('../../n8n/', import.meta.url);
const source = (file) => readFileSync(new URL(file, N8N), 'utf8');

/** One Code node: `input` items, `nodes` what other nodes produced ($('Name')), `staticData` the workflow's. */
function codeNode(file) {
  const run = new AsyncFunction('$input', '$', '$getWorkflowStaticData', source(file));
  return (input, nodes = {}, staticData) =>
    run({ all: () => input, first: () => input[0] }, (name) => {
      if (!nodes[name]) throw new Error(`${file} read node "${name}", which the test did not provide`);
      return { all: () => nodes[name], first: () => nodes[name][0], itemMatching: (i) => nodes[name][i] };
    }, staticData ? () => staticData : undefined);
}
const items = (list) => list.map((json) => ({ json }));
const jsonOf = (list) => list.map((item) => item.json);
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

let db;
before(async () => {
  db = await createTestDatabase();
  await seedOutreachFixtures(db);
});
after(async () => {
  await db?.close();
});

/** The n8n HTTP Request nodes to plw-outreach-api: the real handlers on the real database functions. */
function http(service, { expectOk = true } = {}) {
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
    if (expectOk) assert.equal(answer.status, 200, `${method} ${route}: ${JSON.stringify(answer.body)}`);
    return expectOk ? answer.body : answer;
  };
  return { get: (route) => send('GET', route), post: (route, body) => send('POST', route, body) };
}

const hourStamp = (hour) => new Date(hour * 3600000 + 5 * 60000).toISOString();
const PICK = codeNode('01-pick-search-target.js');
const targetAt = async (hour) => jsonOf(await PICK(items([{ timestamp: hourStamp(hour) }])))[0];

// --- Workflow 01: rotation ------------------------------------------------------------------------------------

test('workflow 01 rotation: every source, city and trade comes up, one slot per hour, never a barbershop or spa', async () => {
  const start = 500000;
  const slots = [];
  for (let h = start; h < start + 682; h++) slots.push(await targetAt(h));
  const keys = new Set(slots.map((t) => `${t.source}|${t.city}|${t.industry}`));
  assert.equal(keys.size, 682, 'each (source, city, trade) exactly once in 682 hours');
  assert.equal(new Set(slots.map((t) => t.city)).size, 31);
  assert.equal(new Set(slots.map((t) => t.industry)).size, 11);
  assert.deepEqual([...new Set(slots.map((t) => t.source))].sort(), ['instantly_local_search', 'outscraper']);
  for (const t of slots) {
    assert.doesNotMatch(`${t.industry} ${t.business_type} ${t.instantly_query}`, /barber|\bspas?\b|medspa/i);
    assert.deepEqual([t.country, t.limit, typeof t.state, /^[A-Z]{2}$/.test(t.state_code)], ['USA', 20, 'string', true]);
  }
  // Consecutive hours change the source, the city and the trade; the same hour always gives the same slot.
  const [a, b] = [slots[0], slots[1]];
  assert.notEqual(a.source, b.source);
  assert.notEqual(a.city, b.city);
  assert.notEqual(a.industry, b.industry);
  assert.deepEqual(await targetAt(start), a);
  // A manual run (no timestamp) still picks a slot.
  const manual = jsonOf(await PICK(items([{}])))[0];
  assert.equal(typeof manual.city, 'string');
});

test('workflow 01 Instantly branch: an exact US city match becomes the search; no match stops the run; never convert', async () => {
  const target = await targetAt(500000 + (500000 % 2 === 0 ? 0 : 1)); // an even hour: Instantly
  const build = codeNode('01-build-instantly-search.js');
  const places = items([{ items: [
    { label: `${target.city}, ON`, city: target.city, state: 'ON', country: 'CA', lat: 1, long: 2 },
    { label: `${target.city}, ${target.state_code}`, city: target.city, state: target.state_code, country: 'US', lat: 27.9, long: -82.4 },
  ] }]);
  const [search] = jsonOf(await build(places, { 'Pick Search Target': items([target]) }));
  assert.deepEqual(search.request, {
    filters: { query: target.instantly_query, location: { label: `${target.city}, ${target.state_code}`, city: target.city,
      state: target.state_code, country: 'US', lat: 27.9, long: -82.4 }, max_locations: 5 },
    page_size: 25,
  });
  await assert.rejects(build(items([{ items: [{ city: 'Elsewhere', state: 'ZZ', country: 'US' }] }]), { 'Pick Search Target': items([target]) }),
    /no US city match/);
  // Instantly may spell "St. Petersburg" out, or give the state's name.
  const stPete = { ...target, city: 'St. Petersburg', state: 'Florida', state_code: 'FL' };
  const [spelled] = jsonOf(await build(items([{ items: [{ label: 'Saint Petersburg, Florida', city: 'Saint Petersburg', state: 'Florida',
    country: 'United States' }] }]), { 'Pick Search Target': items([stPete]) }));
  assert.equal(spelled.request.filters.location.city, 'Saint Petersburg');
  // No Code node calls the paid convert endpoint (2 credits a lead, writes leads into the workspace).
  for (const file of readdirSync(N8N).filter((f) => f.endsWith('.js'))) {
    const code = source(file).replace(/^\s*\/\/.*$/gm, '');
    assert.doesNotMatch(code, /local-business-search\/convert/, file);
  }
});

// --- Workflow 01: two sources, one shape ------------------------------------------------------------------------

const NORMALIZE = codeNode('01-normalize-businesses.js');
const instantlyBusiness = (key, extra = {}) => ({
  id: `ilbs-${key}`, place_id: `fixture-ilbs-place-${key}`, name: `Fixture ILBS ${key.toUpperCase()} Plumbing`, category: 'Plumber',
  address: `${key} Main St, Tampa, FL`, city: 'Tampa', state: 'FL', country: 'United States', lat: 27.9, long: -82.4,
  website: `https://www.fixture-ilbs-${key}.test/`, domain: `fixture-ilbs-${key}.test`, rating: 4.7, reviews: 52, locations: 1,
  has_email: true, ...extra,
});

test('workflow 01 normalize: Instantly and Outscraper answers become the same fields, each with its real source', async () => {
  const outscraper = items([{ data: [[
    { place_id: 'fixture-os-1', name: 'Fixture OS Roofing', business_status: 'OPERATIONAL', category: 'Roofing contractor',
      website: 'https://fixture-os-1.test', country_code: 'US', city: 'Tampa', state: 'FL', phone: '(813) 555-0140', rating: 4.5, reviews: 10 },
    { place_id: 'fixture-os-2', name: 'Fixture OS Closed', business_status: 'CLOSED_PERMANENTLY', website: 'https://fixture-os-2.test' },
  ]] }]);
  const [os] = jsonOf(await NORMALIZE(outscraper));
  assert.deepEqual([os.source, os.discovery, os.domain, os.country, os.phone], ['outscraper', { source: 'outscraper' }, 'fixture-os-1.test', 'US', '(813) 555-0140']);
  assert.equal(jsonOf(await NORMALIZE(outscraper)).length, 1, 'a closed business is dropped');

  const instantly = items([{ items: [
    instantlyBusiness('a'),
    instantlyBusiness('b', { country: 'Mexico', id: 77 }),
    instantlyBusiness('a', { id: 'repeat-place' }), // same place ID in one answer
    instantlyBusiness('c', { place_id: 'fixture-ilbs-place-c2', domain: 'fixture-ilbs-a.test' }), // same website as a
    instantlyBusiness('d', { website: 'https://www.facebook.com/fixtured', domain: 'facebook.com' }),
    instantlyBusiness('e', { website: 'https://facebook.com/fixturee', domain: 'facebook.com' }),
    { id: 'no-place', name: 'No Place Plumbing' },
  ] }]);
  const out = jsonOf(await NORMALIZE(instantly));
  assert.deepEqual(out.map((b) => b.google_place_id), ['fixture-ilbs-place-a', 'fixture-ilbs-place-b', 'fixture-ilbs-place-d', 'fixture-ilbs-place-e'],
    'a repeated place or website is dropped; a shared host (facebook.com) is not a website match');
  const [a, b] = out;
  assert.deepEqual(a, {
    google_place_id: 'fixture-ilbs-place-a', business_name: 'Fixture ILBS A Plumbing', business_category: 'Plumber',
    website: 'https://www.fixture-ilbs-a.test/', domain: 'fixture-ilbs-a.test', phone: null, address: 'a Main St, Tampa, FL',
    city: 'Tampa', state: 'FL', country: 'US', rating: 4.7, review_count: 52, has_online_booking: null, working_hours: {},
    service_options: {}, source: 'instantly_local_search',
    discovery: { source: 'instantly_local_search', instantly_business_id: 'ilbs-a', locations: 1, has_email: true },
  }, 'nothing Instantly does not give (phone, hours, booking) is filled in');
  assert.deepEqual([b.country, b.discovery.instantly_business_id], ['Mexico', '77'], 'a non-US country is kept as given');
});

const EXCLUSION_CASES = [
  ['Barber shop', 'Fade Masters of Fixture', true],
  ['Hair salon', "Joe's Barbershop", true],
  ['Hair salon', 'Barbería El Corte', true],
  ['Hair salon', 'Fixture Barber Shop', true],
  ['Plumber', 'Barber Plumbing Co', false],
  ['Day spa', 'Serenity Fixture', true],
  ['Spa', 'Relax Fixture', true],
  ['Medical spa', 'Glow Fixture', true],
  ['Massage therapist', 'Fixture Day Spa', true],
  ['Skin care clinic', 'Luxe Med Spa', true],
  ['Pool cleaning service', 'Sunshine Pool & Spa', false],
  ['Swimming pool and spa contractor', 'Blue Water Fixture', false],
  ['Hot tub repair service', 'Spa Doctor Fixture', false],
  ['Plumber', 'Spanish Plumbing Fixture', false],
  ['HVAC contractor', 'Space Air Fixture', false],
  [null, null, false],
];

test('barbershops and spas: Workflow 01 and the database exclude exactly the same businesses', async () => {
  const answer = items([{ items: EXCLUSION_CASES.map(([category, name], i) => ({
    place_id: `fixture-ex-${i}`, name: name ?? `Fixture Unnamed ${i}`, category, country: 'US', domain: `fixture-ex-${i}.test` })) }]);
  const kept = new Set(jsonOf(await NORMALIZE(answer)).map((b) => b.google_place_id));
  await inTransaction(db, async ({ asPostgres }) => {
    for (const [i, [category, name, excluded]] of EXCLUSION_CASES.entries()) {
      const [{ x }] = await asPostgres('SELECT email_outreach.is_excluded_business($1, $2) AS x', [category, name ?? `Fixture Unnamed ${i}`]);
      assert.equal(x, excluded, `database: ${category} / ${name}`);
      assert.equal(!kept.has(`fixture-ex-${i}`), excluded, `Workflow 01: ${category} / ${name}`);
    }
  });
});

// --- Workflow 01: end to end with Instantly as the source ------------------------------------------------------

/** Search answer → POST /leads, with the real Code nodes and fictional Outscraper contacts and Claude answers. */
async function runInstantlySearch(n8n, businesses, { staticData = {}, target } = {}) {
  const normalized = await NORMALIZE(items([{ items: businesses }]));
  const checks = jsonOf(await codeNode('01-build-duplicate-check.js')(normalized));
  if (checks.length === 0) return { kept: [], stored: [] };
  const check = await n8n.post('/leads/check', checks[0]);
  const nodes = { 'Normalize Businesses': normalized, ...(target ? { 'Pick Search Target': items([target]) } : {}) };
  const kept = await codeNode('01-keep-new-businesses.js')(items([check]), nodes, staticData);
  if (kept.length === 0) return { check, kept: [], stored: [] };
  const domains = jsonOf(kept).map((b) => b.domain);
  const contacts = items([{ data: [domains.map((d) => ({ query: d,
    emails: [{ value: `Owner@${d}`, full_name: 'Fixture Owner', title: 'Owner', source: `https://${d}/contact` }] }))] }]);
  const verified = items([{ data: [domains.map((d) => ({ query: `owner@${d}`, status: 'RECEIVING', status_details: 'SMTP Validated' }))] }]);
  const merged = await codeNode('01-merge-lead-data.js')(verified, { 'Keep New Businesses': kept, 'Fetch Business Contacts': contacts });
  const claude = items(domains.map((d) => ({ content: [{ type: 'text', text: JSON.stringify({
    lead_score: 74, selected_email: `owner@${d}`, recommended_language: 'English', personalized_pitch: '' }) }] })));
  const qualified = await codeNode('01-validate-ai-qualification.js')(claude, { 'Merge Lead Data': merged });
  const stored = [];
  for (const lead of jsonOf(qualified)) stored.push(await n8n.post('/leads', lead));
  return { check, kept: jsonOf(kept), stored };
}

test('workflow 01 end to end: an Instantly lead is stored with its source, qualified, and never looked up twice', async () => {
  await inTransaction(db, async ({ service, asPostgres }) => {
    const n8n = http(service);
    // Outscraper found one of them first.
    const os = await n8n.post('/leads', { google_place_id: 'fixture-ilbs-place-b', business_name: 'Fixture ILBS B Plumbing',
      domain: 'fixture-ilbs-b.test', country: 'US', source: 'outscraper', contacts: [] });
    assert.equal(os.status, 'success');
    // ...and a second branch of another business, stored under its own place ID.
    await n8n.post('/leads', { google_place_id: 'fixture-other-branch', business_name: 'Fixture C Main Office',
      domain: 'fixture-ilbs-c.test', country: 'US', source: 'outscraper', contacts: [] });

    const target = { industry: 'plumbers', city: 'Tampa', state_code: 'FL', rotation_hour: 123, limits: { max_new_per_run: 10, max_lookups_per_day: 120 } };
    const answer = [
      instantlyBusiness('a', { has_email: false, reviews: 400 }),
      instantlyBusiness('b'), // same place ID as the Outscraper lead
      instantlyBusiness('c'), // same website as a stored lead, other place ID
      instantlyBusiness('d', { website: null, domain: null }), // no website: no address can be on its domain
      instantlyBusiness('e', { category: 'Barber shop' }),
      instantlyBusiness('f', { has_email: true, reviews: 3 }),
    ];
    const run = await runInstantlySearch(n8n, answer, { target });
    assert.deepEqual(run.check.existing_place_ids, ['fixture-ilbs-place-b']);
    assert.deepEqual(run.check.existing_domains.sort(), ['fixture-ilbs-b.test', 'fixture-ilbs-c.test']);
    assert.deepEqual(run.kept.map((b) => b.google_place_id), ['fixture-ilbs-place-f', 'fixture-ilbs-place-a'],
      'only new businesses with a website; the one Instantly knows an email for first');
    assert.deepEqual(run.stored.map((s) => [s.status, s.auto_qualified, s.duplicate_of]), [['success', true, null], ['success', true, null]]);

    const rows = await asPostgres(`SELECT google_place_id, source, ai_analysis->'discovery' AS discovery, status, approved_for_outreach
      FROM email_outreach.leads WHERE google_place_id LIKE 'fixture-ilbs-place-%' ORDER BY google_place_id`);
    assert.deepEqual(rows.map((r) => [r.google_place_id, r.source, r.status, r.approved_for_outreach]), [
      ['fixture-ilbs-place-a', 'instantly_local_search', 'approved', true],
      ['fixture-ilbs-place-b', 'outscraper', 'pending_review', false],
      ['fixture-ilbs-place-f', 'instantly_local_search', 'approved', true],
    ]);
    assert.deepEqual(rows[0].discovery, { source: 'instantly_local_search', instantly_business_id: 'ilbs-a', locations: 1, has_email: false,
      search: { industry: 'plumbers', city: 'Tampa', state: 'FL', rotation_hour: 123 } });
    const [{ eligible, basis }] = (await asPostgres(`SELECT (email_outreach.email_eligibility(c.id)->>'eligible')::boolean AS eligible,
      email_outreach.email_eligibility(c.id)->>'basis' AS basis FROM email_outreach.contacts c WHERE c.email = 'owner@fixture-ilbs-a.test'`));
    assert.deepEqual([eligible, basis], [true, 'b2b_policy'], 'the same eligibility rules as any Outscraper lead');

    // The next hour returns the same businesses: nothing is looked up or stored again.
    const again = await runInstantlySearch(n8n, answer, { target });
    assert.deepEqual([again.kept, again.stored], [[], []]);
  });
});

test('workflow 01 spend caps: at most max_new_per_run a run and max_lookups_per_day a day', async () => {
  await inTransaction(db, async ({ service }) => {
    const n8n = http(service);
    const many = Array.from({ length: 14 }, (_, i) => instantlyBusiness(`cap${i}`));
    const today = new Date().toISOString().slice(0, 10);
    const target = (limits) => ({ industry: 'plumbers', city: 'Tampa', state_code: 'FL', rotation_hour: 1, limits });

    const perRun = await runInstantlySearch(n8n, many, { staticData: {}, target: target({ max_new_per_run: 10, max_lookups_per_day: 120 }) });
    assert.equal(perRun.kept.length, 10);

    const budget = { lookup_day: today, lookups: 118 };
    const nearCap = await runInstantlySearch(n8n, many, { staticData: budget, target: target({ max_new_per_run: 10, max_lookups_per_day: 120 }) });
    assert.deepEqual([nearCap.kept.length, budget.lookups], [2, 120], 'two left for today');
    const atCap = await runInstantlySearch(n8n, many, { staticData: budget, target: target({ max_new_per_run: 10, max_lookups_per_day: 120 }) });
    assert.deepEqual([atCap.kept.length, budget.lookups], [0, 120], 'nothing more today');

    const yesterday = { lookup_day: '2000-01-01', lookups: 500 };
    const newDay = await runInstantlySearch(n8n, many, { staticData: yesterday, target: target({ max_new_per_run: 3, max_lookups_per_day: 120 }) });
    assert.deepEqual([newDay.kept.length, yesterday.lookup_day, yesterday.lookups], [2, today, 2],
      'a new day resets the budget (two of the businesses were stored by the earlier runs)');
  });
});

test('workflow 01: a failed duplicate check stops the run before any lookup', async () => {
  const keep = codeNode('01-keep-new-businesses.js');
  const normalized = await NORMALIZE(items([{ items: [instantlyBusiness('z')] }]));
  await assert.rejects(keep(items([{ status: 'error', error: 'Duplicate check failed' }]), { 'Normalize Businesses': normalized }),
    /Duplicate check failed/);
  assert.deepEqual(jsonOf(await codeNode('01-build-duplicate-check.js')([])), [], 'no businesses: no check, the run ends');
});

// --- Database and API: sources, duplicates, exclusions --------------------------------------------------------

test('store_lead keeps the real source, refuses invented ones, and stores one lead per website across sources', async () => {
  await inTransaction(db, async ({ service, asPostgres }) => {
    const n8n = http(service, { expectOk: false });
    const lead = (n, extra = {}) => ({ google_place_id: `fixture-src-${n}`, business_name: `Fixture Source ${n}`,
      domain: `fixture-src-${n}.test`, country: 'US', contacts: [], ...extra });

    assert.equal((await n8n.post('/leads', lead(1, { source: 'instantly_local_search' }))).body.status, 'success');
    assert.equal((await n8n.post('/leads', lead(2))).body.status, 'success', 'no source: Outscraper, as before');
    for (const bad of ['manual_e2e_test', 'csv', '', 7]) {
      assert.equal((await n8n.post('/leads', lead(3, { source: bad }))).status, 400, `source ${JSON.stringify(bad)}`);
    }
    assert.equal((await n8n.post('/leads', lead(3, { discovery: 'x' }))).status, 400);
    const rows = await asPostgres(`SELECT google_place_id, source FROM email_outreach.leads WHERE google_place_id LIKE 'fixture-src-%' ORDER BY 1`);
    assert.deepEqual(rows.map((r) => [r.google_place_id, r.source]), [['fixture-src-1', 'instantly_local_search'], ['fixture-src-2', 'outscraper']]);
    await assert.rejects(service(`SELECT public.plw_outreach_store_lead($1::jsonb)`, [JSON.stringify(lead(4, { source: 'manual_e2e_test' }))]),
      /Invalid lead source/, 'the database refuses it too');

    // Duplicates: same place (any source), same website (other place), shared hosts never match.
    const samePlace = await n8n.post('/leads', lead(1, { source: 'outscraper', domain: 'fixture-src-other.test' }));
    assert.deepEqual([samePlace.body.status, samePlace.body.duplicate_of, samePlace.body.lead_id], ['duplicate', 'place_id', null]);
    const sameSite = await n8n.post('/leads', lead(5, { domain: 'FIXTURE-SRC-1.test' }));
    assert.deepEqual([sameSite.body.status, sameSite.body.duplicate_of], ['duplicate', 'domain']);
    assert.equal((await n8n.post('/leads', lead(6, { domain: 'facebook.com' }))).body.status, 'success');
    assert.equal((await n8n.post('/leads', lead(7, { domain: 'facebook.com' }))).body.status, 'success', 'a shared host is not a website match');

    // Barbershops and spas are never stored.
    const barber = await n8n.post('/leads', lead(8, { business_category: 'Barber shop' }));
    assert.deepEqual([barber.status, barber.body.status, barber.body.lead_id], [200, 'excluded', null]);
    assert.equal((await asPostgres(`SELECT count(*)::int AS n FROM email_outreach.leads WHERE google_place_id = 'fixture-src-8'`))[0].n, 0);

    // The duplicate check reports both; a caller that sends only place IDs is answered as before.
    const check = await n8n.post('/leads/check', { place_ids: ['fixture-src-1', 'nope'], domains: ['Fixture-Src-2.test', 'facebook.com', 'new.test'] });
    assert.deepEqual([check.body.existing_place_ids, check.body.existing_domains], [['fixture-src-1'], ['fixture-src-2.test']]);
    const old = await n8n.post('/leads/check', { place_ids: ['fixture-src-2'] });
    assert.deepEqual([old.body.existing_place_ids, old.body.existing_domains], [['fixture-src-2'], []]);
    const [{ r }] = await service(`SELECT public.plw_outreach_check_leads(ARRAY['fixture-src-1']) AS r`);
    assert.deepEqual(r, { status: 'success', existing_place_ids: ['fixture-src-1'], existing_domains: [] }, 'v18 calls without domains');
  });
});

test('API contract: domains are validated and passed on only when given; excluded and older answers are accepted', async () => {
  const calls = [];
  const rpc = (data) => async (name, args) => {
    calls.push({ name, args });
    return { ok: true, data };
  };
  const call = (route, body, data) => handleApiRequest({ method: 'POST', pathname: `/functions/v1/plw-outreach-api${route}`,
    contentType: 'application/json', contentLength: null, readBody: async () => JSON.stringify(body), rpc: rpc(data) });

  await call('/leads/check', { place_ids: ['a', 'a'] }, { status: 'success', existing_place_ids: [] });
  assert.deepEqual(calls.at(-1).args, { place_ids: ['a'] }, 'no domains argument for a request without domains');
  await call('/leads/check', { place_ids: ['a'], domains: ['X.test', 'x.test'] }, { status: 'success', existing_place_ids: [], existing_domains: [] });
  assert.deepEqual(calls.at(-1).args, { place_ids: ['a'], domains: ['x.test'] });
  const n = calls.length;
  for (const domains of ['x.test', [1], ['no spaces.test'], ['http://x.test'], Array(101).fill('x.test')]) {
    assert.equal((await call('/leads/check', { place_ids: ['a'], domains }, {})).status, 400, JSON.stringify(domains).slice(0, 40));
  }
  assert.equal(calls.length, n, 'refused before the database');
  const older = await call('/leads/check', { place_ids: ['a'] }, { status: 'success', existing_place_ids: ['a'] });
  assert.deepEqual(older.body, { status: 'success', existing_place_ids: ['a'], existing_domains: [] }, 'an answer without domains');
  assert.equal((await call('/leads/check', { place_ids: ['a'] }, { status: 'success', existing_place_ids: [], existing_domains: 'x' })).status, 502);

  const excluded = await call('/leads', { google_place_id: 'p', business_name: 'B', contacts: [] }, { status: 'excluded', business_name: 'B', contacts_saved: 0 });
  assert.deepEqual(excluded.body, { status: 'excluded', lead_id: null, business_name: 'B', contacts_saved: 0, approved_for_outreach: false,
    auto_qualified: false, duplicate_of: null });
  assert.equal((await call('/leads', { google_place_id: 'p', business_name: 'B', contacts: [] }, { status: 'stored' })).status, 502);
});

test('privileges: the new rules and the duplicate check are callable only as the n8n API (service_role)', async () => {
  await inTransaction(db, async ({ call }) => {
    for (const role of ['anon', 'authenticated']) {
      for (const sql of [`SELECT public.plw_outreach_check_leads(ARRAY['x'], ARRAY['x.test'])`,
        `SELECT email_outreach.is_excluded_business('Spa', 'x')`, `SELECT email_outreach.is_shared_web_host('x.test')`]) {
        await assert.rejects(call(null, sql, [], { gateway: null, role }), /permission denied/, `${role}: ${sql}`);
      }
    }
  });
});

// --- Workflow 02: up to 25 openings a run (5 until 2026-12-18), checked against the facts ----------------------------------------

const SPLIT = codeNode('02-split-approved-leads.js');
const VALIDATE = codeNode('02-validate-opening.js');
const claudeSays = (answer) => ({ content: [{ type: 'text', text: typeof answer === 'string' ? answer : JSON.stringify(answer) }] });

test('workflow 02 split: at most 25 eligible leads, and an unexpected answer stops the run', async () => {
  const lead = (i) => ({ contact_id: `c0000000-0000-4000-8000-${String(i).padStart(12, '0')}`, business_name: `Fixture ${i}`,
    email_eligible: true, eligibility_basis: 'b2b_policy', facts: { google_rating: 4.5 } });
  const out = jsonOf(await SPLIT(items([{ status: 'success', sending_enabled: false, total_leads: 27,
    leads: [{ ...lead(99), email_eligible: false }, ...Array.from({ length: 26 }, (_, i) => lead(i + 1))] }])));
  assert.equal(out.length, 25);
  assert.ok(out.every((l) => l.business_name !== 'Fixture 99'), 'an ineligible lead never counts');
  assert.deepEqual(jsonOf(await SPLIT(items([{ status: 'success', sending_enabled: false, total_leads: 0, leads: [] }]))), [],
    'an empty queue ends quietly');
  await assert.rejects(SPLIT(items([{ status: 'success', sending_enabled: true, leads: [] }])), /Unexpected/);
  await assert.rejects(SPLIT(items([{ status: 'error' }])), /Unexpected/);
});

test('workflow 02 validate: evidence must be in the facts; anything unproven goes to a person; nothing is rewritten', async () => {
  const lead = { contact_id: F.contactReady, business_name: 'Fixture Roofing LLC', business_category: 'Roofing contractor',
    city: 'Tampa', state: 'FL', domain: 'fixture-roofing.test',
    facts: { google_rating: 4.7, google_review_count: 52, opening_hours: { Saturday: '9AM-5PM', Sunday: 'Closed' },
      website_description: 'Same-day leak repair across Hillsborough County.' } };
  const answers = [
    { personalizedOpening: 'Saw that Fixture Roofing LLC offers same-day leak repair in Tampa and is open Saturdays from 9AM to 5PM.',
      evidence_used: ['website_description: Same-day leak repair across Hillsborough County.', 'opening_hours: Saturday 9AM-5PM', 'city: Tampa'],
      validation_warnings: [] },
    { personalizedOpening: 'Noticed Fixture Roofing LLC has a 4.9 rating from 52 reviews.',
      evidence_used: ['google_rating: 4.9', 'google_review_count: 52'], validation_warnings: [] },
    { personalizedOpening: 'Saw that Fixture Roofing LLC has served Tampa for 30 years.',
      evidence_used: ['years_in_business: 30'], validation_warnings: [] },
    { personalizedOpening: 'Saw that Fixture Roofing LLC is a roofing company in Tampa.', evidence_used: ['Roofing contractor in Tampa'],
      validation_warnings: ['insufficient_facts'] },
    '```json\n{"personalizedOpening": "Saw that Fixture Roofing LLC handles leak repair.", "evidence_used": ["website_description: leak repair"], "validation_warnings": []}\n```',
    'I cannot help with that.',
    { personalizedOpening: '', evidence_used: [], validation_warnings: [] },
    { personalizedOpening: 'Saw that Fixture Roofing LLC fixes roofs.', evidence_used: [], validation_warnings: [] },
  ];
  const out = jsonOf(await VALIDATE(items(answers.map(claudeSays)), { 'Split Approved Leads': items(answers.map(() => lead)) }));
  assert.deepEqual(out[0], { store: true, contact_id: F.contactReady, personalizedOpening: answers[0].personalizedOpening,
    evidence_used: answers[0].evidence_used, validation_warnings: [] }, 'grounded: no warning, stored as written');
  assert.deepEqual(out[1].validation_warnings, ['evidence_not_in_facts: google_rating: 4.9', 'number_not_in_facts: 4.9']);
  assert.deepEqual(out[2].validation_warnings, ['evidence_unknown_fact: years_in_business: 30', 'number_not_in_facts: 30']);
  assert.deepEqual(out[3].validation_warnings, ['insufficient_facts', 'evidence_unattributed: Roofing contractor in Tampa']);
  assert.deepEqual([out[4].store, out[4].validation_warnings], [true, []], 'a fenced JSON answer is read');
  assert.deepEqual(out.slice(5).map((o) => [o.store, o.reason]), [[false, 'Claude gave no readable JSON'],
    [false, 'Claude gave an empty opening'], [false, 'Claude cited no evidence']]);
});

/** A qualified Instantly-sourced lead with facts, through POST /leads. */
const storeFactLead = (n8n, n) => n8n.post('/leads', {
  google_place_id: `fixture-wf02-${n}`, business_name: `Fixture WF${"ABCDEFGHIJ"[n - 1]} Roofing`, business_category: 'Roofing contractor',
  website: `https://fixture-wf02-${n}.test`, domain: `fixture-wf02-${n}.test`, city: 'Tampa', state: 'FL', country: 'US',
  rating: 4.7, review_count: 50 + n, source: 'instantly_local_search', lead_score: 74, status: 'pending_review',
  selected_email: `owner@fixture-wf02-${n}.test`,
  contacts: [{ email: `owner@fixture-wf02-${n}.test`, full_name: 'Fixture Owner', source: `https://fixture-wf02-${n}.test/contact`,
    verification_status: 'RECEIVING', verification_details: 'SMTP Validated' }],
});

/** Workflow 02 for one run: queue → Claude (fictional, `write`) → validate → payload → store → route. */
async function runWorkflow02(n8n, write) {
  const split = await SPLIT(items([await n8n.get('/leads/approved')]));
  const claude = items(jsonOf(split).map((l) => claudeSays(write(l))));
  const validated = jsonOf(await VALIDATE(claude, { 'Split Approved Leads': split })).filter((v) => v.store);
  const payloads = jsonOf(await codeNode('02-build-review-payload.js')(items(validated)));
  const answers = [];
  for (const p of payloads) answers.push(await n8n.post('/content/reviews', p));
  return { split: jsonOf(split), routed: jsonOf(await codeNode('02-route-review-answer.js')(items(answers))) };
}

test('workflow 02 end to end: up to 25 openings a run, grounded ones approved, the rest for a person, nothing imported', async () => {
  await inTransaction(db, async ({ service, asPostgres }) => {
    const n8n = http(service);
    for (let n = 1; n <= 7; n++) assert.equal((await storeFactLead(n8n, n)).auto_qualified, true);
    const write = (l) => (l.facts.google_review_count === 52
      ? { personalizedOpening: `Saw that ${l.business_name} in Tampa lists a 4.9 Google rating.`, evidence_used: ['google_rating: 4.9'], validation_warnings: [] }
      : { personalizedOpening: `Saw that ${l.business_name} in Tampa has ${l.facts.google_review_count} Google reviews.`,
        evidence_used: [`google_review_count: ${l.facts.google_review_count}`, 'city: Tampa'], validation_warnings: [] });

    const first = await runWorkflow02(n8n, write);
    assert.equal(first.split.length, 7, 'all seven in one run (up to 25)');
    const second = await runWorkflow02(n8n, write);
    assert.equal(second.split.length, 0, 'every lead has an opening: the queue is empty');

    const routed = [...first.routed, ...second.routed];
    assert.equal(routed.length, 7);
    const flagged = routed.filter((r) => r.needs_person);
    assert.equal(flagged.length, 1, 'the opening citing a rating the facts do not have');
    assert.deepEqual(flagged[0].reasons, ['has_warnings']);
    assert.ok(routed.every((r) => r.sending_enabled === false));
    const [{ approved, imported }] = await asPostgres(`SELECT count(*) FILTER (WHERE review_status = 'approved')::int AS approved,
      count(*) FILTER (WHERE import_status <> 'not_imported')::int AS imported FROM email_outreach.content_reviews r
      JOIN email_outreach.contacts c ON c.id = r.contact_id WHERE c.email LIKE 'owner@fixture-wf02-%'`);
    assert.deepEqual([approved, imported], [6, 0], 'approved openings wait for a batch: generation never imports');
    assert.equal((await n8n.get('/content/approved')).total_leads, 0, 'nothing reaches Workflow 03 without a batch');
  });
});

// --- Workflow 03: controlled batch import ------------------------------------------------------------------------

const instantlyAnswer = (req, extra = {}) => ({ id: F.INSTANTLY_LEAD, email: req.email.toUpperCase(), campaign: req.campaign,
  payload: { ...req.custom_variables }, status: 1, ...extra });

/** Workflow 03 for one run, with a fictional Instantly that answers `instantly(request)`. */
async function runWorkflow03(n8n, instantly, { beforeValidate } = {}) {
  const openings = await n8n.get('/content/approved');
  const authorized = await codeNode('03-authorize-batch-import.js')(items([openings]));
  const reservations = [];
  for (const a of jsonOf(authorized)) reservations.push(await n8n.post('/import/reserve', { review_id: a.review_id }));
  const toValidate = jsonOf(await codeNode('03-check-reservation.js')(items(reservations)));
  if (beforeValidate) await beforeValidate();
  const validated = [];
  for (const body of toValidate) validated.push(await n8n.post('/import/validate', body));
  const checked = jsonOf(await codeNode('03-confirm-final-check.js')(items(validated)));
  const results = [];
  for (const c of checked.filter((x) => !x.proceed)) results.push(await n8n.post('/import/result', c.result));
  const proceed = checked.filter((x) => x.proceed);
  const built = await codeNode('03-build-instantly-lead.js')(items(proceed), { 'Get Batch Openings': items([openings]) });
  const sent = jsonOf(built).map((b) => b.instantly_request);
  const answers = items(sent.map((req) => instantly(req)));
  const outcomes = jsonOf(await codeNode('03-build-import-result.js')(answers, { 'Build Instantly Lead': built }));
  for (const o of outcomes) results.push(await n8n.post('/import/result', o.result));
  return { authorized: jsonOf(authorized), reservations, sent, outcomes, results };
}

test('workflow 03 end to end: nothing without a batch; a batch is imported in one run; every Instantly answer is recorded', async () => {
  await inTransaction(db, async ({ service, admin, asPostgres }) => {
    const n8n = http(service);
    for (let n = 1; n <= 7; n++) await storeFactLead(n8n, n);
    const write = (l) => ({ personalizedOpening: `Saw that ${l.business_name} in Tampa has ${l.facts.google_review_count} Google reviews.`,
      evidence_used: [`google_review_count: ${l.facts.google_review_count}`], validation_warnings: [] });
    await runWorkflow02(n8n, write);
    await runWorkflow02(n8n, write);
    const reviews = (await asPostgres(`SELECT r.id FROM email_outreach.content_reviews r JOIN email_outreach.contacts c ON c.id = r.contact_id
      WHERE c.email LIKE 'owner@fixture-wf02-%' AND r.review_status = 'approved' ORDER BY c.email`)).map((r) => r.id);
    assert.equal(reviews.length, 7);

    let calls = 0;
    const none = await runWorkflow03(n8n, () => { calls++; return {}; });
    assert.deepEqual([none.authorized, none.sent, calls], [[], [], 0], 'hourly runs without a batch import nothing');

    const [{ r: batch }] = await admin('SELECT public.plw_outreach_admin_create_import_batch($1, 4, $2) AS r', [reviews.slice(0, 5), 'Five approved.']);
    assert.equal(batch.status, 'success');
    let lead = 0;
    const leadId = () => `d1000000-0000-4000-8000-${String(++lead).padStart(12, '0')}`;
    const answers = [
      (req) => instantlyAnswer(req, { id: leadId() }), // imported
      (req) => instantlyAnswer(req, { id: leadId(), campaign: F.OTHER_UUID }), // an existing lead elsewhere
      () => ({ error: { message: 'Request failed with status code 429', httpCode: '429' } }), // n8n's Continue On Fail item
      () => ({}), // skipped: no lead returned
      (req) => instantlyAnswer(req, { id: leadId(), payload: { plw_review_id: F.OTHER_UUID } }),
    ];
    let i = 0;
    const run = await runWorkflow03(n8n, (req) => answers[i++](req));
    assert.equal(run.sent.length, 5, 'the whole batch in one run');
    for (const req of run.sent) {
      assert.deepEqual(Object.keys(req).sort(), ['campaign', 'company_name', 'custom_variables', 'email', 'skip_if_in_campaign',
        'skip_if_in_workspace', 'verify_leads_on_import', 'website']);
      assert.deepEqual([req.campaign, req.skip_if_in_workspace, req.verify_leads_on_import], [F.CAMPAIGN, true, true],
        'Instantly verifies each address on import (owner decision 2026-12-22)');
      assert.deepEqual(Object.keys(req.custom_variables), ['plw_review_id', 'personalizedOpening', 'tradeLine']);
      assert.match(req.custom_variables.tradeLine, /^What happens when .+\?.+\.$/, 'a trade paragraph (owner, 2026-12-30)');
    }
    assert.deepEqual(run.outcomes.map((o) => o.result.outcome), ['imported', 'import_failed', 'import_failed', 'import_failed', 'import_failed']);
    assert.match(run.outcomes[2].result.error, /HTTP 429/);
    assert.deepEqual(run.results.map((r) => [r.status, r.reconciliation_required]),
      [['success', false], ...Array(4).fill(['success', true])], 'each failure waits for reconciliation');

    // A second batch for the other two; revoked between reservation and the final check.
    await admin('SELECT public.plw_outreach_admin_revoke_import_batch($1, $2)', [batch.batch_id, 'Imported.']);
    const [{ r: batch2 }] = await admin('SELECT public.plw_outreach_admin_create_import_batch($1, 4, $2) AS r', [reviews.slice(5), 'The other two.']);
    assert.equal(batch2.status, 'success');
    const late = await runWorkflow03(n8n, () => { calls++; return {}; }, {
      beforeValidate: () => admin('SELECT public.plw_outreach_admin_revoke_import_batch($1, $2)', [batch2.batch_id, 'Owner stop.']),
    });
    assert.deepEqual([late.reservations.filter((r) => r.status === 'reserved').length, late.sent.length, calls], [2, 0, 0],
      'emergency stop: nothing reaches Instantly');
    assert.deepEqual(late.results.map((r) => r.reconciliation_required), [true, true]);
    const after = await runWorkflow03(n8n, () => { calls++; return {}; });
    assert.deepEqual([after.authorized, calls], [[], 0]);
    const [{ imported, failed, left }] = await asPostgres(`SELECT count(*) FILTER (WHERE import_status = 'imported')::int AS imported,
      count(*) FILTER (WHERE import_status = 'import_failed')::int AS failed, count(*) FILTER (WHERE import_status = 'not_imported')::int AS left
      FROM email_outreach.content_reviews WHERE id = ANY($1::uuid[])`, [reviews]);
    assert.deepEqual([imported, failed, left], [1, 6, 0]);
  });
});

test('workflow 03 authorize: at most 25 a run (5 until 2026-12-18), only batch-authorized, eligible, not-imported openings', async () => {
  const row = (i, extra = {}) => ({ batch_authorized: true, batch_id: '33333333-3333-4333-8333-333333333333',
    review_id: `44444444-4444-4444-8444-${String(i).padStart(12, '0')}`, email_eligible: true, eligibility_basis: 'b2b_policy',
    review_status: 'approved', import_status: 'not_imported', sending_enabled: false, ...extra });
  const out = jsonOf(await codeNode('03-authorize-batch-import.js')(items([{ leads: [
    row(900, { batch_authorized: false }), row(901, { import_status: 'imported' }), ...Array.from({ length: 30 }, (_, i) => row(i + 1))] }])));
  assert.equal(out.length, 25);
  assert.equal(out[0].review_id, '44444444-4444-4444-8444-000000000001', 'the unauthorized and the imported one never count');
});

test('workflow 03 nodes: a reservation that did not happen is dropped; an unchecked item never reaches Instantly', async () => {
  const review = '11111111-1111-4111-8111-111111111111';
  const reservation = '22222222-2222-4222-8222-222222222222';
  const checked = jsonOf(await codeNode('03-check-reservation.js')(items([
    { status: 'not_reserved', review_id: review, import_reserved: false, batch_authorized: false, ready_for_import: false, sending_enabled: false },
    { status: 'reserved', review_id: review.toUpperCase(), reservation_id: reservation, import_reserved: true, batch_authorized: true,
      ready_for_import: false, sending_enabled: false },
  ])));
  assert.deepEqual(checked, [{ review_id: review, reservation_id: reservation }]);
  await assert.rejects(codeNode('03-build-instantly-lead.js')(items([{ proceed: false, review_id: review, reservation_id: reservation }])),
    /did not pass the final check/);
});

test('Build Instantly Lead: the owner-approved paragraph for the business\'s trade, else the general one', async () => {
  const at = (n) => `33333333-3333-4333-8333-${String(n).padStart(12, '0')}`;
  const ready = (n) => ({ proceed: true, status: 'validated', final_eligibility_validated: true, batch_authorized: true,
    campaign_id: F.CAMPAIGN, review_id: at(n).toUpperCase(), reservation_id: at(100 + n), email: `owner${n}@fixture.test`,
    personalizedOpening: 'Saw that Fixture Co. is in Tampa.', sending_enabled: false, business_name: `Fixture ${n}` });
  const categories = ['Roofing contractor', 'Plumber', 'Air conditioning contractor', 'Electrician', 'General contractor',
    'Handyman', 'Painting contractor', 'Lawn care service', 'Pest control service', 'Garage door repair service',
    'Flooring contractor', 'Fence contractor', null];
  const openings = { leads: categories.map((c, n) => ({ review_id: at(n), business_category: c })) };
  const built = jsonOf(await codeNode('03-build-instantly-lead.js')(items(categories.map((_, n) => ready(n))),
    { 'Get Batch Openings': items([openings]) }));
  assert.deepEqual(built.map((b) => b.trade), ['roofing', 'plumbing', 'hvac', 'electrical', 'remodeling', 'handyman', 'painting',
    'landscaping', 'pest_control', 'garage_doors', 'flooring', 'general', 'general']);
  assert.match(built[0].instantly_request.custom_variables.tradeLine, /up on a roof .* the next roofer\.$/);
  assert.match(built[11].instantly_request.custom_variables.tradeLine, /^What happens when you're busy with a customer/);
  for (const b of built) {
    const line = b.instantly_request.custom_variables.tradeLine;
    assert.ok(/^What happens when /.test(line) && line.length <= 200, `${b.trade}: one short paragraph`);
    assert.doesNotMatch(line, /[<>{}$@]|https?:|free|guarantee|million/i, `${b.trade}: plain text, no claims`);
  }
  const alone = jsonOf(await codeNode('03-build-instantly-lead.js')(items([ready(0)])));
  assert.equal(alone[0].trade, 'general', 'no category list: the general line, never an empty one');
});

// --- Every node: no sending, no campaign control ----------------------------------------------------------------

test('the automation nodes never enable sending or control a campaign; only Workflow 03 talks to Instantly leads', async () => {
  const files = ['01-pick-search-target.js', '01-build-instantly-search.js', '01-normalize-businesses.js', '01-build-duplicate-check.js',
    '01-keep-new-businesses.js', '02-split-approved-leads.js', '02-validate-opening.js', '03-check-reservation.js',
    '03-build-instantly-lead.js', '03-build-import-result.js'];
  for (const file of files) {
    const code = source(file).replace(/^\s*\/\/.*$/gm, '');
    assert.doesNotMatch(code, /sending_enabled:\s*true|activate|resume|launch|\/campaigns\//i, file);
  }
  for (const file of files.filter((f) => f.startsWith('02-'))) assert.doesNotMatch(source(file), /instantly\.ai/i, `${file}: content only`);
  const uuid = /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/gi;
  for (const file of files) {
    const ids = source(file).match(uuid) ?? [];
    assert.ok(ids.every((id) => id === F.CAMPAIGN), `${file}: no hard-coded ID other than the campaign`);
  }
  assert.ok(UUID.test(F.CAMPAIGN));
});
