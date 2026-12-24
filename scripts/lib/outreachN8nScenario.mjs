// Synthetic end-to-end run of the n8n deployment package (n8n/deploy/*.json) over simulated hours: the workflow JSON
// the owner imports, executed by scripts/lib/n8nSimulator.mjs, against the real plw-outreach-api v19 handlers and the
// real database functions (PGlite, every migration: live matches them, see the drift check). Instantly, Outscraper and
// Claude are synthetic: fictional businesses on *.synthetic.test, nothing leaves this machine. Used by
// scripts/lib/outreachN8nDeploy.test.mjs (assertions) and scripts/outreach-n8n-simulate.mjs (printed report).
import { readFileSync } from 'node:fs';
import { handleApiRequest, CAMPAIGN_ID } from '../../supabase/functions/plw-outreach-api/handlers.js';
import { runWorkflow } from './n8nSimulator.mjs';
import { API, CREDENTIALS, EXISTING_01, EXISTING_02, WORKFLOWS } from '../n8n-deploy.mjs';
import { inTransaction } from './outreachFixtures.mjs';

const ROOT = new URL('../../', import.meta.url);
export const deployed = (key) => JSON.parse(readFileSync(new URL(`n8n/deploy/${WORKFLOWS[key].file}`, ROOT), 'utf8'));
const repoCode = (file) => readFileSync(new URL(`n8n/${file}`, ROOT), 'utf8');

// The hour whose slot is (Instantly, Tampa, plumbers): hour ≡ 0 mod 682. +341 is (Outscraper, Tampa, plumbers).
export const H0 = 682 * 720;
const at = (hour, minute) => new Date(hour * 3600000 + minute * 60000).toISOString();
const slug = (s) => s.toLowerCase().replace(/[^a-z]+/g, '-').replace(/^-|-$/g, '');

// --- Synthetic providers ---------------------------------------------------------------------------------------------
const WORDS = ['Alder', 'Birch', 'Cedar', 'Dogwood', 'Elm', 'Fir', 'Hazel', 'Juniper', 'Laurel', 'Maple'];
// The five leads ChatGPT stored by hand (source official_business_website, no place ID, status discovered), as
// synthetic replicas: Workflow 01 must leave them as they are and never store a second copy.
export const PRESERVED = WORDS.slice(0, 5).map((w, i) => ({ name: `${w} Preserved Plumbing`, domain: `${slug(w)}-preserved.synthetic.test`,
  verified: i > 0 }));

/** The businesses a search returns for one trade in one city; `both` are listed by both sources (same place ID). */
function catalog(trade, city) {
  const t = slug(trade);
  const c = slug(city);
  const biz = (word, extra = {}) => ({
    key: `${slug(word)}-${t}-${c}`, name: `${word} ${trade.replace(/\b\w/g, (m) => m.toUpperCase())} ${city}`.replace(/\s+/g, ' '),
    category: trade.replace(/\b\w/g, (m) => m.toUpperCase()), domain: `${slug(word)}-${t}-${c}.synthetic.test`, rating: 4.6, reviews: 40 + word.length,
    sources: ['instantly', 'outscraper'], ...extra,
  });
  const list = [
    biz('Alder'),
    biz('Birch'),
    biz('Cedar', { sources: ['instantly'] }),
    biz('Dogwood', { sources: ['outscraper'], hours: { Saturday: '8AM-2PM', Sunday: 'Closed' } }),
    biz('Elm', { category: 'Barber shop', name: `Elm Barbershop ${city}` }),
    biz('Fir', { category: 'Day spa', name: `Fir Day Spa ${city}` }),
    biz('Hazel', { website: 'https://www.facebook.com/hazelsynthetic', domain: 'facebook.com' }),
    biz('Juniper', { contactSource: 'fb' }), // its only address was found on Facebook: never emailable
    biz('Laurel', { sources: ['outscraper'], closed: true }),
  ];
  if (t === 'plumber' && c === 'tampa') {
    list.push(...PRESERVED.map((p, i) => ({ ...biz(WORDS[i]), key: `preserved-${i}`, name: p.name, domain: p.domain })));
  }
  return list;
}
const TRADE_OF = { plumber: 'plumber', 'HVAC contractor': 'hvac contractor', Plumbers: 'plumber', 'HVAC contractors': 'hvac contractor' };

