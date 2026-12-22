// The wider email rule (migration 20261223120000), on the real migrations (PGlite), and the same rule in Workflow 01's
// Merge Lead Data (n8n/01-merge-lead-data.js). Fictional fixtures only; nothing reaches Instantly or sends email.
import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createTestDatabase } from './testDatabase.mjs';
import { seedOutreachFixtures, inTransaction } from './outreachFixtures.mjs';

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

// [email, verification status, verification detail, where it was found, business domain, expected route]
const CASES = [
  ['owner@acme-roof.test', 'RECEIVING', 'SMTP validated', 'https://acme-roof.test/contact', 'acme-roof.test', 'business_domain'],
  // 2026-12-22 (migration 20261226120000): a catch-all detail is refused, however it is written.
  ['info@acme-roof.test', 'RECEIVING', 'Catch All', 'duckduckgo', 'acme-roof.test', null],
  ['info@acme-roof.test', 'RECEIVING', 'catch-all', 'https://acme-roof.test/', 'acme-roof.test', null],
  ['sales@acme-roof.test', 'RECEIVING', 'Catch_All', null, 'acme-roof.test', null],
  ['office@acme-roof.test', 'RECEIVING', 'Role', null, 'acme-roof.test', 'business_domain'],
  ['owner@acme-roof.test', 'UNKNOWN', '', 'https://acme-roof.test/', 'acme-roof.test', null],
  ['owner@acme-roof.test', 'INVALID', 'Undeliverable', 'https://acme-roof.test/', 'acme-roof.test', null],
  ['acmeroof@gmail.com', 'UNKNOWN', '', 'https://www.acme-roof.test/contact-us', 'acme-roof.test', 'website_free_mail'],
  ['acmeroof@aol.com', 'RECEIVING', 'SMTP validated', 'https://acme-roof.test/', 'acme-roof.test', 'website_free_mail'],
  ['acmeroof@gmail.com', 'INVALID', 'Undeliverable', 'https://acme-roof.test/', 'acme-roof.test', null],
  ['acmeroof@gmail.com', 'RECEIVING', 'SMTP validated', 'bbb', 'acme-roof.test', null],
  ['acmeroof@outlook.com', 'UNKNOWN', '', 'fb', 'acme-roof.test', null],
  ['acmeroof@gmail.com', 'UNKNOWN', '', 'https://yelp.com/biz/acme-roof', 'acme-roof.test', null],
  ['support@webagency.test', 'RECEIVING', 'SMTP validated', 'https://acme-roof.test/', 'acme-roof.test', null],
];

test('the database rule: own domain and receiving, or a free-mail address listed on the business\'s own website', async () => {
  await inTx(async ({ asPostgres }) => {
    for (const [email, status, detail, source, domain, expected] of CASES) {
      const r = await one(asPostgres('SELECT email_outreach.contact_mail_route($1, $2, $3, $4, $5) AS r', [email, status, detail, source, domain]));
      assert.equal(r, expected, `${email} ${status} ${source}`);
    }
  });
});

test('Workflow 01 marks eligible_for_review with exactly the same rule', () => {
  const src = readFileSync(new URL('../../n8n/01-merge-lead-data.js', import.meta.url), 'utf8');
  const mailRoute = new Function(`${src.slice(src.indexOf('const FREE_MAIL'), src.indexOf('const businesses'))}; return mailRoute;`)();
  for (const [email, status, detail, source, domain, expected] of CASES) {
    assert.equal(mailRoute(email, status, detail, source, domain), expected, `${email} ${status} ${detail} ${source}`);
  }
});

const payload = (n, contact) => {
  const domain = `fixture-wide-${n}.test`;
  const c = typeof contact === 'function' ? contact(domain) : contact;
  return {
    google_place_id: `fixture-wide-place-${n}`, business_name: `Fixture Wide ${n}`, business_category: 'HVAC contractor',
    website: `https://${domain}`, domain, city: 'El Paso', state: 'TX', country: 'US', lead_score: 78, status: 'pending_review',
    selected_email: c.email, ai_analysis: { summary: 'Fictional' }, contacts: [c],
  };
};
const storeLead = (service, p) => one(service('SELECT public.plw_outreach_store_lead($1::jsonb) AS r', [JSON.stringify(p)]));

