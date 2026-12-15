// Fictional outreach fixtures shared by the PGlite tests (outreachAdminDb.test.mjs,
// outreachEligibilityDb.test.mjs, outreachApiIntegration.test.mjs) and the real PostgreSQL concurrency
// run (scripts/outreach-concurrency.mjs). No real business, address or phone number.

export const GATEWAY_KEY = `fixture-gateway-key-${'f'.repeat(44)}`;

const uuid = (prefix, n) => `${prefix}-0000-4000-8000-${String(n).padStart(12, '0')}`;

export const ADMIN = { staffId: 'admin-1', userId: uuid('90000000', 1), sessionId: uuid('91000000', 1) };
export const AGENT = { staffId: 'agent-1', userId: uuid('90000000', 2), sessionId: uuid('91000000', 2) };

const L = (n) => uuid('a0000000', n);
const C = (n) => uuid('c0000000', n);

export const F = {
  CAMPAIGN: '3ca4788a-d636-477d-af93-c67ae4425700',
  INSTANTLY_LEAD: uuid('b0000000', 1),
  OTHER_INSTANTLY_LEAD: uuid('b0000000', 2),
  OTHER_UUID: uuid('e0000000', 9),
  READY_OPENING: 'Saw your crew handles 24/7 emergency roof repairs across Tampa, which is rare for a team your size.',
  PRODUCTION_LEADS: 7,
  // Every global requirement of the B2B eligibility rules (20261216120000), plus the two sources most
  // fixture contacts use; F.verifyPolicies marks them verified.
  REQUIREMENTS: ['requirement:instantly_policy', 'requirement:mailbox_policy', 'requirement:anthropic_policy',
    'requirement:can_spam_template', 'requirement:unsubscribe_tested', 'requirement:reply_optout_tested'],
  SOURCES: ['lead_source:outscraper', 'contact_source:business_website'],
  leadReady: L(1),
  contactReady: C(1),
  leadNoConsent: L(2),
  contactNoConsent: C(2),
  leadSuppressed: L(3),
  contactSuppressed: C(3),
  leadNotPrimary: L(4),
  contactNotPrimary: C(4),
  leadLowScore: L(5),
  contactLowScore: C(5),
  leadTest: L(6),
  contactTest: C(6),
  leadFacebook: L(7),
  contactFacebook: C(7),
  leadForeign: L(8),
  contactForeign: C(8),
  READY_PHONE: '8135550100',

  /** Marks policy keys verified, as an administrator would (default: every requirement and both sources). */
  async verifyPolicies(run, keys = [...F.REQUIREMENTS, ...F.SOURCES]) {
    await run(
      `INSERT INTO email_outreach.policy_checks (key, label, status, evidence_reference, notes, decided_by, decided_at)
       SELECT k, email_outreach.policy_default_label(k), 'verified', 'Fixture policy review', 'Fixture', 'admin-1', now()
       FROM unnest($1::text[]) k
       ON CONFLICT (key) DO UPDATE SET status = 'verified', evidence_reference = 'Fixture policy review',
         decided_by = 'admin-1', decided_at = now()`,
      [keys]
    );
  },

  /** A pending AI opening for one fixture contact; returns its id. */
  async addReview(run, contactId, opening) {
    const rows = await run(
      `INSERT INTO email_outreach.content_reviews
         (contact_id, campaign_id, business_name, email, domain, personalized_opening, evidence_used,
          validation_warnings, word_count)
       SELECT c.id, $2, l.business_name, c.email, lower(l.domain), $3,
              '["Website lists 24/7 emergency roof repair"]'::jsonb, '[]'::jsonb,
              least(40, cardinality(regexp_split_to_array(btrim($3), '\\s+')))
       FROM email_outreach.contacts c JOIN email_outreach.leads l ON l.id = c.lead_id WHERE c.id = $1
       RETURNING id`,
      [contactId, F.CAMPAIGN, opening]
    );
    return rows[0].id;
  },

  /** An approved opening in a given import state, on its own lead and contact. */
  async addImportedState(run, status, { variant = 1, reservedMinutesAgo = 20, instantlyLeadId = null } = {}) {
    const domain = `fixture-import-${variant}.test`;
    const email = `owner@${domain}`;
    const opening = `Noticed ${domain} books same-day estimates online, which most crews in town do not offer.`;
    const [lead] = await run(
      `INSERT INTO email_outreach.leads (business_name, domain, lead_score, status, approved_for_outreach, google_place_id)
       VALUES ($1, $2, 82, 'approved', true, $3) RETURNING id`,
      [`Fixture Import ${variant}`, domain, `fixture-place-import-${variant}`]
    );
    const [contact] = await run(
      `INSERT INTO email_outreach.contacts (lead_id, email, verification_status, verification_details, consent_status, is_primary)
       VALUES ($1, $2, 'RECEIVING', 'Verified', 'opted_in', true) RETURNING id`,
      [lead.id, email]
    );
    const [review] = await run(
      `INSERT INTO email_outreach.content_reviews
         (contact_id, campaign_id, business_name, email, domain, personalized_opening, evidence_used, word_count,
          review_status, reviewed_by, reviewed_at, import_status, import_reservation_id, import_reserved_at,
          import_error, instantly_lead_id, imported_at)
       VALUES ($1, $2, $3, $4, $5, $6, '["Online booking widget on the website"]', 14,
               'approved', 'admin-1', now() - interval '1 hour', $7, gen_random_uuid(),
               now() - make_interval(mins => $8), $9, $10, $11)
       RETURNING id`,
      [
        contact.id,
        F.CAMPAIGN,
        `Fixture Import ${variant}`,
        email,
        domain,
        opening,
        status,
        reservedMinutesAgo,
        status === 'import_failed' ? 'Instantly timeout after lead create' : null,
        status === 'imported' ? instantlyLeadId : null,
        status === 'imported' ? new Date().toISOString() : null,
      ]
    );
    return { id: review.id, email, opening };
  },
};