function syntheticInstantly(calls, { failCreateFor = new Set() } = {}) {
  let created = 0;
  return (req) => {
    const path = new URL(req.url).pathname;
    calls.push({ node: req.node, method: req.method, path, credential: Object.values(req.credentials ?? {})[0]?.name });
    if (req.method === 'GET' && path === '/api/v2/local-business-search/places') {
      const [city, state] = String(req.query.q).split(',').map((s) => s.trim());
      return { status: 200, body: { items: [
        { label: `${city}, ON`, city, state: 'ON', country: 'CA', lat: 43.6, long: -79.3 },
        { label: `${city}, ${state}`, city: city.replace(/^St\. /, 'Saint '), state, country: 'US', lat: 27.9, long: -82.4 },
      ] } };
    }
    if (req.method === 'POST' && path === '/api/v2/local-business-search/search') {
      const { query, location } = req.body.filters;
      const items = catalog(TRADE_OF[query] ?? query, location.city).filter((b) => b.sources.includes('instantly')).slice(0, req.body.page_size)
        .map((b) => ({ id: `ilbs-${b.key}`, place_id: `synthetic-place-${b.key}`, name: b.name, category: b.category,
          address: `1 Main St, ${location.city}, ${location.state}`, city: location.city, state: location.state, country: 'US',
          website: b.website ?? `https://www.${b.domain}/`, domain: b.domain, rating: b.rating, reviews: b.reviews, locations: 1,
          has_email: b.contactSource !== 'fb' }));
      return { status: 200, body: { items, next_cursor: null, total: items.length } };
    }
    if (req.method === 'POST' && path === '/api/v2/leads') {
      if (failCreateFor.has(req.body.email)) return { status: 429, body: { message: 'Rate limit' } };
      created += 1;
      return { status: 200, body: { id: `5e000000-0000-4000-8000-${String(created).padStart(12, '0')}`, email: req.body.email,
        campaign: req.body.campaign, payload: { ...req.body.custom_variables }, status: 1 } };
    }
    return { status: 404, body: { message: `not a synthetic route: ${req.method} ${path}` } };
  };
}

const outscraperStandIns = (log) => ({
  [EXISTING_01.mapsSearch]: async (items) => items.map(({ json: t }, i) => {
    log.push({ node: EXISTING_01.mapsSearch, query: `${t.business_type}, ${t.city}, ${t.state}, ${t.country}`, limit: t.limit });
    const places = catalog(TRADE_OF[t.business_type], t.city).filter((b) => b.sources.includes('outscraper')).slice(0, t.limit)
      .map((b) => ({ place_id: `synthetic-place-${b.key}`, name: b.name, business_status: b.closed ? 'CLOSED_PERMANENTLY' : 'OPERATIONAL',
        category: b.category, website: b.website ?? `https://${b.domain}`, phone: '(555) 010-0000', address: `1 Main St, ${t.city}`,
        city: t.city, state: t.state_code, country_code: 'US', rating: b.rating, reviews: b.reviews, working_hours: b.hours ?? {} }));
    return { json: { status: 'Success', data: [places] }, pairedItem: { item: i } };
  }),
  [EXISTING_01.contacts]: async (items) => items.map(({ json: b }, i) => {
    log.push({ node: EXISTING_01.contacts, domain: b.domain });
    const source = b.domain.startsWith('juniper-') ? 'fb' : `https://${b.domain}/contact`;
    return { json: { data: [{ query: b.domain, emails: [{ value: `owner@${b.domain}`, full_name: 'Synthetic Owner', title: 'Owner', source }] }] },
      pairedItem: { item: i } };
  }),
  [EXISTING_01.verification]: async (items) => items.map(({ json }, i) => ({
    json: { data: [(json.data ?? []).flatMap((d) => d.emails ?? []).map((e) => ({ query: e.value.toLowerCase(), status: 'RECEIVING',
      status_details: 'SMTP Validated' }))] },
    pairedItem: { item: i },
  })),
  [EXISTING_01.qualification]: async (items) => items.map(({ json: lead }, i) => {
    const contact = (lead.contacts ?? []).find((c) => c.eligible_for_review);
    return { json: { content: [{ type: 'text', text: JSON.stringify({ lead_score: 74, qualification: 'medium', selected_email: contact?.email ?? null,
      recommended_language: 'English', personalized_pitch: '', approved_for_outreach: false }) }] }, pairedItem: { item: i } };
  }),
});

