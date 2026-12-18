#!/usr/bin/env node
// Prints the synthetic run of the n8n deployment package (n8n/deploy/*.json) hour by hour: the same run that
// scripts/lib/outreachN8nDeploy.test.mjs asserts. Local only: a throwaway database with every migration (PGlite),
// synthetic Instantly, Outscraper and Claude answers, fictional *.synthetic.test businesses. Nothing is sent anywhere.
//   node scripts/outreach-n8n-simulate.mjs
import { createTestDatabase } from './lib/testDatabase.mjs';
import { seedOutreachFixtures } from './lib/outreachFixtures.mjs';
import { runScenario, H0 } from './lib/outreachN8nScenario.mjs';

const db = await createTestDatabase();
try {
  await seedOutreachFixtures(db);
  const s = await runScenario(db);
  const hour = (h) => `hour ${String(h - H0).padStart(3)}`;
  for (const r of s.report) {
    if (r.workflow === '01') {
      console.log(`${hour(r.hour)}  01 ${r.slot.padEnd(52)} found ${r.found}, new ${r.new}, stored ${r.stored}, qualified ${r.qualified}`
        + (r.refused.length ? `, refused ${r.refused.join(' ')}` : ''));
    } else if (r.workflow === '02') {
      console.log(`${hour(r.hour)}  02 ${''.padEnd(52)} leads ${r.leads}, approved ${r.approved}, to a person ${r.forPerson}, not stored ${r.notStored}`);
    } else {
      console.log(`${hour(r.hour)}  03 ${r.label.padEnd(52)} authorized ${r.authorized}, sent to Instantly ${r.sentToInstantly}, imported ${r.imported}, failed ${r.failed}`);
    }
  }
  const count = (rows, f) => rows.reduce((m, r) => ({ ...m, [f(r)]: (m[f(r)] ?? 0) + 1 }), {});
  console.log('\nLeads by source:', count(s.leads, (l) => l.source));
  console.log('Openings:', count(s.reviews, (r) => `${r.review_status}/${r.import_status}`));
  console.log('Instantly calls:', count(s.instantlyCalls, (c) => `${c.method} ${c.path}`));
  console.log('Hand-stored leads unchanged:', s.preservedAfter.h === s.preservedBefore.h,
    `(${s.preservedAfter.leads} leads, ${s.preservedAfter.contacts} contacts)`);
  console.log('Credential mismatches:', s.credentialProblems.length, '· sending_enabled true anywhere:',
    s.apiCalls.some((c) => c.body?.sending_enabled === true));
} finally {
  await db.close();
}
