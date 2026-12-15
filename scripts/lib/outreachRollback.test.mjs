// The Outreach Manager rollback (scripts/sql/outreach_admin_rollback*.sql) on the real migrations:
// it removes only what 20261214120100 added, keeps the data, and the optional second step returns
// the outreach schema exactly to the mirrored live baseline.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createTestDatabase } from './testDatabase.mjs';
import { seedOutreachFixtures } from './outreachFixtures.mjs';
import { diffFingerprints, fingerprintOf, localFingerprint } from '../outreach-drift-check.mjs';

const sql = (name) => readFileSync(new URL(`../sql/${name}`, import.meta.url), 'utf8');
const DATA = `SELECT (SELECT count(*) FROM email_outreach.suppressions) AS suppressions,
  (SELECT count(*) FROM email_outreach.leads) AS leads, (SELECT count(*) FROM email_outreach.contacts) AS contacts,
  (SELECT count(*) FROM email_outreach.consent_evidence) AS evidence`;

test('the rollback removes only the Outreach Manager additions and keeps every record', async () => {
  const baseline = await localFingerprint('baseline');
  const db = await createTestDatabase();
  try {
    await seedOutreachFixtures(db);
    await db.query(`INSERT INTO email_outreach.admin_events (actor_id, action, target_id, outcome, detail)
                    VALUES ('admin-1', 'lead.approve', gen_random_uuid(), 'rejected', '{"code":"consent_required"}')`);
    const before = (await db.query(DATA)).rows[0];

    await db.exec(sql('outreach_admin_rollback.sql'));
    const { rows: left } = await db.query(`SELECT proname FROM pg_proc WHERE proname LIKE 'plw\\_outreach\\_admin\\_%'`);
    assert.deepEqual(left, [], 'no admin wrapper is left');
    assert.deepEqual((await db.query(DATA)).rows[0], before, 'suppressions, leads, contacts and consent are untouched');
    assert.equal((await db.query('SELECT count(*)::int AS n FROM email_outreach.admin_events')).rows[0].n, 1, 'audit history kept');
    const kept = diffFingerprints(baseline, await fingerprintOf(db));
    assert.ok(kept.length > 0 && kept.every((line) => /admin_events/.test(line)), `only the audit table differs:\n${kept.join('\n')}`);

    await db.exec(sql('outreach_admin_rollback_drop_audit.sql'));
    assert.deepEqual(diffFingerprints(baseline, await fingerprintOf(db)), [], 'back to the live baseline exactly');
    assert.deepEqual((await db.query(DATA)).rows[0], before);
  } finally {
    await db.close();
  }
});
