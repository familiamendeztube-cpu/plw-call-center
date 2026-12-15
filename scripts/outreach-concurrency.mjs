#!/usr/bin/env node
// Real concurrency test for the Outreach Manager database rules (npm run test:concurrency).
//
// PGlite has one connection, so outreachAdminDb.test.mjs can only repeat requests one after
// another. This script starts a throwaway official postgres:17-alpine container (512 MB, no
// published port), loads the same Supabase stub, every migration and the fictional fixtures, and
// fires several sessions at once: each is its own psql backend, released together by an advisory
// lock barrier so the calls genuinely overlap. The container is removed at the end. Nothing here
// touches the live project, Instantly or email.
//
// If Docker is not running the script says so and exits 1: concurrency is then NOT tested.
import { spawn, spawnSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { readdirSync, readFileSync } from 'node:fs';
import { SUPABASE_PLATFORM, UNAVAILABLE_EXTENSIONS } from './lib/testDatabase.mjs';
import { ADMIN, F, GATEWAY_KEY, outreachFixtureSql } from './lib/outreachFixtures.mjs';

const IMAGE = 'postgres:17-alpine';
const NAME = `plw-outreach-concurrency-${randomBytes(4).toString('hex')}`;
const MIGRATIONS = new URL('../supabase/migrations/', import.meta.url);
const BARRIER = 4242;
const PARALLEL = 6;

const docker = (args, input) => spawnSync('docker', args, { input, encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 });
const PSQL = ['exec', '-i', NAME, 'psql', '-h', '127.0.0.1', '-U', 'postgres', '-At', '-q', '-v', 'ON_ERROR_STOP=1'];

/** One psql backend kept open; send() runs SQL and returns its output lines. */
class Session {
  constructor() {
    this.out = '';
    this.err = '';
    this.proc = spawn('docker', PSQL, { stdio: ['pipe', 'pipe', 'pipe'] });
    this.proc.stdout.on('data', (chunk) => {
      this.out += chunk;
      this.check?.();
    });
    this.proc.stderr.on('data', (chunk) => {
      this.err += chunk;
    });
    this.closed = new Promise((resolve) => this.proc.on('close', resolve));
  }

  send(sql) {
    const marker = `__done_${randomBytes(4).toString('hex')}__`;
    return new Promise((resolve, reject) => {
      this.check = () => {
        const at = this.out.indexOf(marker);
        if (at === -1) return;
        const lines = this.out.slice(0, at).split(/\r?\n/).filter(Boolean);
        this.out = this.out.slice(at + marker.length);
        this.check = null;
        resolve(lines);
      };
      this.closed.then(() => reject(new Error(`psql ended: ${this.err.trim().slice(0, 500)}`)));
      this.proc.stdin.write(`${sql}\n\\echo ${marker}\n`);
    });
  }

  end() {
    this.proc.stdin.end();
    return this.closed;
  }
}

const quote = (value) => `'${String(value).replace(/'/g, "''")}'`;

/** The statement as the signed-in administrator, through PostgREST's settings, with the gateway key. */
function asAdmin(call) {
  const claims = JSON.stringify({ sub: ADMIN.userId, session_id: ADMIN.sessionId, role: 'authenticated' });
  const headers = JSON.stringify({ 'x-plw-outreach-gateway': GATEWAY_KEY });
  return `BEGIN;
    SELECT FROM set_config('request.jwt.claims', ${quote(claims)}, true) claims, set_config('request.headers', ${quote(headers)}, true) headers;
    SET LOCAL ROLE authenticated;
    SELECT 'RESULT:' || (${call})::text;
    COMMIT;`;
}

const resultOf = (lines) => {
  const line = lines.find((l) => l.startsWith('RESULT:'));
  if (!line) throw new Error(`no result in: ${lines.join(' | ')}`);
  return JSON.parse(line.slice('RESULT:'.length));
};

/** The statement as the n8n API runs it (plw-outreach-api uses the server key: service_role). */
function asService(call) {
  return `BEGIN;
    SET LOCAL ROLE service_role;
    SELECT 'RESULT:' || (${call})::text;
    COMMIT;`;
}

/** Runs every call in its own session, all released at the same moment. */
async function simultaneously(calls, control, as = asAdmin) {
  await control.send(`SELECT pg_advisory_lock(${BARRIER});`);
  const sessions = calls.map(() => new Session());
  const pending = sessions.map((session, i) =>
    session.send(`SELECT FROM pg_advisory_lock_shared(${BARRIER}); SELECT FROM pg_advisory_unlock_shared(${BARRIER});\n${as(calls[i])}`)
  );
  const deadline = Date.now() + 30_000;
  for (;;) {
    const [waiting] = await control.send(
      `SELECT count(*) FROM pg_locks WHERE locktype = 'advisory' AND objid = ${BARRIER} AND NOT granted;`
    );
    if (Number(waiting) === calls.length) break;
    if (Date.now() > deadline) throw new Error(`only ${waiting} of ${calls.length} sessions reached the barrier`);
    await new Promise((r) => setTimeout(r, 100));
  }
  await control.send(`SELECT FROM pg_advisory_unlock(${BARRIER});`);
  const results = (await Promise.all(pending)).map(resultOf);
  await Promise.all(sessions.map((s) => s.end()));
  return results;
}

let failures = 0;
function check(name, condition, detail) {
  console.log(`${condition ? '✔' : '✖'} ${name}\n    ${detail}`);
  if (!condition) failures += 1;
}
const tally = (results) =>
  results.reduce((acc, r) => {
    const key = r.status === 'success' ? 'success' : r.code;
    acc[key] = (acc[key] ?? 0) + 1;
    return acc;
  }, {});

async function scenarios(control) {
  const one = async (sql) => (await control.send(sql))[0];
  // The B2B rules (20261216120000) fail closed: verify the requirements and sources, as an administrator would.
  await control.send(`INSERT INTO email_outreach.policy_checks (key, label, status, evidence_reference, notes, decided_by, decided_at)
    SELECT k, k, 'verified', 'Fixture policy review', 'Fixture', 'admin-1', now()
    FROM unnest(${quote(`{${[...F.REQUIREMENTS, ...F.SOURCES].join(',')}}`)}::text[]) k
    ON CONFLICT (key) DO UPDATE SET status = 'verified', evidence_reference = 'Fixture policy review', decided_by = 'admin-1', decided_at = now();`);

  // 1. The same consent recorded six times at once: one evidence row.
  const consent = await simultaneously(
    Array.from({ length: PARALLEL }, (_, i) =>
      `public.plw_outreach_admin_record_consent('${F.contactReady}', 'website_form', 'Ticked the marketing email box on the quote form.', 'Form submission CC-${i}', now() - interval '1 day')`
    ),
    control
  );
  const evidenceRows = await one(`SELECT count(*) FROM email_outreach.consent_evidence WHERE contact_id = '${F.contactReady}' AND revoked_at IS NULL;`);
  check(
    `${PARALLEL} simultaneous consent recordings → 1 success, 1 active evidence row`,
    tally(consent).success === 1 && evidenceRows === '1',
    `outcomes ${JSON.stringify(tally(consent))}, evidence rows ${evidenceRows}`
  );

  // 2. The same lead approved six times at once: one approval.
  const approvals = await simultaneously(
    Array.from({ length: PARALLEL }, (_, i) =>
      `public.plw_outreach_admin_approve_lead('${F.leadReady}', '${F.contactReady}', 'Concurrent approval ${i}: consent form on file.')`
    ),
    control
  );
  const approvalRows = await one(`SELECT count(*) FROM email_outreach.lead_approvals WHERE lead_id = '${F.leadReady}';`);
  const approvalEvents = await one(
    `SELECT string_agg(outcome || '=' || n, ',' ORDER BY outcome) FROM (SELECT outcome, count(*) n FROM email_outreach.admin_events WHERE action = 'lead.approve' GROUP BY outcome) x;`
  );
  check(
    `${PARALLEL} simultaneous approvals of one lead → 1 success, 1 lead_approvals row, every attempt audited`,
    tally(approvals).success === 1 && approvalRows === '1' && approvalEvents === `rejected=${PARALLEL - 1},success=1`,
    `outcomes ${JSON.stringify(tally(approvals))}, approval rows ${approvalRows}, audit ${approvalEvents}`
  );

  // 3. Approve and reject of the same opening at once: exactly one decision.
  const reviewId = await one(`INSERT INTO email_outreach.content_reviews
      (contact_id, campaign_id, business_name, email, domain, personalized_opening, evidence_used, validation_warnings, word_count)
    SELECT c.id, '${F.CAMPAIGN}'::uuid, l.business_name, c.email, lower(l.domain), ${quote(F.READY_OPENING)},
           '["Website lists 24/7 emergency roof repair"]'::jsonb, '[]'::jsonb, 18
    FROM email_outreach.contacts c JOIN email_outreach.leads l ON l.id = c.lead_id WHERE c.id = '${F.contactReady}'
    RETURNING id;`);
  const decisions = await simultaneously(
    Array.from({ length: PARALLEL }, (_, i) => {
      const decision = i % 2 ? 'rejected' : 'approved';
      return `public.plw_outreach_admin_review_content('${reviewId}', '${decision}', 'Concurrent ${decision} ${i}.', ${quote(F.READY_OPENING)}, true, true, true)`;
    }),
    control
  );
  const finalStatus = await one(`SELECT review_status || '|' || review_notes FROM email_outreach.content_reviews WHERE id = '${reviewId}';`);
  const winner = decisions.find((d) => d.status === 'success');
  check(
    `${PARALLEL} simultaneous approve/reject of one opening → exactly 1 decision, the stored one`,
    tally(decisions).success === 1 && finalStatus.startsWith(`${winner?.review_status}|`),
    `outcomes ${JSON.stringify(tally(decisions))}, stored ${finalStatus}`
  );

  // 4. One failed import reconciled six times at once: one correction.
  const failed = await addFailedImport(control, 1);
  const verified = (r, leadId = F.INSTANTLY_LEAD) =>
    `public.plw_outreach_admin_reconcile_import('${r.id}', '${leadId}', '${leadId}', '${F.CAMPAIGN}', '${r.email}', '${r.id}', ${quote(r.opening)})`;
  const reconciles = await simultaneously(Array.from({ length: PARALLEL }, () => verified(failed)), control);
  const stored = await one(`SELECT import_status || '|' || instantly_lead_id || '|' || (import_error IS NULL) FROM email_outreach.content_reviews WHERE id = '${failed.id}';`);
  const reconcileSuccesses = await one(`SELECT count(*) FROM email_outreach.admin_events WHERE action = 'import.reconcile' AND outcome = 'success' AND target_id = '${failed.id}';`);
  check(
    `${PARALLEL} simultaneous reconciliations → 1 success, 1 audit success, error cleared`,
    tally(reconciles).success === 1 && stored === `imported|${F.INSTANTLY_LEAD}|true` && reconcileSuccesses === '1',
    `outcomes ${JSON.stringify(tally(reconciles))}, stored ${stored}, audit successes ${reconcileSuccesses}`
  );

  // 5. A held row lock: session B waits for A, then sees A's result instead of overwriting it.
  const held = await addFailedImport(control, 2);
  const a = new Session();
  const b = new Session();
  const aSql = asAdmin(verified(held, F.OTHER_INSTANTLY_LEAD)).replace(/COMMIT;\s*$/, '');
  const aResult = resultOf(await a.send(aSql));
  const bPending = b.send(asAdmin(verified(held, F.OTHER_INSTANTLY_LEAD)));
  let waiting = '0';
  for (let i = 0; i < 100 && waiting !== '1'; i += 1) {
    waiting = await one(`SELECT count(*) FROM pg_stat_activity WHERE wait_event_type = 'Lock' AND query LIKE '%plw_outreach_admin_reconcile_import%';`);
    if (waiting !== '1') await new Promise((r) => setTimeout(r, 100));
  }
  await a.send('COMMIT;');
  const bResult = resultOf(await bPending);
  await Promise.all([a.end(), b.end()]);
  check(
    'a second reconciliation waits on the row lock, then is refused once the first commits',
    aResult.status === 'success' && waiting === '1' && bResult.code === 'not_reconcilable',
    `A ${JSON.stringify(aResult)}, B waited ${waiting}, B ${JSON.stringify(bResult)}`
  );

  // 6. Concurrent recovery can record exactly one unresolved transition.
  const stale = await addFailedImport(control, 3, 'importing');
  const markStale = (r) => {
    return `public.plw_outreach_admin_mark_for_reconciliation('${r.id}', '${r.reservationId}', '203', 'Stopped after reservation.', true)`;
  };
  const recoveries = await simultaneously(Array.from({ length: PARALLEL }, () => markStale(stale)), control);
  const recoveryEvents = await one(
    `SELECT string_agg(outcome || '=' || n, ',' ORDER BY outcome) FROM (SELECT outcome, count(*) n FROM email_outreach.admin_events WHERE action = 'import.mark_for_reconciliation' AND target_id = '${stale.id}' GROUP BY outcome) x;`
  );
  check(`${PARALLEL} simultaneous recoveries of one stale reservation → 1 success, every attempt audited`,
    tally(recoveries).success === 1 && tally(recoveries).reservation_not_recoverable === PARALLEL - 1
      && recoveryEvents === `rejected=${PARALLEL - 1},success=1`,
    `outcomes ${JSON.stringify(tally(recoveries))}, audit ${recoveryEvents}`);

  // 7. Keep the recovery row locked while the result writer and verified reconciliation start.
  const racing = await addFailedImport(control, 4, 'importing');
  const recovery = new Session();
  const recovered = resultOf(await recovery.send(asAdmin(markStale(racing)).replace(/COMMIT;\s*$/, '')));
  const resultWriter = new Session();
  const reconciliation = new Session();
  const thirdLeadId = 'b0000000-0000-4000-8000-000000000003';
  const resultPending = resultWriter.send(`BEGIN;
    SET LOCAL ROLE service_role;
    SELECT 'RESULT:' || public.plw_outreach_record_import_result(
      '${racing.id}', '${racing.reservationId}', 'import_failed', NULL, 'Late transport error'
    )::text;
    COMMIT;`);
  const reconciliationPending = reconciliation.send(asAdmin(verified(racing, thirdLeadId)));
  let raceWaiters = '0';
  for (let i = 0; i < 100 && raceWaiters !== '2'; i += 1) {
    raceWaiters = await one(`SELECT count(*) FROM pg_stat_activity
      WHERE pid <> pg_backend_pid() AND wait_event_type='Lock'
        AND (query LIKE '%plw_outreach_record_import_result%' OR query LIKE '%plw_outreach_admin_reconcile_import%');`);
    if (raceWaiters !== '2') await new Promise((r) => setTimeout(r, 50));
  }
  await recovery.send('COMMIT;');
  const lateResult = resultOf(await resultPending);
  const correction = resultOf(await reconciliationPending);
  await Promise.all([recovery.end(), resultWriter.end(), reconciliation.end()]);
  const final = await one(`SELECT import_status || '|' || instantly_lead_id FROM email_outreach.content_reviews WHERE id='${racing.id}';`);
  check('recovery and reconciliation racing a late import result preserve the verified outcome',
    recovered.status === 'success' && raceWaiters === '2' && lateResult.status === 'blocked'
      && correction.status === 'success' && final === `imported|${thirdLeadId}`,
    `waiters ${raceWaiters}, result ${lateResult.status}, reconciliation ${correction.status}, stored ${final}`);

  // 8. Six administrators create a batch at once: exactly one active batch.
  const batchable = [];
  for (let v = 10; v < 10 + PARALLEL; v += 1) batchable.push(await addApprovedReview(control, v));
  const creates = await simultaneously(
    batchable.map((r, i) => `public.plw_outreach_admin_create_import_batch(ARRAY['${r}']::uuid[], 4, 'Concurrent batch ${i}.')`),
    control
  );
  const activeBatches = await one(`SELECT count(*) FROM email_outreach.import_batches WHERE revoked_at IS NULL AND expires_at > now();`);
  check(`${PARALLEL} simultaneous batch creations → 1 success, 1 active batch, the rest refused`,
    tally(creates).success === 1 && tally(creates).active_batch_exists === PARALLEL - 1 && activeBatches === '1',
    `outcomes ${JSON.stringify(tally(creates))}, active batches ${activeBatches}`);

  // 9. The batched opening reserved six times at once by the n8n API: one reservation.
  const winnerBatch = creates.find((c) => c.status === 'success');
  const batched = await one(`SELECT review_id FROM email_outreach.import_batch_items WHERE batch_id = '${winnerBatch.batch_id}';`);
  const reservations = await simultaneously(
    Array.from({ length: PARALLEL }, () => `public.plw_outreach_reserve_import('${batched}')`), control, asService);
  const reservedTally = reservations.reduce((acc, r) => ({ ...acc, [r.status]: (acc[r.status] ?? 0) + 1 }), {});
  check(`${PARALLEL} simultaneous reservations of one batched opening → exactly 1 reserved`,
    reservedTally.reserved === 1 && reservedTally.not_reserved === PARALLEL - 1,
    `outcomes ${JSON.stringify(reservedTally)}`);

  // 10. A revocation waits for a reservation in flight; once it commits, nothing more is reserved.
  await control.send(`UPDATE email_outreach.import_batches SET revoked_at = now(), revoked_by = 'admin-1', revoke_reason = 'Make room for scenario 10' WHERE id = '${winnerBatch.batch_id}';`);
  const pair = [await addApprovedReview(control, 20), await addApprovedReview(control, 21)];
  const second = resultOf(await control.send(asAdmin(`public.plw_outreach_admin_create_import_batch(ARRAY['${pair[0]}', '${pair[1]}']::uuid[], 4, 'Revocation race batch.')`)));
  const reserver = new Session();
  const revoker = new Session();
  const inFlight = resultOf(await reserver.send(asService(`public.plw_outreach_reserve_import('${pair[0]}')`).replace(/COMMIT;\s*$/, '')));
  const revokePending = revoker.send(asAdmin(`public.plw_outreach_admin_revoke_import_batch('${second.batch_id}', 'Reply asked us to stop.')`));
  let revokeWaited = '0';
  for (let i = 0; i < 100 && revokeWaited !== '1'; i += 1) {
    revokeWaited = await one(`SELECT count(*) FROM pg_stat_activity WHERE wait_event_type = 'Lock' AND query LIKE '%plw_outreach_admin_revoke_import_batch%';`);
    if (revokeWaited !== '1') await new Promise((r) => setTimeout(r, 50));
  }
  await reserver.send('COMMIT;');
  const revoked = resultOf(await revokePending);
  await Promise.all([reserver.end(), revoker.end()]);
  const after = resultOf(await control.send(asService(`public.plw_outreach_reserve_import('${pair[1]}')`)));
  const validatedAfter = resultOf(await control.send(asService(
    `public.plw_outreach_validate_import('${pair[0]}', '${inFlight.reservation_id}')`)));
  check('a revocation waits for an in-flight reservation, then blocks every new reservation and the final check',
    inFlight.status === 'reserved' && revokeWaited === '1' && revoked.status === 'success' && revoked.in_flight === 1
      && after.status === 'not_reserved' && after.batch_authorized === false && validatedAfter.status === 'blocked',
    `reserved ${inFlight.status}, revoke waited ${revokeWaited}, revoke ${revoked.status} (in flight ${revoked.in_flight}), next reserve ${after.status}/${after.batch_authorized}, final check ${validatedAfter.status}`);

}

/** An approved opening for a new, B2B-eligible US business (no consent on file); returns the review id. */
async function addApprovedReview(control, variant) {
  const domain = `fixture-batch-${variant}.test`;
  const [id] = await control.send(`WITH l AS (
      INSERT INTO email_outreach.leads (business_name, domain, lead_score, status, approved_for_outreach, google_place_id, country, source)
      VALUES ('Fixture Batch ${variant}', '${domain}', 82, 'approved', true, 'fixture-place-batch-${variant}', 'US', 'outscraper') RETURNING id
    ), c AS (
      INSERT INTO email_outreach.contacts (lead_id, email, verification_status, verification_details, consent_status, is_primary, source)
      SELECT id, 'owner@${domain}', 'RECEIVING', 'Verified', 'unknown', true, 'https://${domain}/contact' FROM l RETURNING id
    )
    INSERT INTO email_outreach.content_reviews
      (contact_id, campaign_id, business_name, email, domain, personalized_opening, evidence_used, word_count, review_status, reviewed_by, reviewed_at)
    SELECT c.id, '${F.CAMPAIGN}'::uuid, 'Fixture Batch ${variant}', 'owner@${domain}', '${domain}',
           'Saw your crew offers same-day estimates online.', '["Same-day estimates online"]'::jsonb, 7, 'approved', 'admin-1', now()
    FROM c RETURNING id;`);
  return id;
}

async function addFailedImport(control, variant, status = 'import_failed') {
  const domain = `fixture-concurrency-${variant}.test`;
  const email = `owner@${domain}`;
  const opening = `Noticed ${domain} books same-day estimates online, which most crews in town do not offer.`;
  const [identifiers] = await control.send(`WITH l AS (
      INSERT INTO email_outreach.leads (business_name, domain, lead_score, status, approved_for_outreach, google_place_id)
      VALUES ('Fixture Concurrency ${variant}', '${domain}', 82, 'approved', true, 'fixture-place-concurrency-${variant}') RETURNING id
    ), c AS (
      INSERT INTO email_outreach.contacts (lead_id, email, verification_status, verification_details, consent_status, is_primary)
      SELECT id, '${email}', 'RECEIVING', 'Verified', 'opted_in', true FROM l RETURNING id
    )
    INSERT INTO email_outreach.content_reviews
      (contact_id, campaign_id, business_name, email, domain, personalized_opening, evidence_used, word_count,
       review_status, reviewed_by, reviewed_at, import_status, import_reservation_id, import_reserved_at, import_error)
    SELECT c.id, '${F.CAMPAIGN}'::uuid, 'Fixture Concurrency ${variant}', '${email}', '${domain}', ${quote(opening)},
           '["Online booking widget on the website"]'::jsonb, 14, 'approved', 'admin-1', now() - interval '1 hour',
           ${quote(status)}, gen_random_uuid(), now() - interval '20 minutes',
           ${status === 'import_failed' ? quote('Instantly timeout after lead create') : 'NULL'}
    FROM c RETURNING id || '|' || import_reservation_id;`);
  const [id, reservationId] = identifiers.split('|');
  return { id, reservationId, email, opening };
}

function main() {
  if (docker(['info', '--format', '{{.ServerVersion}}']).status !== 0) {
    console.error('Docker is not running: concurrency was NOT tested. Start Docker Desktop and run again.');
    process.exit(1);
  }
  if (docker(['image', 'inspect', IMAGE]).status !== 0) {
    console.error(`The official ${IMAGE} image is not available locally: concurrency was NOT tested.`);
    process.exit(1);
  }
  const started = docker(['run', '-d', '--rm', '--name', NAME, '--memory=512m', '-e', 'POSTGRES_HOST_AUTH_METHOD=trust', IMAGE]);
  if (started.status !== 0) {
    console.error(`Could not start ${IMAGE}: ${started.stderr.trim()}`);
    process.exit(1);
  }
  return run().finally(() => docker(['rm', '-f', NAME]));
}

async function run() {
  // The image's init server listens on the socket only; TCP answers once the real server is up.
  for (let i = 0; ; i += 1) {
    if (docker(['exec', NAME, 'psql', '-h', '127.0.0.1', '-U', 'postgres', '-c', 'SELECT 1']).status === 0) break;
    if (i > 120) throw new Error('PostgreSQL did not start');
    await new Promise((r) => setTimeout(r, 500));
  }
  const migrations = readdirSync(MIGRATIONS).sort().map((file) => readFileSync(new URL(file, MIGRATIONS), 'utf8').replace(UNAVAILABLE_EXTENSIONS, ''));
  const loaded = docker(PSQL, [SUPABASE_PLATFORM, ...migrations, outreachFixtureSql()].join('\n;\n'));
  if (loaded.status !== 0) throw new Error(`loading migrations failed: ${loaded.stderr.trim().slice(0, 2000)}`);
  const version = docker(['exec', NAME, 'psql', '-h', '127.0.0.1', '-U', 'postgres', '-At', '-c', 'SHOW server_version']).stdout.trim();
  console.log(`PostgreSQL ${version} in ${NAME} (512 MB, no published port); ${migrations.length} migrations + fixtures loaded.\n`);

  const control = new Session();
  try {
    await scenarios(control);
  } finally {
    await control.end();
  }
  console.log(failures ? `\n${failures} concurrency check(s) failed.` : '\nAll concurrency checks passed.');
  process.exitCode = failures ? 1 : 0;
}

main().catch((error) => {
  console.error(`Concurrency test error: ${error.message}`);
  process.exitCode = 1;
});