test('a role info@ or a website-listed Gmail address qualifies and is email-eligible end to end; a catch-all does not', async () => {
  await inTx(async ({ service, asPostgres }) => {
    const catchAll = await storeLead(service, payload(1, (d) => ({ email: `info@${d}`, source: 'duckduckgo',
      verification_status: 'RECEIVING', verification_details: 'Role' })));
    const refused = await storeLead(service, payload(6, (d) => ({ email: `info@${d}`, source: 'duckduckgo',
      verification_status: 'RECEIVING', verification_details: 'Catch All' })));
    assert.deepEqual([refused.status, refused.auto_qualified], ['success', false], 'a catch-all address no longer qualifies');
    const gmail = await storeLead(service, payload(2, (d) => ({ email: 'fixturewide2@gmail.com', source: `https://${d}/contact`,
      verification_status: 'UNKNOWN', verification_details: '' })));
    const facebook = await storeLead(service, payload(3, () => ({ email: 'fixturewide3@gmail.com', source: 'fb',
      verification_status: 'UNKNOWN', verification_details: '' })));
    const unverified = await storeLead(service, payload(4, (d) => ({ email: `owner@${d}`, source: `https://${d}/`,
      verification_status: 'UNKNOWN', verification_details: '' })));
    assert.deepEqual([catchAll, gmail, facebook, unverified].map((r) => [r.status, r.auto_qualified]),
      [['success', true], ['success', true], ['success', false], ['success', false]]);

    for (const r of [catchAll, gmail]) {
      const [c] = await asPostgres('SELECT id, is_primary FROM email_outreach.contacts WHERE lead_id = $1', [r.lead_id]);
      const e = await one(service('SELECT email_outreach.email_eligibility($1) AS r', [c.id]));
      assert.deepEqual([c.is_primary, e.eligible, e.basis], [true, true, 'b2b_policy']);
      assert.ok(e.checks.every((k) => k.ok || k.key === 'documented_consent'), JSON.stringify(e.checks));
    }
    const [fb] = await asPostgres('SELECT is_primary FROM email_outreach.contacts WHERE lead_id = $1', [facebook.lead_id]);
    assert.equal(fb.is_primary, false, 'an address found on Facebook never becomes the primary contact');
  });
});

test('suppression and opt-out still win over the wider rule', async () => {
  await inTx(async ({ service, asPostgres }) => {
    const r = await storeLead(service, payload(5, (d) => ({ email: 'fixturewide5@gmail.com', source: `https://${d}/contact`,
      verification_status: 'UNKNOWN', verification_details: '' })));
    const [c] = await asPostgres('SELECT id FROM email_outreach.contacts WHERE lead_id = $1', [r.lead_id]);
    await service('SELECT public.plw_outreach_record_unsubscribe($1, $2, $3, now()) AS r',
      ['fixturewide5@gmail.com', '3ca4788a-d636-477d-af93-c67ae4425700', 'lead_unsubscribed']);
    const e = await one(service('SELECT email_outreach.email_eligibility($1) AS r', [c.id]));
    assert.equal(e.eligible, false);
    assert.deepEqual(e.checks.filter((k) => !k.ok).map((k) => k.key).sort(), ['documented_consent', 'not_opted_out', 'not_suppressed']);
  });
});

test('the n8n API role may run contact_mailable and is_free_mail_domain (used by a check constraint), not the route', async () => {
  await inTx(async ({ asPostgres }) => {
    const rows = await asPostgres(`SELECT p.proname, has_function_privilege('service_role', p.oid, 'EXECUTE') AS service,
        has_function_privilege('authenticated', p.oid, 'EXECUTE') AS authenticated, has_function_privilege('anon', p.oid, 'EXECUTE') AS anon,
        pg_get_userbyid(p.proowner) AS owner
      FROM pg_proc p WHERE p.pronamespace = 'email_outreach'::regnamespace
        AND p.proname IN ('is_free_mail_domain', 'contact_mail_route', 'contact_mailable') ORDER BY 1`);
    assert.deepEqual(rows.map((r) => [r.proname, r.service, r.authenticated, r.anon, r.owner]), [
      ['contact_mail_route', false, false, false, 'postgres'],
      ['contact_mailable', true, false, false, 'postgres'],
      ['is_free_mail_domain', true, false, false, 'postgres'],
    ]);
  });
});