/** Staff logins, the gateway hash and the outreach fixtures, as one SQL script (PGlite or psql). */
// Runs `work` in a transaction that is always rolled back. `call(person, sql, params, opts)` runs one
// statement as that person (a PostgREST-style verified JWT), with or without the gateway header.
export async function inTransaction(db, work) {
  let result;
  await db.transaction(async (tx) => {
    // A savepoint per statement, so an expected error does not abort the rest of the test.
    const guarded = async (work) => {
      await tx.exec('RESET ROLE; SAVEPOINT step');
      try {
        const rows = await work();
        await tx.exec('RESET ROLE; RELEASE SAVEPOINT step');
        return rows;
      } catch (error) {
        await tx.exec('ROLLBACK TO SAVEPOINT step');
        throw error;
      }
    };
    // `headers` (optional) is the raw request.headers text, to test malformed or missing values.
    const call = (person, sql, params = [], { gateway = GATEWAY_KEY, role, headers } = {}) =>
      guarded(async () => {
        const claims = person ? { sub: person.userId, session_id: person.sessionId, role: 'authenticated' } : {};
        await tx.query(`SELECT set_config('request.jwt.claims', $1, true)`, [JSON.stringify(claims)]);
        const raw = headers ?? JSON.stringify(gateway ? { 'x-plw-outreach-gateway': gateway } : {});
        await tx.query(`SELECT set_config('request.headers', $1, true)`, [raw]);
        await tx.exec(`SET LOCAL ROLE ${role ?? (person ? 'authenticated' : 'anon')}`);
        return (await tx.query(sql, params)).rows;
      });
    const asPostgres = (sql, params = []) => guarded(async () => (await tx.query(sql, params)).rows);
    // `service` runs as the n8n API does (service_role, no user).
    const service = (sql, params = []) => call(null, sql, params, { gateway: null, role: 'service_role' });
    result = await work({ call, asPostgres, service, admin: (sql, params, opts) => call(ADMIN, sql, params, opts) });
    await tx.rollback();
  });
  return result;
}

