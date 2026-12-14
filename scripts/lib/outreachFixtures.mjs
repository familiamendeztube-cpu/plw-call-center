// Fictional outreach fixtures shared by the PGlite tests (outreachAdminDb.test.mjs) and the real
// PostgreSQL concurrency run (scripts/outreach-concurrency.mjs). No real business or address.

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
  PRODUCTION_LEADS: 5,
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
export function outreachFixtureSql() {
  const lead = (id, name, domain, score, status, source = 'outscraper') =>
    `('${id}', 'fixture-place-${id.slice(-2)}', '${name}', 'Roofing contractor', 'https://${domain}', '${domain}', 'Tampa', 'FL', ${score}, '${status}', '${source}', '{"qualification":{"summary":"Fictional fixture"}}')`;
  const contact = (id, leadId, email, primary, details = 'Verified', consent = 'unknown') =>
    `('${id}', '${leadId}', '${email}', 'Fixture Owner', 'Owner', 'RECEIVING', '${details}', '${consent}', ${primary})`;
  return `
    INSERT INTO auth.users (id) VALUES ('${ADMIN.userId}'), ('${AGENT.userId}');
    INSERT INTO auth.sessions (id, user_id) VALUES ('${ADMIN.sessionId}', '${ADMIN.userId}'), ('${AGENT.sessionId}', '${AGENT.userId}');
    UPDATE public.staff_profiles SET auth_user_id = '${ADMIN.userId}', is_enabled = true WHERE id = 'admin-1';
    UPDATE public.staff_profiles SET auth_user_id = '${AGENT.userId}', is_enabled = true WHERE id = 'agent-1';
    SELECT vault.create_secret(encode(extensions.digest('${GATEWAY_KEY}', 'sha256'), 'hex'), 'outreach_admin_gateway_sha256', '');

    INSERT INTO email_outreach.leads
      (id, google_place_id, business_name, business_category, website, domain, city, state, lead_score, status, source, ai_analysis)
    VALUES
      ${lead(F.leadReady, 'Fixture Roofing LLC', 'fixture-roofing.test', 80, 'pending_review')},
      ${lead(F.leadNoConsent, 'Fixture Plumbing', 'fixture-plumbing.test', 75, 'pending_review')},
      ${lead(F.leadSuppressed, 'Fixture Painting', 'fixture-painting.test', 70, 'pending_review')},
      ${lead(F.leadNotPrimary, 'Fixture HVAC', 'fixture-hvac.test', 85, 'pending_review')},
      ${lead(F.leadLowScore, 'Fixture Cleaning', 'fixture-cleaning.test', 40, 'pending_review')},
      ${lead(F.leadTest, 'PLW Internal Test', 'plw-internal-test.test', 90, 'pending_review', 'manual_e2e_test')};

    INSERT INTO email_outreach.contacts
      (id, lead_id, email, full_name, job_title, verification_status, verification_details, consent_status, is_primary)
    VALUES
      ${contact(F.contactReady, F.leadReady, 'owner@fixture-roofing.test', true)},
      ${contact(F.contactNoConsent, F.leadNoConsent, 'owner@fixture-plumbing.test', true, 'SMTP validated')},
      ${contact(F.contactSuppressed, F.leadSuppressed, 'owner@fixture-painting.test', true, 'Verified', 'opted_in')},
      ${contact(F.contactNotPrimary, F.leadNotPrimary, 'office@fixture-hvac.test', false)},
      ${contact(F.contactLowScore, F.leadLowScore, 'owner@fixture-cleaning.test', true)},
      ${contact(F.contactTest, F.leadTest, 'recipient@plw-internal-test.test', true)};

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
