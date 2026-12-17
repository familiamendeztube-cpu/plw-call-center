-- Email eligibility no longer waits on the Compliance checklist (owner decision 2026-12-17).
-- Until now no contact was eligible until an administrator marked six provider/legal requirements, the lead source
-- and the address's contact source "verified" in email_outreach.policy_checks. That checklist no longer decides
-- anything: a contact is eligible on documented consent, or as a US business (basis still named 'b2b_policy', so
-- plw-outreach-api and the n8n workflows need no change).
-- Unchanged and still required: lead qualification, internal-test exclusion, one primary contact, a RECEIVING and
-- verified address on the business's own domain, the suppression list and opt-outs. Every gate (lead and content
-- queues, content approval, batch authorization, reservation, final validation) reads this one function.
-- policy_checks and its decisions are kept as history; nothing reads them for eligibility any more.
-- Rollback: scripts/sql/outreach_no_policy_gate_rollback.sql.

BEGIN;

CREATE OR REPLACE FUNCTION email_outreach.email_eligibility(p_contact_id uuid)
RETURNS jsonb
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = ''
AS $$
  WITH x AS (
    SELECT c.id,
      COALESCE(l.approved_for_outreach AND l.status = 'approved' AND l.lead_score >= 60, false) AS lead_qualified,
      NOT (email_outreach.is_internal_test_lead(l.source, l.business_name, l.domain)
           OR email_outreach.is_internal_test_email(c.email)) AS not_internal_test,
      COALESCE(c.is_primary, false)
        AND (SELECT count(*) FROM email_outreach.contacts k WHERE k.lead_id = l.id AND k.is_primary) = 1
        AS single_primary_contact,
      COALESCE(c.verification_status = 'RECEIVING'
        AND lower(c.verification_details) IN ('verified', 'smtp validated'), false) AS contact_verified,
      COALESCE(lower(split_part(c.email, '@', 2)) = lower(l.domain), false) AS email_domain_matches,
      NOT EXISTS (SELECT 1 FROM email_outreach.suppressions s WHERE s.email = c.email) AS not_suppressed,
      c.consent_status IS DISTINCT FROM 'opted_out' AS not_opted_out,
      email_outreach.has_active_email_consent(c.id, c.email) AS documented_consent,
      email_outreach.contact_source_class(c.source, l.domain) AS source_class,
      COALESCE(l.country = 'US', false) AS us_business
    FROM email_outreach.contacts c
    JOIN email_outreach.leads l ON l.id = c.lead_id
    WHERE c.id = p_contact_id
  ),
  z AS (
    SELECT x.*,
      CASE
        WHEN x.documented_consent THEN 'documented_consent'
        WHEN x.us_business THEN 'b2b_policy'
      END AS basis
    FROM x
  )
  SELECT COALESCE(
    (SELECT jsonb_build_object(
      'eligible', z.lead_qualified AND z.not_internal_test AND z.single_primary_contact AND z.contact_verified
        AND z.email_domain_matches AND z.not_suppressed AND z.not_opted_out AND z.basis IS NOT NULL,
      'basis', z.basis,
      'contact_source_class', z.source_class,
      'checks', jsonb_build_array(
        jsonb_build_object('key', 'lead_qualified', 'ok', z.lead_qualified),
        jsonb_build_object('key', 'not_internal_test', 'ok', z.not_internal_test),
        jsonb_build_object('key', 'single_primary_contact', 'ok', z.single_primary_contact),
        jsonb_build_object('key', 'contact_verified', 'ok', z.contact_verified),
        jsonb_build_object('key', 'email_domain_matches', 'ok', z.email_domain_matches),
        jsonb_build_object('key', 'not_suppressed', 'ok', z.not_suppressed),
        jsonb_build_object('key', 'not_opted_out', 'ok', z.not_opted_out),
        jsonb_build_object('key', 'documented_consent', 'ok', z.documented_consent),
        jsonb_build_object('key', 'us_business', 'ok', z.us_business),
        jsonb_build_object('key', 'eligibility_basis', 'ok', z.basis IS NOT NULL)))
     FROM z),
    jsonb_build_object('eligible', false, 'basis', NULL, 'contact_source_class', NULL,
      'checks', jsonb_build_array(jsonb_build_object('key', 'contact_exists', 'ok', false))))
$$;

COMMIT;