// Workflow 01's existing nodes after the qualification step (repo code, same request as live), and its unchanged links.
const existing01 = () => ({
  nodes: [
    { name: 'Validate AI Qualification', type: 'n8n-nodes-base.code', parameters: { jsCode: repoCode('01-validate-ai-qualification.js') } },
    { name: EXISTING_01.store, type: 'n8n-nodes-base.httpRequest', credentials: CREDENTIALS.outreach,
      parameters: { method: 'POST', url: `${API}/leads`, sendBody: true, specifyBody: 'json', jsonBody: '={{ JSON.stringify($json) }}' } },
  ],
  // Live links this deployment does not change: contacts → verification, qualification → validation → storage.
  connections: [[EXISTING_01.contacts, EXISTING_01.verification], [EXISTING_01.qualification, 'Validate AI Qualification'],
    ['Validate AI Qualification', EXISTING_01.store]],
});

const claudeStandIn = (log, { unreadableOnce = new Set() } = {}) => async (items) => items.map(({ json: lead }, i) => {
  let text;
  if (unreadableOnce.has(lead.business_name)) {
    unreadableOnce.delete(lead.business_name);
    text = 'Sorry, I cannot write that.';
  } else if (lead.business_name.startsWith('Birch')) {
    // Cites a rating the facts do not have: must go to a person.
    text = JSON.stringify({ personalizedOpening: `Saw that ${lead.business_name} holds a 4.9 Google rating.`, evidence_used: ['google_rating: 4.9'],
      validation_warnings: [] });
  } else {
    const n = lead.facts?.google_review_count;
    text = JSON.stringify({ personalizedOpening: `Saw that ${lead.business_name} has ${n} Google reviews.`,
      evidence_used: [`google_review_count: ${n}`], validation_warnings: [] });
  }
  log.push({ node: EXISTING_02.claude, business: lead.business_name });
  return { json: { content: [{ type: 'text', text }] }, pairedItem: { item: i } };
});

// --- The scenario ----------------------------------------------------------------------------------------------------
/**
 * Runs the timeline in one transaction (always rolled back) on a database with every migration and the fixtures.
 * Returns everything the test asserts and the report prints.
 */