export function outreachFixtureSql() {
  // 555-01xx numbers are reserved for fiction.
  const lead = (id, name, domain, score, status, source = 'outscraper', country = 'US', phone = null) =>
    `('${id}', 'fixture-place-${id.slice(-2)}', '${name}', 'Roofing contractor', 'https://${domain}', '${domain}', 'Tampa', 'FL', ${score}, '${status}', '${source}', '{"qualification":{"summary":"Fictional fixture"}}', '${country}', ${phone ? `'${phone}'` : 'NULL'})`;
  // Source: the page where the address was found (Outscraper), here the business's own contact page.
  const contact = (id, leadId, email, primary, details = 'Verified', consent = 'unknown', source = null) =>
    `('${id}', '${leadId}', '${email}', 'Fixture Owner', 'Owner', 'RECEIVING', '${details}', '${consent}', ${primary}, '${source ?? `https://${email.split('@')[1]}/contact`}')`;
  return `
    INSERT INTO auth.users (id) VALUES ('${ADMIN.userId}'), ('${AGENT.userId}');
    INSERT INTO auth.sessions (id, user_id) VALUES ('${ADMIN.sessionId}', '${ADMIN.userId}'), ('${AGENT.sessionId}', '${AGENT.userId}');
    UPDATE public.staff_profiles SET auth_user_id = '${ADMIN.userId}', is_enabled = true WHERE id = 'admin-1';
    UPDATE public.staff_profiles SET auth_user_id = '${AGENT.userId}', is_enabled = true WHERE id = 'agent-1';
    SELECT vault.create_secret(encode(extensions.digest('${GATEWAY_KEY}', 'sha256'), 'hex'), 'outreach_admin_gateway_sha256', '');

    INSERT INTO email_outreach.leads
      (id, google_place_id, business_name, business_category, website, domain, city, state, lead_score, status, source, ai_analysis, country, phone)
    VALUES
      ${lead(F.leadReady, 'Fixture Roofing LLC', 'fixture-roofing.test', 80, 'pending_review', 'outscraper', 'US', '+1 (813) 555-0100')},
      ${lead(F.leadNoConsent, 'Fixture Plumbing', 'fixture-plumbing.test', 75, 'pending_review')},
      ${lead(F.leadSuppressed, 'Fixture Painting', 'fixture-painting.test', 70, 'pending_review')},
      ${lead(F.leadNotPrimary, 'Fixture HVAC', 'fixture-hvac.test', 85, 'pending_review')},
      ${lead(F.leadLowScore, 'Fixture Cleaning', 'fixture-cleaning.test', 40, 'pending_review')},
      ${lead(F.leadTest, 'PLW Internal Test', 'plw-internal-test.test', 90, 'pending_review', 'manual_e2e_test', 'US', '813-555-0199')},
      ${lead(F.leadFacebook, 'Fixture Electric', 'fixture-electric.test', 78, 'pending_review', 'outscraper', 'US', '813-555-0102')},
      ${lead(F.leadForeign, 'Fixture Tours CR', 'fixture-tours.test', 77, 'pending_review', 'outscraper', 'CR', '+506 2222 0000')};

    INSERT INTO email_outreach.contacts
      (id, lead_id, email, full_name, job_title, verification_status, verification_details, consent_status, is_primary, source)
    VALUES
      ${contact(F.contactReady, F.leadReady, 'owner@fixture-roofing.test', true)},
      ${contact(F.contactNoConsent, F.leadNoConsent, 'owner@fixture-plumbing.test', true, 'SMTP validated')},
      ${contact(F.contactSuppressed, F.leadSuppressed, 'owner@fixture-painting.test', true, 'Verified', 'opted_in')},
      ${contact(F.contactNotPrimary, F.leadNotPrimary, 'office@fixture-hvac.test', false)},
      ${contact(F.contactLowScore, F.leadLowScore, 'owner@fixture-cleaning.test', true)},
      ${contact(F.contactTest, F.leadTest, 'recipient@plw-internal-test.test', true)},
      ${contact(F.contactFacebook, F.leadFacebook, 'owner@fixture-electric.test', true, 'Verified', 'unknown', 'fb')},
      ${contact(F.contactForeign, F.leadForeign, 'owner@fixture-tours.test', true)};

    INSERT INTO email_outreach.consent_evidence
      (contact_id, email, consent_channel, consent_statement, evidence_reference, consent_given_at, recorded_by)
    VALUES ('${F.contactSuppressed}', 'owner@fixture-painting.test', 'website_form',
            'Ticked the marketing email box on the quote form.', 'Form submission FX-1', now() - interval '3 days', 'fixture');

    INSERT INTO email_outreach.suppressions (email, reason, source) VALUES
      ('owner@fixture-painting.test', 'unsubscribe', 'instantly_webhook'),
      ('recipient@plw-internal-test.test', 'unsubscribe', 'instantly_webhook'),
      ('sync@plw-fixture.invalid', 'test_suppression', 'manual_sync_test'),
      ('webhook@plw-fixture.invalid', 'unsubscribe', 'instantly_webhook');
  `;
}

export async function seedOutreachFixtures(db) {
  await db.exec(outreachFixtureSql());
}
