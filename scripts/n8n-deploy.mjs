#!/usr/bin/env node
// The n8n deployment package for the hourly outreach automation (docs/OUTREACH-AUTOMATION.md), built from the Code
// node files in n8n/, so what is pasted into n8n is exactly what the tests run.
//
//   node scripts/n8n-deploy.mjs --write   regenerate n8n/deploy/*.json
//   node scripts/n8n-deploy.mjs --check   exit 1 if n8n/deploy/*.json is not what the n8n/ files produce
//
// 01 and 02 are node sets to paste into the existing workflows (they keep the Outscraper, Claude and notification
// nodes that already work, which this repo does not define). 03 is a complete workflow: every node in it is defined
// here. Credentials are referenced by name only; select yours in each HTTP Request node after pasting.
import { createHash } from 'node:crypto';
import { readFileSync, writeFileSync, mkdirSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

const ROOT = new URL('../', import.meta.url);
const code = (file) => readFileSync(new URL(`n8n/${file}`, ROOT), 'utf8').replace(/\r\n/g, '\n');
export const API = 'https://meagbbmittuhdgwnhvxa.supabase.co/functions/v1/plw-outreach-api';
export const CREDENTIALS = {
  outreach: { httpHeaderAuth: { id: '', name: 'PLW Outreach API token' } },
  instantlyRead: { httpHeaderAuth: { id: '', name: 'Instantly API (supersearch_enrichments:read)' } },
  instantlyCreate: { httpHeaderAuth: { id: '', name: 'Instantly API (leads:create)' } },
};

const uuid = (seed) => {
  const h = createHash('sha256').update(seed).digest('hex');
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-4${h.slice(13, 16)}-8${h.slice(17, 20)}-${h.slice(20, 32)}`;
};

// --- Node builders (n8n 1.x node JSON) ---------------------------------------------------------------------------
// hours: how many hours between runs. 2026-12-24 (owner chose n8n Cloud Starter, 2,500 runs a month): Workflows 02 and
// 03 run every 2 hours; at 25 leads a run each still handles 300 a day. The import batch is created every hour (pg_cron
// at :35, valid 50 minutes), so Workflow 03 finds a fresh batch whichever hour it runs.
const schedule = (name, minute, position, hours = 1) => ({
  parameters: { rule: { interval: [{ field: 'hours', hoursInterval: hours, triggerAtMinute: minute }] } },
  name, type: 'n8n-nodes-base.scheduleTrigger', typeVersion: 1.2, position,
});
const manual = (name, position) => ({ parameters: {}, name, type: 'n8n-nodes-base.manualTrigger', typeVersion: 1, position });
const codeNode = (name, file, position) => ({
  parameters: { jsCode: code(file) }, name, type: 'n8n-nodes-base.code', typeVersion: 2, position,
});
const http = (name, { method = 'GET', url, credential, body, query, timeout = 30000, continueOnError = false }, position) => ({
  parameters: {
    method,
    url,
    authentication: 'genericCredentialType',
    genericAuthType: 'httpHeaderAuth',
    ...(query ? { sendQuery: true, queryParameters: { parameters: Object.entries(query).map(([n, value]) => ({ name: n, value })) } } : {}),
    ...(body ? { sendBody: true, specifyBody: 'json', jsonBody: body } : {}),
    options: { timeout },
  },
  credentials: CREDENTIALS[credential],
  name, type: 'n8n-nodes-base.httpRequest', typeVersion: 4.2, position,
  retryOnFail: false,
  ...(continueOnError ? { onError: 'continueRegularOutput' } : {}),
});
const iff = (name, left, test, position) => ({
  parameters: {
    conditions: {
      options: { caseSensitive: true, leftValue: '', typeValidation: 'strict' },
      conditions: [test === true
        ? { id: uuid(`${name}:cond`), leftValue: left, rightValue: '', operator: { type: 'boolean', operation: 'true', singleValue: true } }
        : { id: uuid(`${name}:cond`), leftValue: left, rightValue: test, operator: { type: 'string', operation: 'equals' } }],
      combinator: 'and',
    },
    options: {},
  },
  name, type: 'n8n-nodes-base.if', typeVersion: 2, position,
});
// Workflow 01 is also a sub-workflow of the lead loop (2026-12-18): it accepts the loop's item as it is.
const subTrigger = (name, position) => ({
  parameters: { inputSource: 'passthrough' }, name, type: 'n8n-nodes-base.executeWorkflowTrigger', typeVersion: 1.1, position,
});
// Calls another workflow of this n8n instance and waits for it; an empty answer still goes on (Always Output Data) and a
// failure comes back as an item with `error` (On Error: continue).
const callWorkflow = (name, workflowId, workflowName, position) => ({
  parameters: {
    workflowId: { __rl: true, value: workflowId, mode: 'list', cachedResultName: workflowName },
    workflowInputs: { mappingMode: 'defineBelow', value: {}, matchingColumns: [], schema: [], attemptToConvertTypes: false,
      convertFieldsToString: true },
    mode: 'once',
    options: { waitForSubWorkflow: true },
  },
  name, type: 'n8n-nodes-base.executeWorkflow', typeVersion: 1.2, position,
  alwaysOutputData: true,
  onError: 'continueRegularOutput',
});
const note = (name, content, position, [width, height]) => ({
  parameters: { content, width, height }, name, type: 'n8n-nodes-base.stickyNote', typeVersion: 1, position,
});

/** connections: [from, to] or [from, to, output] (IF: 0 true, 1 false). */
function workflow(key, name, nodes, links, { attach = [], remove = [], complete = false } = {}) {
  const connections = {};
  for (const [from, to, output = 0] of links) {
    const main = (connections[from] ??= { main: [] }).main;
    while (main.length <= output) main.push([]);
    main[output].push({ node: to, type: 'main', index: 0 });
  }
  return {
    file: `${key}.json`,
    attach,
    remove,
    complete,
    json: {
      name,
      nodes: nodes.map((n) => ({ id: uuid(`${key}:${n.name}`), ...n })),
      connections,
      active: false,
      settings: { executionOrder: 'v1', saveDataErrorExecution: 'all', saveManualExecutions: true, timezone: 'America/New_York' },
      pinData: {},
    },
  };
}

const steps = (lines) => lines.map((l) => `- ${l}`).join('\n');
// Existing live nodes that no code reads by name: the notes describe them, since yours may be named differently.
// (Fetch Business Contacts and AI Lead Qualification are exact: Merge Lead Data reads the first by name.)
const DESCRIBED = {
  'Outscraper Maps Search': 'your Outscraper Google Maps search node',
  'Verify Emails': 'your email verification node (the one after Fetch Business Contacts)',
  'Write Opening (Claude)': 'your Claude step that writes the opening',
  'Notify Owner': 'your notification node',
};
const linkText = ([from, to, output], ifOutputs = true) => {
  const branch = ifOutputs && from.endsWith('?') ? (output === 1 ? ' (false)' : ' (true)') : '';
  return `${DESCRIBED[from] ?? from}${branch} → ${DESCRIBED[to] ?? to}`;
};

// --- Workflow 01: Lead Generation (paste into the existing workflow) -----------------------------------------------
// Existing nodes the pasted ones connect to, by role. `name` is the n8n node name the tests stand in for.
export const WORKFLOW_01 = { id: 'c0sieqIJoDMtf4Yp', name: 'PLW - 01 - Lead Generation (hourly, staged - provider pending)' };
export const EXISTING_01 = {
  manual: 'Manual Trigger',
  mapsSearch: 'Outscraper Maps Search',
  contacts: 'Fetch Business Contacts',
  verification: 'Verify Emails',
  qualification: 'AI Lead Qualification',
  store: 'Store in Supabase',
};
const W01_REMOVE = ['Search Configuration', 'Normalize Businesses', 'Merge Lead Data'];
const W01_ATTACH = [
  [EXISTING_01.manual, 'Pick Search Target'],
  ['Use Instantly?', EXISTING_01.mapsSearch, 1],
  [EXISTING_01.mapsSearch, 'Normalize Businesses'],
  ['Keep New Businesses', EXISTING_01.contacts],
  [EXISTING_01.verification, 'Merge Lead Data'],
  ['Merge Lead Data', EXISTING_01.qualification],
  [EXISTING_01.store, 'Count Approved'],
];
const w01 = workflow('01-lead-generation', 'PLW - 01 - Lead Generation: hourly nodes (paste)', [
  note('How to paste (Workflow 01)', [
    '## Workflow 01: hourly, two sources',
    'Before pasting, delete these nodes (the same names come in here; n8n would rename a pasted duplicate):',
    steps(W01_REMOVE),
    'After pasting, connect:',
    steps(W01_ATTACH.map((l) => linkText(l))),
    'Then select the credentials in the three HTTP Request nodes. The two Instantly nodes need a key with',
    'supersearch_enrichments:read (or all:read). Outscraper, verification, AI Lead Qualification,',
    'Validate AI Qualification and POST /leads stay as they are (paste the new prompt from',
    'n8n/01-qualification-prompt.md into AI Lead Qualification).',
    'Lead loop (2026-12-18): PLW - 01 - Lead Generation Loop (n8n/deploy/01-lead-loop.json) calls this workflow every',
    'hour through Called by Loop; deactivate Every Hour here so it does not also run on its own.',
  ].join('\n'), [-40, -560], [760, 460]),
  schedule('Every Hour', 5, [0, 0]),
  subTrigger('Called by Loop', [0, 160]),
  codeNode('Pick Search Target', '01-pick-search-target.js', [220, 0]),
  iff('Use Instantly?', '={{ $json.source }}', 'instantly_local_search', [440, 0]),
  http('Instantly City Lookup', { url: 'https://api.instantly.ai/api/v2/local-business-search/places', credential: 'instantlyRead',
    query: { q: '={{ $json.city }}, {{ $json.state_code }}' } }, [660, -160]),
  codeNode('Build Instantly Search', '01-build-instantly-search.js', [880, -160]),
  http('Instantly Local Search', { method: 'POST', url: 'https://api.instantly.ai/api/v2/local-business-search/search',
    credential: 'instantlyRead', body: '={{ JSON.stringify($json.request) }}' }, [1100, -160]),
  codeNode('Normalize Businesses', '01-normalize-businesses.js', [1320, 0]),
  codeNode('Build Duplicate Check', '01-build-duplicate-check.js', [1540, 0]),
  http('Check Existing Leads', { method: 'POST', url: `${API}/leads/check`, credential: 'outreach', body: '={{ JSON.stringify($json) }}' }, [1760, 0]),
  codeNode('Keep New Businesses', '01-keep-new-businesses.js', [1980, 0]),
  codeNode('Merge Lead Data', '01-merge-lead-data.js', [2640, 0]),
  codeNode('Count Approved', '01-count-approved.js', [3740, 0]),
], [
  ['Every Hour', 'Pick Search Target'],
  ['Called by Loop', 'Pick Search Target'],
  ['Pick Search Target', 'Use Instantly?'],
  ['Use Instantly?', 'Instantly City Lookup', 0],
  ['Instantly City Lookup', 'Build Instantly Search'],
  ['Build Instantly Search', 'Instantly Local Search'],
  ['Instantly Local Search', 'Normalize Businesses'],
  ['Normalize Businesses', 'Build Duplicate Check'],
  ['Build Duplicate Check', 'Check Existing Leads'],
  ['Check Existing Leads', 'Keep New Businesses'],
], { attach: W01_ATTACH, remove: W01_REMOVE });

// --- Workflow 02: Content (paste into the existing workflow) --------------------------------------------------------
export const EXISTING_02 = { manual: 'Manual Trigger', claude: 'Write Opening (Claude)', notify: 'Notify Owner' };
const W02_REMOVE = ['the GET /leads/approved request', 'Build Review Payload', 'the POST /content/reviews request', 'Route Review Answer',
  'the IF on needs_person', 'any split, limit or consent_status filter'];
const W02_ATTACH = [
  [EXISTING_02.manual, 'Get Approved Leads'],
  ['Split Approved Leads', EXISTING_02.claude],
  [EXISTING_02.claude, 'Validate Opening'],
  ['Needs Person?', EXISTING_02.notify, 0],
];
const w02 = workflow('02-content', 'PLW - 02 - Content: hourly nodes (paste)', [
  note('How to paste (Workflow 02)', [
    '## Workflow 02: up to 5 openings an hour, content only',
    'Before pasting, delete (and any node named like one in this paste):',
    steps(W02_REMOVE),
    'Keep the Claude step that writes the opening (prompt: n8n/02-opening-prompt.md, On Error: Stop Workflow) and your',
    'notification node. After pasting, connect:',
    steps(W02_ATTACH.map((l) => linkText(l))),
    'Optional: Has Opening? (false) → your notification. Select the credential in the two plw-outreach-api requests.',
    'This workflow has no Instantly node and never starts Workflow 03.',
  ].join('\n'), [-40, -520], [760, 380]),
  schedule('Every 2 Hours', 25, [0, 0], 2),
  http('Get Approved Leads', { url: `${API}/leads/approved`, credential: 'outreach' }, [220, 0]),
  codeNode('Split Approved Leads', '02-split-approved-leads.js', [440, 0]),
  codeNode('Validate Opening', '02-validate-opening.js', [880, 0]),
  iff('Has Opening?', '={{ $json.store }}', true, [1100, 0]),
  codeNode('Build Review Payload', '02-build-review-payload.js', [1320, -100]),
  http('Store Opening', { method: 'POST', url: `${API}/content/reviews`, credential: 'outreach', body: '={{ JSON.stringify($json) }}' }, [1540, -100]),
  codeNode('Route Review Answer', '02-route-review-answer.js', [1760, -100]),
  iff('Needs Person?', '={{ $json.needs_person }}', true, [1980, -100]),
], [
  ['Every 2 Hours', 'Get Approved Leads'],
  ['Get Approved Leads', 'Split Approved Leads'],
  ['Validate Opening', 'Has Opening?'],
  ['Has Opening?', 'Build Review Payload', 0],
  ['Build Review Payload', 'Store Opening'],
  ['Store Opening', 'Route Review Answer'],
  ['Route Review Answer', 'Needs Person?'],
], { attach: W02_ATTACH, remove: W02_REMOVE });

// --- Workflow 03: Import (complete workflow) -----------------------------------------------------------------------
const w03 = workflow('03-import', 'PLW - 03 - Import (hourly, batch only)', [
  note('Workflow 03', [
    '## Workflow 03: imports only an administrator\'s batch, at most 5 an hour',
    'Import this workflow and deactivate the old Workflow 03 (or replace all of its nodes with these).',
    'Select the PLW Outreach API token in the five plw-outreach-api requests, and in Create Instantly Lead the',
    'Instantly credential that can create leads (leads:create). A read-only key cannot: every lead would be',
    'recorded import_failed and wait for reconciliation, so keep this workflow inactive until that credential is set.',
    'Settings → Error Workflow: 08 Outreach Alerts.',
    'Never add a node that activates, resumes or launches a campaign. The campaign stays paused.',
  ].join('\n'), [-40, -480], [760, 300]),
  manual('Manual Trigger', [0, 160]),
  schedule('Every 2 Hours', 45, [0, 0], 2),
  http('Get Batch Openings', { url: `${API}/content/approved`, credential: 'outreach' }, [220, 80]),
  codeNode('Authorize Batch Import', '03-authorize-batch-import.js', [440, 80]),
  http('Reserve Import', { method: 'POST', url: `${API}/import/reserve`, credential: 'outreach',
    body: '={{ JSON.stringify({ review_id: $json.review_id }) }}' }, [660, 80]),
  codeNode('Check Reservation', '03-check-reservation.js', [880, 80]),
  http('Final Check', { method: 'POST', url: `${API}/import/validate`, credential: 'outreach', body: '={{ JSON.stringify($json) }}' }, [1100, 80]),
  codeNode('Confirm Final Check', '03-confirm-final-check.js', [1320, 80]),
  iff('Proceed?', '={{ $json.proceed }}', true, [1540, 80]),
  codeNode('Build Instantly Lead', '03-build-instantly-lead.js', [1760, 0]),
  http('Create Instantly Lead', { method: 'POST', url: 'https://api.instantly.ai/api/v2/leads', credential: 'instantlyCreate',
    body: '={{ JSON.stringify($json.instantly_request) }}', continueOnError: true }, [1980, 0]),
  codeNode('Build Import Result', '03-build-import-result.js', [2200, 0]),
  http('Record Import Result', { method: 'POST', url: `${API}/import/result`, credential: 'outreach',
    body: '={{ JSON.stringify($json.result) }}' }, [2420, 0]),
  http('Record Blocked Result', { method: 'POST', url: `${API}/import/result`, credential: 'outreach',
    body: '={{ JSON.stringify($json.result) }}' }, [1760, 200]),
], [
  ['Manual Trigger', 'Get Batch Openings'],
  ['Every 2 Hours', 'Get Batch Openings'],
  ['Get Batch Openings', 'Authorize Batch Import'],
  ['Authorize Batch Import', 'Reserve Import'],
  ['Reserve Import', 'Check Reservation'],
  ['Check Reservation', 'Final Check'],
  ['Final Check', 'Confirm Final Check'],
  ['Confirm Final Check', 'Proceed?'],
  ['Proceed?', 'Build Instantly Lead', 0],
  ['Proceed?', 'Record Blocked Result', 1],
  ['Build Instantly Lead', 'Create Instantly Lead'],
  ['Create Instantly Lead', 'Build Import Result'],
  ['Build Import Result', 'Record Import Result'],
], { complete: true });

// --- Lead loop: 30 approved businesses an hour, enough for 100 emails a day (complete workflow, 2026-12-18) ----------
const w01loop = workflow('01-lead-loop', 'PLW - 01 - Lead Generation Loop', [
  note('Lead loop', [
    '## Lead loop: Workflow 01 again and again, until 30 approved this hour',
    'Every hour at :05 Start Loop reads the counts kept in this workflow\'s static data and calls Workflow 01 once per',
    'search. Decide stops at 30 approved this hour, 150 approved or 500 contact lookups today (US Eastern), 50 minutes',
    '(runaway guard: 100 searches), or a failed search. Targets: Start Loop. Workflow 01 keeps nothing; its own Every Hour',
    'trigger stays off.',
    'Settings → Error Workflow: 08 Outreach Alerts.',
  ].join('\n'), [-40, -320], [760, 220]),
  schedule('Every Hour', 5, [0, 0]),
  manual('Manual Trigger', [0, 160]),
  codeNode('Start Loop', '01-loop-start.js', [220, 80]),
  iff('Go?', '={{ $json.go }}', true, [440, 80]),
  callWorkflow('Search One Slot', WORKFLOW_01.id, WORKFLOW_01.name, [660, 80]),
  codeNode('Decide', '01-loop-decide.js', [880, 80]),
  iff('Again?', '={{ $json.again }}', true, [1100, 80]),
], [
  ['Every Hour', 'Start Loop'],
  ['Manual Trigger', 'Start Loop'],
  ['Start Loop', 'Go?'],
  ['Go?', 'Search One Slot', 0],
  ['Search One Slot', 'Decide'],
  ['Decide', 'Again?'],
  ['Again?', 'Search One Slot', 0],
], { complete: true });

export const WORKFLOWS = { '01': w01, '01loop': w01loop, '02': w02, '03': w03 };
const DEPLOY = new URL('n8n/deploy/', ROOT);
const render = (w) => `${JSON.stringify(w.json, null, 2)}\n`;

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  const mode = process.argv[2];
  if (mode === '--write') {
    mkdirSync(DEPLOY, { recursive: true });
    for (const w of Object.values(WORKFLOWS)) writeFileSync(new URL(w.file, DEPLOY), render(w));
    console.log(`Wrote ${Object.values(WORKFLOWS).map((w) => `n8n/deploy/${w.file}`).join(', ')}`);
  } else if (mode === '--check') {
    const stale = Object.values(WORKFLOWS).filter((w) => {
      try {
        return readFileSync(new URL(w.file, DEPLOY), 'utf8').replace(/\r\n/g, '\n') !== render(w);
      } catch {
        return true;
      }
    });
    if (stale.length) {
      console.log(`Out of date: ${stale.map((w) => w.file).join(', ')}. Run node scripts/n8n-deploy.mjs --write`);
      process.exit(1);
    }
    console.log('n8n/deploy/*.json match the n8n/ Code nodes.');
  } else {
    console.log('Usage: node scripts/n8n-deploy.mjs --write | --check');
    process.exit(2);
  }
}

export { render };