export async function runScenario(db) {
  return inTransaction(db, async ({ service, admin, asPostgres }) => {
    const report = [];
    const apiCalls = [];
    const instantlyCalls = [];
    const providerLog = [];
    const notifications = [];
    const credentialProblems = [];
    const staticData = {};
    const rpc = async (name, args) => {
      const entries = Object.entries(args);
      const isJson = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);
      try {
        const [{ r }] = await service(`SELECT public.${name}(${entries.map(([k, v], i) => `${k} => $${i + 1}${isJson(v) ? '::jsonb' : ''}`).join(', ')}) AS r`,
          entries.map(([, v]) => (isJson(v) ? JSON.stringify(v) : v)));
        return { ok: true, data: r };
      } catch {
        return { ok: false };
      }
    };
    const failCreateFor = new Set();
    const instantly = syntheticInstantly(instantlyCalls, { failCreateFor });
    const router = async (req) => {
      const credential = Object.values(req.credentials ?? {})[0]?.name;
      if (req.url.startsWith(API)) {
        if (credential !== CREDENTIALS.outreach.httpHeaderAuth.name) credentialProblems.push(`${req.node}: ${credential}`);
        const answer = await handleApiRequest({ method: req.method, pathname: new URL(req.url).pathname, contentType: 'application/json',
          contentLength: null, readBody: async () => JSON.stringify(req.body ?? {}), rpc });
        apiCalls.push({ node: req.node, route: new URL(req.url).pathname.replace('/functions/v1/plw-outreach-api', ''), status: answer.status, body: answer.body });
        return answer;
      }
      if (req.url.startsWith('https://api.instantly.ai/')) {
        const expected = req.url.endsWith('/api/v2/leads') ? CREDENTIALS.instantlyCreate : CREDENTIALS.instantlyRead;
        if (credential !== expected.httpHeaderAuth.name) credentialProblems.push(`${req.node}: ${credential}`);
        return instantly(req);
      }
      throw new Error(`unexpected outbound request: ${req.url}`);
    };

    // The five hand-stored leads, as on live (synthetic replicas).
    for (const p of PRESERVED) {
      const [{ id }] = await asPostgres(`INSERT INTO email_outreach.leads (business_name, business_category, website, domain, city, state, country,
        source, status) VALUES ($1, 'Plumber', $2, $3, 'Tampa', 'Florida', 'US', 'official_business_website', 'discovered') RETURNING id`,
      [p.name, `https://${p.domain}`, p.domain]);
      if (p.verified) {
        await asPostgres(`INSERT INTO email_outreach.contacts (lead_id, email, source, verification_status, verification_details, verified_at)
          VALUES ($1, $2, 'official_business_website', 'RECEIVING', 'verified', now())`, [id, `office@${p.domain}`]);
      }
    }
    const PRESERVED_STATE = `SELECT md5(string_agg(l.id || l.status || l.source || l.approved_for_outreach || COALESCE(l.lead_score, -1)
        || COALESCE(c.email, '-') || COALESCE(c.is_primary::text, '-') || COALESCE(c.verification_status, '-'), ',' ORDER BY l.id, c.email)) AS h,
      count(DISTINCT l.id)::int AS leads, count(c.id)::int AS contacts
      FROM email_outreach.leads l LEFT JOIN email_outreach.contacts c ON c.lead_id = l.id WHERE l.source = 'official_business_website'`;
    const preservedBefore = (await asPostgres(PRESERVED_STATE))[0];

    const w01 = deployed('01');
    const w02 = deployed('02');
    const w03 = deployed('03');
    const extra01 = existing01();
    const sim01 = { ...w01, nodes: [...w01.nodes, ...extra01.nodes] };

    const run01 = async (hour) => {
      const before = apiCalls.length;
      const result = await runWorkflow(sim01, { start: 'Every Hour', startItems: [{ json: { timestamp: at(hour, 5) } }], router, staticData,
        standIns: { ...outscraperStandIns(providerLog), [EXISTING_01.manual]: async (items) => items }, extraConnections: [...WORKFLOWS['01'].attach, ...extra01.connections] });
      const target = result.last('Pick Search Target')[0];
      const stored = apiCalls.slice(before).filter((c) => c.route === '/leads').map((c) => c.body);
      const entry = { workflow: '01', hour, slot: `${target.source} · ${target.industry} · ${target.city}, ${target.state_code}`,
        found: result.last('Normalize Businesses').length, new: result.last('Keep New Businesses').length,
        stored: stored.filter((s) => s.status === 'success').length, qualified: stored.filter((s) => s.auto_qualified).length,
        refused: stored.filter((s) => s.status !== 'success').map((s) => `${s.status}${s.duplicate_of ? `:${s.duplicate_of}` : ''}`) };
      report.push(entry);
      return { result, entry };
    };
    const claude = claudeStandIn(providerLog, { unreadableOnce: new Set(['Cedar Plumber Tampa']) });
    const run02 = async (hour) => {
      const before = apiCalls.length;
      const result = await runWorkflow(w02, { start: 'Every 2 Hours', startItems: [{ json: { timestamp: at(hour, 25) } }], router, staticData: {},
        standIns: { [EXISTING_02.manual]: async (items) => items, [EXISTING_02.claude]: claude, [EXISTING_02.notify]: async (items) => { notifications.push(...items.map((i) => i.json)); return items; } },
        extraConnections: [...WORKFLOWS['02'].attach, ['Has Opening?', EXISTING_02.notify, 1]] });
      const stored = apiCalls.slice(before).filter((c) => c.route === '/content/reviews').map((c) => c.body);
      const entry = { workflow: '02', hour, leads: result.last('Split Approved Leads').length,
        stored: stored.length, approved: stored.filter((s) => s.review_status === 'approved').length,
        forPerson: stored.filter((s) => s.review_status === 'pending_review').length,
        notStored: (result.runs.get('Has Opening?')?.at(-1)?.[1] ?? []).length };
      report.push(entry);
      return { result, entry };
    };
    const run03 = async (hour, label) => {
      const before = instantlyCalls.length;
      const result = await runWorkflow(w03, { start: 'Every 2 Hours', startItems: [{ json: { timestamp: at(hour, 45) } }], router });
      const outcomes = result.last('Build Import Result').map((o) => o.result.outcome);
      const entry = { workflow: '03', hour, label, authorized: result.last('Authorize Batch Import').length,
        sentToInstantly: instantlyCalls.length - before, imported: outcomes.filter((o) => o === 'imported').length,
        failed: outcomes.filter((o) => o === 'import_failed').length + result.last('Record Blocked Result').length };
      report.push(entry);
      return { result, entry };
    };

    // Hour 0: Instantly · Tampa plumbers. Hour 1: Outscraper · Houston HVAC. Hour 2: Instantly · Phoenix electricians.
    // Hour 341: Outscraper · Tampa plumbers again (the same slot from the other source).
    await run01(H0);
    await run02(H0);
    await run03(H0, 'no batch');
    await run01(H0 + 1);
    await run02(H0 + 1);
    await run01(H0 + 2);
    await run02(H0 + 2);
    await run01(H0 + 341);
    for (let k = 0; k < 3; k++) await run02(H0 + 341 + k);

    const approved = (await asPostgres(`SELECT r.id, r.email FROM email_outreach.content_reviews r WHERE r.email LIKE '%.synthetic.test'
      AND r.review_status = 'approved' AND r.import_status = 'not_imported' ORDER BY r.email`));
    if (approved.length < 2) {
      throw new Error(`Synthetic run stopped: ${approved.length} approved openings before the batch.\n${JSON.stringify(report, null, 1)}\n`
        + `API errors: ${JSON.stringify(apiCalls.filter((c) => c.status !== 200).slice(0, 5))}`);
    }
    // Emergency stop first: a batch revoked before the run imports nothing.
    const [{ r: stopped }] = await admin('SELECT public.plw_outreach_admin_create_import_batch($1, 4, $2) AS r', [approved.map((a) => a.id), 'Synthetic: revoked at once.']);
    await admin('SELECT public.plw_outreach_admin_revoke_import_batch($1, $2)', [stopped.batch_id, 'Synthetic emergency stop.']);
    await run03(H0 + 346, 'batch revoked');
    // The real batch; one Instantly answer fails (rate limit) and waits for reconciliation.
    failCreateFor.add(approved[1].email);
    const [{ r: batch }] = await admin('SELECT public.plw_outreach_admin_create_import_batch($1, 4, $2) AS r', [approved.map((a) => a.id), 'Synthetic batch.']);
    await run03(H0 + 347, 'batch, run 1');
    await run03(H0 + 348, 'batch, run 2');
    await run03(H0 + 349, 'batch, run 3');

    const leads = await asPostgres(`SELECT l.google_place_id, l.business_name, l.business_category, lower(l.domain) AS domain, l.source,
      l.status, l.approved_for_outreach, l.ai_analysis->'discovery' AS discovery FROM email_outreach.leads l
      WHERE l.domain LIKE '%.synthetic.test' OR l.google_place_id LIKE 'synthetic-place-%' ORDER BY l.google_place_id NULLS FIRST`);
    const reviews = await asPostgres(`SELECT r.email, r.review_status, r.import_status, r.instantly_lead_id, r.import_error
      FROM email_outreach.content_reviews r WHERE r.email LIKE '%.synthetic.test' ORDER BY r.email`);
    const preservedAfter = (await asPostgres(PRESERVED_STATE))[0];
    return { report, apiCalls, instantlyCalls, providerLog, notifications, credentialProblems, leads, reviews, batch, stopped,
      preservedBefore, preservedAfter, staticData, campaign: CAMPAIGN_ID };
  });
}
