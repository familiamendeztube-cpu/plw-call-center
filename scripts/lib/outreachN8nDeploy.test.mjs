// The n8n deployment package (n8n/deploy/*.json): it is exactly what the n8n/ Code nodes produce, it is well-formed
// n8n workflow JSON, and executed as n8n would execute it (scripts/lib/n8nSimulator.mjs) over simulated hours with
// synthetic Instantly, Outscraper and Claude answers, against the real plw-outreach-api v19 handlers and database
// functions, it does what docs/OUTREACH-AUTOMATION.md says, and nothing it must not.
import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { createTestDatabase } from './testDatabase.mjs';
import { seedOutreachFixtures } from './outreachFixtures.mjs';
import { CREDENTIALS, WORKFLOWS, WORKFLOW_01, render } from '../n8n-deploy.mjs';
import { deployed, runScenario, PRESERVED } from './outreachN8nScenario.mjs';

let db;
let s; // the scenario's results
before(async () => {
  db = await createTestDatabase();
  await seedOutreachFixtures(db);
  s = await runScenario(db);
});
after(async () => {
  await db?.close();
});

test('n8n/deploy/*.json are up to date with the n8n/ Code nodes, and well-formed', () => {
  const check = spawnSync(process.execPath, [fileURLToPath(new URL('../n8n-deploy.mjs', import.meta.url)), '--check'], { encoding: 'utf8' });
  assert.equal(check.status, 0, check.stdout + check.stderr);
  for (const [key, w] of Object.entries(WORKFLOWS)) {
    const json = deployed(key);
    assert.equal(`${JSON.stringify(json, null, 2)}\n`, render(w));
    const names = json.nodes.map((n) => n.name);
    assert.equal(new Set(names).size, names.length, `${key}: unique node names`);
    assert.equal(new Set(json.nodes.map((n) => n.id)).size, names.length, `${key}: unique node IDs`);
    for (const [from, { main }] of Object.entries(json.connections)) {
      assert.ok(names.includes(from), `${key}: connection from unknown ${from}`);
      for (const link of main.flat()) assert.ok(names.includes(link.node), `${key}: connection to unknown ${link.node}`);
    }
    for (const n of json.nodes) {
      assert.ok(['n8n-nodes-base.code', 'n8n-nodes-base.httpRequest', 'n8n-nodes-base.if', 'n8n-nodes-base.scheduleTrigger',
        'n8n-nodes-base.manualTrigger', 'n8n-nodes-base.stickyNote', 'n8n-nodes-base.executeWorkflowTrigger',
        'n8n-nodes-base.executeWorkflow'].includes(n.type), `${key}: ${n.name} ${n.type}`);
      if (n.type === 'n8n-nodes-base.executeWorkflow') {
        // The lead loop calls Workflow 01 only, waits for it, and goes on after an empty answer or a failure.
        assert.deepEqual([key, n.name, n.parameters.workflowId.value, n.parameters.options.waitForSubWorkflow, n.alwaysOutputData, n.onError],
          ['01loop', 'Search One Slot', WORKFLOW_01.id, true, true, 'continueRegularOutput'], `${key}: ${n.name}`);
      }
      if (n.type === 'n8n-nodes-base.executeWorkflowTrigger') {
        assert.deepEqual([key, n.name, n.parameters.inputSource], ['01', 'Called by Loop', 'passthrough'], `${key}: ${n.name}`);
      }
      if (n.type === 'n8n-nodes-base.code') {
        const file = readFileSync(new URL(`../../n8n/${codeFileOf(n.name)}`, import.meta.url), 'utf8').replace(/\r\n/g, '\n');
        assert.equal(n.parameters.jsCode, file, `${key}: ${n.name} is the repo file`);
      }
      if (n.type === 'n8n-nodes-base.httpRequest') {
        assert.equal(n.retryOnFail, false, `${n.name}: no automatic retry`);
        const url = n.parameters.url;
        assert.match(url, /^https:\/\/(meagbbmittuhdgwnhvxa\.supabase\.co\/functions\/v1\/plw-outreach-api\/|api\.instantly\.ai\/api\/v2\/(local-business-search\/(places|search)|leads)$)/,
          `${n.name}: only the outreach API, Instantly search and Instantly create lead`);
        assert.deepEqual(n.credentials, url.endsWith('/api/v2/leads') ? CREDENTIALS.instantlyCreate
          : url.includes('instantly.ai') ? CREDENTIALS.instantlyRead : CREDENTIALS.outreach, `${n.name}: credential`);
        assert.equal(n.onError === 'continueRegularOutput', n.name === 'Create Instantly Lead', `${n.name}: only the Instantly create continues on error`);
      }
    }
    // Code without its comments (which name what the nodes never call) and every other node's parameters, notes aside.
    const text = json.nodes.filter((n) => n.type !== 'n8n-nodes-base.stickyNote').map((n) => (n.type === 'n8n-nodes-base.code'
      ? n.parameters.jsCode.replace(/\/\*[\s\S]*?\*\//g, '').replace(/(^|[^:\\])\/\/.*$/gm, '$1') : JSON.stringify(n.parameters))).join('\n');
    assert.doesNotMatch(text,/sending_enabled["']?\s*:\s*true|\/campaigns|\/activate|\/resume|\/launch|local-business-search\/convert/i, `${key}: no campaign control`);
  }
  const triggers = Object.fromEntries(Object.entries(WORKFLOWS).map(([k]) => [k,
    deployed(k).nodes.find((n) => n.type === 'n8n-nodes-base.scheduleTrigger').parameters.rule.interval[0]]));
  assert.deepEqual(triggers, { '01': { field: 'hours', hoursInterval: 1, triggerAtMinute: 5 },
    '01loop': { field: 'hours', hoursInterval: 1, triggerAtMinute: 5 },
    '02': { field: 'hours', hoursInterval: 2, triggerAtMinute: 25 }, '03': { field: 'hours', hoursInterval: 2, triggerAtMinute: 45 } },
    'Workflows 02 and 03 every 2 hours (owner chose n8n Cloud Starter, 2026-12-24)');
  assert.ok(Object.values(WORKFLOWS).every((w) => w.json.active === false), 'imported inactive');
});

const CODE_FILES = {
  'Pick Search Target': '01-pick-search-target.js', 'Build Instantly Search': '01-build-instantly-search.js',
  'Normalize Businesses': '01-normalize-businesses.js', 'Build Duplicate Check': '01-build-duplicate-check.js',
  'Keep New Businesses': '01-keep-new-businesses.js', 'Merge Lead Data': '01-merge-lead-data.js',
  'Count Approved': '01-count-approved.js', 'Start Loop': '01-loop-start.js', 'Decide': '01-loop-decide.js',
  'Split Approved Leads': '02-split-approved-leads.js', 'Validate Opening': '02-validate-opening.js',
  'Build Review Payload': '02-build-review-payload.js', 'Route Review Answer': '02-route-review-answer.js',
  'Authorize Batch Import': '03-authorize-batch-import.js', 'Check Reservation': '03-check-reservation.js',
  'Confirm Final Check': '03-confirm-final-check.js', 'Build Instantly Lead': '03-build-instantly-lead.js',
  'Build Import Result': '03-build-import-result.js',
};
const codeFileOf = (name) => CODE_FILES[name] ?? assert.fail(`no repo file for Code node ${name}`);

test('synthetic run, Workflow 01: both sources, rotation, real sources stored, no duplicates, no barbershops or spas', () => {
  const runs = s.report.filter((r) => r.workflow === '01');
  assert.deepEqual(runs.map((r) => r.slot), [
    'instantly_local_search · plumbers · Tampa, FL',
    'outscraper · hvac · Houston, TX',
    'instantly_local_search · electricians · Phoenix, AZ',
    'outscraper · plumbers · Tampa, FL',
  ]);
  assert.deepEqual(runs.map((r) => [r.new, r.stored, r.qualified]), [[4, 4, 3], [4, 4, 3], [4, 4, 3], [1, 1, 1]],
    'the second Tampa plumbers run (other source) stores only the business the first did not list');
  assert.ok(runs.every((r) => r.refused.length === 0), 'known businesses are dropped before storage, not refused by it');

  const synthetic = s.leads.filter((l) => l.google_place_id);
  assert.equal(synthetic.length, 13);
  assert.equal(new Set(synthetic.map((l) => l.domain)).size, 13, 'one lead per website');
  assert.equal(new Set(synthetic.map((l) => l.google_place_id)).size, 13, 'one lead per place');
  assert.ok(synthetic.every((l) => !/barber|spa/i.test(`${l.business_name} ${l.business_category}`)), 'no barbershop or spa stored');
  assert.ok(synthetic.every((l) => !l.domain.startsWith('hazel-') && l.domain !== 'facebook.com'), 'no business without its own website');
  const bySource = (src) => synthetic.filter((l) => l.source === src).length;
  assert.deepEqual([bySource('instantly_local_search'), bySource('outscraper')], [8, 5]);
  for (const l of synthetic) {
    assert.equal(l.discovery.source, l.source, `${l.business_name}: discovery records the source`);
    assert.ok(l.discovery.search?.city && l.discovery.search?.industry, `${l.business_name}: discovery records the slot`);
  }
  const juniper = synthetic.filter((l) => l.domain.startsWith('juniper-'));
  assert.deepEqual(juniper.map((l) => [l.status, l.approved_for_outreach]), Array(3).fill(['no_eligible_contact', false]),
    'an address found on Facebook is never the emailed contact');
  // Outscraper's contact lookup ran only for new businesses (13), never for a known or excluded one.
  const lookups = s.providerLog.filter((p) => p.node === 'Fetch Business Contacts').map((p) => p.domain);
  assert.equal(lookups.length, 13);
  assert.equal(new Set(lookups).size, 13);
  assert.equal(s.staticData.lookups, 13, 'the day budget counted every lookup');
});

test('synthetic run: the five hand-stored leads are untouched and never stored twice', () => {
  assert.deepEqual(s.preservedAfter, s.preservedBefore);
  assert.deepEqual([s.preservedBefore.leads, s.preservedBefore.contacts], [5, 4]);
  const replicas = s.leads.filter((l) => l.source === 'official_business_website');
  assert.deepEqual(replicas.map((l) => [l.status, l.approved_for_outreach, l.google_place_id]), Array(5).fill(['discovered', false, null]));
  for (const p of PRESERVED) {
    assert.equal(s.leads.filter((l) => l.domain === p.domain).length, 1, `${p.domain}: one lead, the hand-stored one`);
    assert.ok(!s.providerLog.some((x) => x.domain === p.domain), `${p.domain}: never looked up again`);
  }
});

test('synthetic run, Workflow 02: at most five a run, grounded openings approved, the rest to a person, content only', () => {
  const runs = s.report.filter((r) => r.workflow === '02');
  assert.ok(runs.every((r) => r.leads <= 5));
  assert.deepEqual(runs.map((r) => [r.leads, r.stored, r.approved, r.forPerson, r.notStored]), [
    [3, 2, 1, 1, 1], // Tampa: Alder approved, Birch cites a rating not in its facts, Cedar's answer unreadable (retried)
    [4, 4, 3, 1, 0], // Cedar again, plus Houston
    [3, 3, 2, 1, 0], // Phoenix
    [1, 1, 1, 0, 0], // Dogwood Tampa (from the Outscraper run)
    [0, 0, 0, 0, 0],
    [0, 0, 0, 0, 0],
  ]);
  const toPerson = s.notifications.filter((n) => n.needs_person);
  assert.equal(toPerson.length, 3, 'each flagged opening reaches the notification');
  assert.equal(s.notifications.filter((n) => n.store === false).length, 1, 'the unreadable answer is reported');
  assert.ok(s.reviews.filter((r) => /^owner@birch-/.test(r.email)).every((r) => r.review_status === 'pending_review'));
  assert.ok(!s.instantlyCalls.some((c) => c.node && /Opening|Approved|Review/.test(c.node)), 'Workflow 02 never calls Instantly');
});

test('synthetic run, Workflow 03: nothing without a batch or after revocation; the batch in one run; every answer recorded', () => {
  const runs = s.report.filter((r) => r.workflow === '03');
  assert.deepEqual(runs.map((r) => [r.label, r.authorized, r.sentToInstantly]), [
    ['no batch', 0, 0], ['batch revoked', 0, 0], ['batch, run 1', 7, 7], ['batch, run 2', 0, 0], ['batch, run 3', 0, 0]]);
  assert.deepEqual([runs[2].imported + runs[3].imported, runs[2].failed + runs[3].failed], [6, 1]);
  const creates = s.instantlyCalls.filter((c) => c.path === '/api/v2/leads');
  assert.equal(creates.length, 7);
  assert.ok(creates.every((c) => c.node === 'Create Instantly Lead' && c.credential === CREDENTIALS.instantlyCreate.httpHeaderAuth.name));
  const imported = s.reviews.filter((r) => r.import_status === 'imported');
  const failed = s.reviews.filter((r) => r.import_status === 'import_failed');
  assert.equal(imported.length, 6);
  assert.ok(imported.every((r) => /^5e000000-/.test(r.instantly_lead_id)));
  assert.deepEqual(failed.map((r) => r.import_error.match(/HTTP 429/) !== null), [true], 'the rate-limited one waits for reconciliation');
});

test('synthetic run: only allowed calls, right credentials, sending never enabled', () => {
  assert.deepEqual(s.credentialProblems, []);
  const paths = new Set(s.instantlyCalls.map((c) => `${c.method} ${c.path}`));
  assert.deepEqual([...paths].sort(), ['GET /api/v2/local-business-search/places', 'POST /api/v2/leads',
    'POST /api/v2/local-business-search/search']);
  assert.equal(s.instantlyCalls.filter((c) => c.path.endsWith('/search')).length, 2, 'one free search per Instantly hour');
  assert.ok(s.apiCalls.every((c) => c.status === 200), `every API call succeeded: ${JSON.stringify(s.apiCalls.find((c) => c.status !== 200))}`);
  assert.ok(s.apiCalls.every((c) => c.body.sending_enabled !== true));
  assert.ok(s.apiCalls.filter((c) => /^\/(leads\/approved|content|import)/.test(c.route)).every((c) => c.body.sending_enabled === false));
});
