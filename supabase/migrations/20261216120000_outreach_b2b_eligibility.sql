/*
  # Outreach: B2B email eligibility, automated qualification and content checks, batch import authorization

  1. Summary
    - Documented consent and email eligibility are now separate. consent_evidence and contacts.consent_status
      still record only genuine consent (record_email_consent is unchanged and nothing here writes consent).
      A contact can be eligible on one of two bases:
        a. documented_consent: active, unrevoked consent evidence (has_active_email_consent, unchanged);
        b. b2b_policy: a US business, its lead source and the address's underlying contact source approved
           by an administrator in email_outreach.policy_checks.
      Both bases also need every global requirement (provider policies, CAN-SPAM template, tested
      unsubscribe and reply opt-out) verified by an administrator. Until then nothing is eligible.
    - email_outreach.email_eligibility(contact) is the one place that decides. Every gate uses it: lead and
      content queues for n8n, content storage and approval, import reservation and final validation.
      Anything missing, unknown or undecided means "not eligible" (fail closed).
    - Business qualification is automatic: plw_outreach_store_lead runs the same approve_lead rules with the
      reviewer 'system:auto_qualification'. approve_lead no longer requires consent (that is an email
      basis, not a business fact) and still refuses suppressed or opted-out contacts.
    - Content validation is automatic for openings that pass rules v1 (email_outreach.content_rule_failures)
      and whose contact is eligible: reviewed_by 'system:auto_validation'. Everything else stays
      pending_review for a person (the Outreach Manager screen), as before.
    - Imports need a bounded batch authorization instead of a hard-coded review id: an administrator
      authorizes up to 25 specific approved openings for at most 24 hours; one active batch at a time;
      revocable at any moment. Reservation share-locks the batch row, so a revocation and a reservation
      never interleave. Final validation re-checks the batch.
    - Telephone eligibility for manual calls (email_outreach.phone_eligibility) is computed separately and
      never uses email consent or email suppressions; its own do-not-call list is
      email_outreach.phone_suppressions.

  2. Security
    - New tables: RLS on, no grants to any API role. Writes only through SECURITY DEFINER functions owned
      by postgres; import_batch_items and phone_suppressions are append-only; an import batch accepts
      only the addition of its revocation.
    - New admin wrappers follow 20261214120100: SECURITY DEFINER, search_path '', admin_actor() first
      (gateway key AND live admin session), EXECUTE to authenticated only, every write and refusal in
      email_outreach.admin_events.
    - service_role (plw-outreach-api) gets EXECUTE on the read-only eligibility helpers and on the two
      automated steps, which only ever apply the fixed rules with a system reviewer.
    - Suppressions, consent evidence, duplicate prevention, reservation locking, reconciliation and the
      audit log are unchanged. sending_enabled stays false in every answer.
*/

BEGIN;

-- 1. Audit actions ---------------------------------------------------------------------------------

ALTER TABLE email_outreach.admin_events
  DROP CONSTRAINT admin_events_action_check,
  ADD CONSTRAINT admin_events_action_check CHECK (action IN (
    'lead.approve', 'consent.record', 'consent.revoke', 'content.review',
    'import.reconcile', 'import.mark_for_reconciliation',
    'policy.decide', 'lead.qualify', 'batch.create', 'batch.revoke', 'phone.do_not_call'
  ));

CREATE FUNCTION email_outreach.append_only()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = ''
AS $$
BEGIN
  RAISE EXCEPTION '% is append-only', TG_TABLE_NAME;
END;
$$;

-- 2. Policy decisions (administrator-verified requirements and sources) -----------------------------

CREATE TABLE email_outreach.policy_checks (
  key text PRIMARY KEY CHECK (key ~ '^(requirement|lead_source|contact_source):[a-z0-9_]{1,40}$'),
  label text NOT NULL CHECK (length(btrim(label)) BETWEEN 3 AND 300),
  status text NOT NULL DEFAULT 'unverified' CHECK (status IN ('unverified', 'verified', 'rejected')),
  evidence_reference text CHECK (evidence_reference IS NULL OR length(btrim(evidence_reference)) BETWEEN 3 AND 500),
  notes text CHECK (notes IS NULL OR length(btrim(notes)) BETWEEN 3 AND 2000),
  decided_by text CHECK (decided_by IS NULL OR length(btrim(decided_by)) BETWEEN 1 AND 40),
  decided_at timestamptz,
  CHECK (status = 'unverified' OR (decided_by IS NOT NULL AND decided_at IS NOT NULL AND evidence_reference IS NOT NULL))
);
ALTER TABLE email_outreach.policy_checks ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON TABLE email_outreach.policy_checks FROM PUBLIC, anon, authenticated, service_role;

-- Every global requirement starts unverified: nothing is eligible until an administrator checks each.
INSERT INTO email_outreach.policy_checks (key, label) VALUES
  ('requirement:instantly_policy', 'Instantly terms and acceptable-use policy allow this B2B cold email campaign'),
  ('requirement:mailbox_policy', 'The connected sending mailbox provider''s policy allows this use and volume'),
  ('requirement:anthropic_policy', 'Anthropic''s usage policy allows the AI-drafted openings as they are used'),
  ('requirement:can_spam_template', 'Campaign template: accurate sender and subject, a valid physical postal address and a clear opt-out'),
  ('requirement:unsubscribe_tested', 'Unsubscribe tested end to end: Instantly link, Workflow 04, suppression list and Instantly blocklist'),
  ('requirement:reply_optout_tested', 'A reply asking to stop was tested end to end and the address was suppressed'),
  ('lead_source:outscraper', 'Business listings from Outscraper (Google Maps data) may be used for B2B email outreach'),
  ('contact_source:business_website', 'Addresses published on the business''s own website may be used for B2B email outreach'),
  -- Left unverified on purpose: Meta's terms (Automated Data Collection Terms, Oct 7 2024) forbid automated collection without its written permission.
  ('contact_source:fb', 'Addresses collected from Facebook pages: Meta forbids automated collection without its written permission. Verify only with that permission on file');

CREATE FUNCTION email_outreach.required_policy_keys()
RETURNS text[]
LANGUAGE sql
IMMUTABLE
SET search_path = ''
AS $$
  SELECT ARRAY['requirement:instantly_policy', 'requirement:mailbox_policy', 'requirement:anthropic_policy',
    'requirement:can_spam_template', 'requirement:unsubscribe_tested', 'requirement:reply_optout_tested']
$$;

CREATE FUNCTION email_outreach.policy_key_verified(p_key text)
RETURNS boolean
LANGUAGE sql
STABLE
SET search_path = ''
AS $$
  SELECT EXISTS (SELECT 1 FROM email_outreach.policy_checks p WHERE p.key = p_key AND p.status = 'verified')
$$;

-- The required list is fixed here, so a missing row can only make this false.
CREATE FUNCTION email_outreach.policy_requirements_verified()
RETURNS boolean
LANGUAGE sql
STABLE
SET search_path = ''
AS $$
  SELECT (SELECT count(*) FROM email_outreach.policy_checks p
          WHERE p.key = ANY (email_outreach.required_policy_keys()) AND p.status = 'verified')
       = cardinality(email_outreach.required_policy_keys())
$$;

-- Where an address came from. Outscraper reports a page URL or a site name (fb, yahoo, ...). Only a URL
-- on the business's own domain counts as its website; anything blank or odd is 'unknown', never allowed.
-- 'outscraper' is Workflow 01's fallback when Outscraper gave no source, so it is unknown too.
CREATE FUNCTION email_outreach.contact_source_class(p_source text, p_domain text)
RETURNS text
LANGUAGE sql
IMMUTABLE
SET search_path = ''
AS $$
  SELECT CASE
    WHEN NULLIF(btrim(p_source), '') IS NULL THEN 'unknown'
    WHEN btrim(p_source) ~* '^https?://' THEN
      CASE WHEN NULLIF(lower(btrim(p_domain)), '') IS NOT NULL
             AND lower(regexp_replace(substring(btrim(p_source) from '^[A-Za-z]+://([^/?#:@]+)'), '^www\.', ''))
                 = lower(btrim(p_domain))
           THEN 'business_website' ELSE 'other_website' END
    WHEN lower(btrim(p_source)) IN ('outscraper', 'unknown') THEN 'unknown'
    WHEN lower(btrim(p_source)) ~ '^[a-z0-9_]{1,40}$' THEN lower(btrim(p_source))
    ELSE 'unknown'
  END
$$;

CREATE FUNCTION email_outreach.policy_default_label(p_key text)
RETURNS text
LANGUAGE sql
IMMUTABLE
SET search_path = ''
AS $$
  SELECT CASE split_part(p_key, ':', 1)
    WHEN 'lead_source' THEN 'Business listings from source "' || split_part(p_key, ':', 2) || '" may be used for B2B email outreach'
    WHEN 'contact_source' THEN 'Addresses found via "' || split_part(p_key, ':', 2) || '" may be used for B2B email outreach'
    ELSE p_key
  END
$$;

-- 3. The central email eligibility decision ----------------------------------------------------------

-- SECURITY DEFINER (read-only) so the n8n gates, which run as service_role, can use it without reading
-- the policy tables themselves.
CREATE FUNCTION email_outreach.email_eligibility(p_contact_id uuid)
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
      email_outreach.policy_requirements_verified() AS policy_requirements_verified,
      email_outreach.policy_key_verified('lead_source:' || lower(COALESCE(l.source, ''))) AS lead_source_permitted,
      email_outreach.contact_source_class(c.source, l.domain) AS source_class,
      COALESCE(l.country = 'US', false) AS us_business
    FROM email_outreach.contacts c
    JOIN email_outreach.leads l ON l.id = c.lead_id
    WHERE c.id = p_contact_id
  ),
  y AS (
    SELECT x.*,
      x.source_class <> 'unknown' AND email_outreach.policy_key_verified('contact_source:' || x.source_class)
        AS contact_source_permitted
    FROM x
  ),
  z AS (
    SELECT y.*,
      CASE
        WHEN y.documented_consent THEN 'documented_consent'
        WHEN y.lead_source_permitted AND y.contact_source_permitted AND y.us_business THEN 'b2b_policy'
      END AS basis
    FROM y
  )
  SELECT COALESCE(
    (SELECT jsonb_build_object(
      'eligible', z.lead_qualified AND z.not_internal_test AND z.single_primary_contact AND z.contact_verified
        AND z.email_domain_matches AND z.not_suppressed AND z.not_opted_out
        AND z.policy_requirements_verified AND z.basis IS NOT NULL,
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
        jsonb_build_object('key', 'policy_requirements_verified', 'ok', z.policy_requirements_verified),
        jsonb_build_object('key', 'documented_consent', 'ok', z.documented_consent),
        jsonb_build_object('key', 'lead_source_permitted', 'ok', z.lead_source_permitted),
        jsonb_build_object('key', 'contact_source_permitted', 'ok', z.contact_source_permitted),
        jsonb_build_object('key', 'us_business', 'ok', z.us_business),
        jsonb_build_object('key', 'eligibility_basis', 'ok', z.basis IS NOT NULL)))
     FROM z),
    jsonb_build_object('eligible', false, 'basis', NULL, 'contact_source_class', NULL,
      'checks', jsonb_build_array(jsonb_build_object('key', 'contact_exists', 'ok', false))))
$$;

CREATE FUNCTION email_outreach.is_email_eligible(p_contact_id uuid)
RETURNS boolean
LANGUAGE sql
STABLE
SET search_path = ''
AS $$
  SELECT COALESCE((email_outreach.email_eligibility(p_contact_id) ->> 'eligible')::boolean, false)
$$;

-- The basis an eligible contact is emailed on; NULL when the contact is not eligible.
CREATE FUNCTION email_outreach.email_basis(p_contact_id uuid)
RETURNS text
LANGUAGE sql
STABLE
SET search_path = ''
AS $$
  SELECT CASE WHEN (e ->> 'eligible')::boolean THEN e ->> 'basis' END
  FROM (SELECT email_outreach.email_eligibility(p_contact_id) AS e) s
$$;

-- 4. Telephone eligibility for manual calls (separate from email) -------------------------------------

CREATE TABLE email_outreach.phone_suppressions (
  phone text PRIMARY KEY CHECK (phone ~ '^[2-9][0-9]{2}[2-9][0-9]{6}$'),
  reason text NOT NULL CHECK (length(btrim(reason)) BETWEEN 3 AND 1000),
  source text NOT NULL CHECK (length(btrim(source)) BETWEEN 1 AND 100),
  created_at timestamptz NOT NULL DEFAULT now()
);
ALTER TABLE email_outreach.phone_suppressions ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON TABLE email_outreach.phone_suppressions FROM PUBLIC, anon, authenticated, service_role;
CREATE TRIGGER phone_suppressions_append_only
  BEFORE UPDATE OR DELETE ON email_outreach.phone_suppressions
  FOR EACH ROW EXECUTE FUNCTION email_outreach.append_only();
CREATE TRIGGER phone_suppressions_no_truncate
  BEFORE TRUNCATE ON email_outreach.phone_suppressions
  FOR EACH STATEMENT EXECUTE FUNCTION email_outreach.append_only();

-- Ten NANP digits, or NULL.
CREATE FUNCTION email_outreach.normalize_us_phone(p_phone text)
RETURNS text
LANGUAGE sql
IMMUTABLE
SET search_path = ''
AS $$
  SELECT CASE WHEN d ~ '^[2-9][0-9]{2}[2-9][0-9]{6}$' THEN d END
  FROM (SELECT CASE WHEN length(r) = 11 AND left(r, 1) = '1' THEN substr(r, 2) ELSE r END AS d
        FROM (SELECT regexp_replace(COALESCE(p_phone, ''), '[^0-9]', '', 'g') AS r) a) b
$$;

-- Manual calls by a person only (never an auto-dialer). Email consent, email opt-outs and email
-- suppressions do not appear here, in either direction.
CREATE FUNCTION email_outreach.phone_eligibility(p_lead_id uuid)
RETURNS jsonb
LANGUAGE sql
STABLE
SET search_path = ''
AS $$
  SELECT COALESCE(
    (SELECT jsonb_build_object(
      'eligible', p.phone IS NOT NULL AND p.us AND p.not_test AND p.not_dnc,
      'channel', 'manual_call_only',
      'checks', jsonb_build_array(
        jsonb_build_object('key', 'has_valid_us_phone', 'ok', p.phone IS NOT NULL),
        jsonb_build_object('key', 'us_business', 'ok', p.us),
        jsonb_build_object('key', 'not_internal_test', 'ok', p.not_test),
        jsonb_build_object('key', 'not_on_do_not_call', 'ok', p.not_dnc)))
     FROM (
       SELECT n.phone, n.us, n.not_test,
              NOT EXISTS (SELECT 1 FROM email_outreach.phone_suppressions s WHERE s.phone = n.phone) AS not_dnc
       FROM (
         SELECT email_outreach.normalize_us_phone(l.phone) AS phone,
                COALESCE(l.country = 'US', false) AS us,
                NOT email_outreach.is_internal_test_lead(l.source, l.business_name, l.domain) AS not_test
         FROM email_outreach.leads l WHERE l.id = p_lead_id) n) p),
    jsonb_build_object('eligible', false, 'channel', 'manual_call_only',
      'checks', jsonb_build_array(jsonb_build_object('key', 'lead_exists', 'ok', false))))
$$;

-- 5. Batch import authorization -----------------------------------------------------------------------

CREATE TABLE email_outreach.import_batches (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  campaign_id uuid NOT NULL,
  created_by text NOT NULL CHECK (length(btrim(created_by)) BETWEEN 1 AND 40),
  created_at timestamptz NOT NULL DEFAULT now(),
  expires_at timestamptz NOT NULL,
  notes text NOT NULL CHECK (length(btrim(notes)) BETWEEN 3 AND 2000),
  revoked_by text,
  revoked_at timestamptz,
  revoke_reason text,
  CHECK (expires_at > created_at AND expires_at <= created_at + interval '24 hours'),
  CHECK ((revoked_at IS NULL AND revoked_by IS NULL AND revoke_reason IS NULL)
      OR (revoked_at IS NOT NULL AND length(btrim(COALESCE(revoked_by, ''))) BETWEEN 1 AND 40
          AND length(btrim(COALESCE(revoke_reason, ''))) BETWEEN 3 AND 1000))
);

CREATE TABLE email_outreach.import_batch_items (
  batch_id uuid NOT NULL REFERENCES email_outreach.import_batches(id) ON DELETE RESTRICT,
  review_id uuid NOT NULL REFERENCES email_outreach.content_reviews(id) ON DELETE RESTRICT,
  PRIMARY KEY (batch_id, review_id)
);
CREATE INDEX import_batch_items_review_idx ON email_outreach.import_batch_items (review_id);

ALTER TABLE email_outreach.import_batches ENABLE ROW LEVEL SECURITY;
ALTER TABLE email_outreach.import_batch_items ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON TABLE email_outreach.import_batches FROM PUBLIC, anon, authenticated, service_role;
REVOKE ALL ON TABLE email_outreach.import_batch_items FROM PUBLIC, anon, authenticated, service_role;

-- A batch never changes except to add its revocation, once.
CREATE FUNCTION email_outreach.import_batches_guard()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = ''
AS $$
BEGIN
  IF TG_OP = 'UPDATE' AND OLD.revoked_at IS NULL AND NEW.revoked_at IS NOT NULL
     AND (NEW.id, NEW.campaign_id, NEW.created_by, NEW.created_at, NEW.expires_at, NEW.notes)
         IS NOT DISTINCT FROM (OLD.id, OLD.campaign_id, OLD.created_by, OLD.created_at, OLD.expires_at, OLD.notes)
  THEN
    RETURN NEW;
  END IF;
  RAISE EXCEPTION 'import_batches accepts only the addition of a revocation';
END;
$$;
CREATE TRIGGER import_batches_guard
  BEFORE UPDATE OR DELETE ON email_outreach.import_batches
  FOR EACH ROW EXECUTE FUNCTION email_outreach.import_batches_guard();
CREATE TRIGGER import_batches_no_truncate
  BEFORE TRUNCATE ON email_outreach.import_batches
  FOR EACH STATEMENT EXECUTE FUNCTION email_outreach.append_only();
CREATE TRIGGER import_batch_items_append_only
  BEFORE UPDATE OR DELETE ON email_outreach.import_batch_items
  FOR EACH ROW EXECUTE FUNCTION email_outreach.append_only();
CREATE TRIGGER import_batch_items_no_truncate
  BEFORE TRUNCATE ON email_outreach.import_batch_items
  FOR EACH STATEMENT EXECUTE FUNCTION email_outreach.append_only();

-- The active (unrevoked, unexpired) batch that authorizes a review, or NULL. Read-only definer for the
-- service_role gates.
CREATE FUNCTION email_outreach.active_batch_for(p_review_id uuid)
RETURNS uuid
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = ''
AS $$
  SELECT b.id
  FROM email_outreach.import_batch_items i
  JOIN email_outreach.import_batches b ON b.id = i.batch_id
  WHERE i.review_id = p_review_id AND b.revoked_at IS NULL AND b.expires_at > now()
  ORDER BY b.created_at DESC
  LIMIT 1
$$;

-- 6. Automated content validation (rules v1) -----------------------------------------------------------

-- The reasons an opening needs a person; an empty array means it may be approved automatically.
CREATE FUNCTION email_outreach.content_rule_failures(p_opening text, p_evidence jsonb, p_warnings jsonb)
RETURNS text[]
LANGUAGE sql
IMMUTABLE
SET search_path = ''
AS $$
  SELECT array_remove(ARRAY[
    CASE WHEN o.t = '' THEN 'empty' END,
    CASE WHEN o.t <> '' AND cardinality(regexp_split_to_array(o.t, '\s+')) > 25 THEN 'too_many_words' END,
    CASE WHEN o.t ~* '(\mPLW\M|professional[[:space:]]+latino)' THEN 'repeated_pitch' END,
    CASE WHEN o.t ~* 'https?://|www\.|[<>@]|\{\{|\}\}' OR o.t ~ E'[\\r\\n]' THEN 'disallowed_content' END,
    CASE WHEN o.t ~* '\m(free|guarantee|guaranteed|guarantees|risk[- ]free|act now|limited time|urgent|winner|congratulations|cheapest|lowest price|best price|discount|deal|deals)\M'
           OR o.t ~ '!|#[[:space:]]*1|[0-9][[:space:]]*%|\$' THEN 'promotional_language' END,
    CASE WHEN jsonb_array_length(o.ev) = 0 THEN 'evidence_missing' END,
    CASE WHEN jsonb_array_length(o.w) > 0 THEN 'has_warnings' END,
    CASE WHEN EXISTS (
      SELECT 1 FROM regexp_matches(o.t, '[0-9]+', 'g') m
      WHERE position(m[1] IN COALESCE((SELECT string_agg(e, ' ') FROM jsonb_array_elements_text(o.ev) e), '')) = 0
    ) THEN 'unsupported_number' END
  ], NULL)
  FROM (SELECT btrim(COALESCE(p_opening, '')) AS t,
               CASE WHEN jsonb_typeof(p_evidence) = 'array' THEN p_evidence ELSE '[]'::jsonb END AS ev,
               CASE WHEN jsonb_typeof(p_warnings) = 'array' THEN p_warnings ELSE '["invalid warnings"]'::jsonb END AS w) o
$$;

-- 7. Existing rules, now on the central decision ------------------------------------------------------

-- Business qualification: no consent requirement (that is an email basis); opted-out, suppressed and
-- internal test contacts are still refused. Used by people (Outreach Manager) and by
-- auto_qualify_lead.
CREATE OR REPLACE FUNCTION email_outreach.approve_lead(p_lead_id uuid, p_contact_id uuid, p_reviewer text, p_notes text)
 RETURNS jsonb
 LANGUAGE plpgsql
 SET search_path TO ''
AS $function$
DECLARE
    v_lead email_outreach.leads%ROWTYPE;
    v_contact email_outreach.contacts%ROWTYPE;
BEGIN
    IF COALESCE(trim(p_reviewer), '') = ''
       OR COALESCE(trim(p_notes), '') = ''
    THEN
        RAISE EXCEPTION 'Reviewer and notes required';
    END IF;

    SELECT * INTO v_lead FROM email_outreach.leads WHERE id = p_lead_id FOR UPDATE;
    IF NOT FOUND THEN
        RAISE EXCEPTION 'Lead not found';
    END IF;

    IF v_lead.status <> 'pending_review'
       OR v_lead.approved_for_outreach
       OR COALESCE(v_lead.lead_score, 0) < 60
       OR v_lead.source = 'manual_e2e_test'
       OR email_outreach.is_internal_test_lead(v_lead.source, v_lead.business_name, v_lead.domain)
    THEN
        RAISE EXCEPTION 'Lead is not eligible';
    END IF;

    SELECT * INTO v_contact FROM email_outreach.contacts
    WHERE id = p_contact_id AND lead_id = p_lead_id
    FOR UPDATE;
    IF NOT FOUND THEN
        RAISE EXCEPTION 'Contact not found';
    END IF;

    IF v_contact.is_primary IS NOT TRUE
       OR v_contact.verification_status IS DISTINCT FROM 'RECEIVING'
       OR COALESCE(lower(v_contact.verification_details), '') NOT IN ('verified', 'smtp validated')
       OR v_contact.consent_status = 'opted_out'
       OR lower(split_part(v_contact.email, '@', 2)) IS DISTINCT FROM lower(v_lead.domain)
    THEN
        RAISE EXCEPTION 'Contact is not eligible';
    END IF;

    IF (SELECT count(*) FROM email_outreach.contacts WHERE lead_id = p_lead_id AND is_primary = true) <> 1 THEN
        RAISE EXCEPTION 'Exactly one primary contact required';
    END IF;

    IF EXISTS (SELECT 1 FROM email_outreach.suppressions WHERE email = v_contact.email) THEN
        RAISE EXCEPTION 'Contact is suppressed';
    END IF;

    UPDATE email_outreach.leads
    SET approved_for_outreach = true, status = 'approved', updated_at = now()
    WHERE id = p_lead_id;

    INSERT INTO email_outreach.lead_approvals (lead_id, contact_id, reviewed_by, review_notes)
    VALUES (p_lead_id, p_contact_id, trim(p_reviewer), trim(p_notes));

    RETURN jsonb_build_object(
        'status', 'success',
        'lead_id', p_lead_id,
        'contact_id', p_contact_id,
        'approved_for_outreach', true,
        'sending_enabled', false
    );
END;
$function$;

-- Manual and automated content decisions: approval needs the contact to be eligible right now.
CREATE OR REPLACE FUNCTION email_outreach.review_content(p_review_id uuid, p_decision text, p_reviewer text, p_notes text, p_expected_opening text)
 RETURNS jsonb
 LANGUAGE plpgsql
 SET search_path TO ''
AS $function$
DECLARE
    v_review record;
BEGIN
    IF p_decision IS NULL OR p_decision NOT IN ('approved', 'rejected') THEN
        RAISE EXCEPTION 'Invalid review decision';
    END IF;

    IF COALESCE(trim(p_reviewer), '') = '' OR COALESCE(trim(p_notes), '') = '' THEN
        RAISE EXCEPTION 'Reviewer and review notes are required';
    END IF;

    SELECT * INTO v_review FROM email_outreach.content_reviews WHERE id = p_review_id FOR UPDATE;
    IF NOT FOUND THEN
        RAISE EXCEPTION 'Review not found';
    END IF;

    IF v_review.review_status <> 'pending_review' OR v_review.import_status <> 'not_imported' THEN
        RAISE EXCEPTION 'Review already processed';
    END IF;

    IF v_review.personalized_opening IS DISTINCT FROM p_expected_opening THEN
        RAISE EXCEPTION 'Review content has changed';
    END IF;

    IF p_decision = 'approved' AND NOT EXISTS (
        SELECT 1
        FROM email_outreach.contacts c
        JOIN email_outreach.leads l ON l.id = c.lead_id
        WHERE c.id = v_review.contact_id
          AND c.email = v_review.email
          AND lower(l.domain) = v_review.domain
          AND l.business_name = v_review.business_name
          AND email_outreach.is_email_eligible(c.id)
    ) THEN
        RAISE EXCEPTION 'Contact is no longer eligible';
    END IF;

    UPDATE email_outreach.content_reviews
    SET review_status = p_decision,
        reviewed_by = trim(p_reviewer),
        reviewed_at = now(),
        review_notes = trim(p_notes),
        updated_at = now()
    WHERE id = p_review_id;

    RETURN jsonb_build_object(
        'status', 'success',
        'review_id', p_review_id,
        'review_status', p_decision,
        'import_status', 'not_imported',
        'sending_enabled', false
    );
END;
$function$;

-- 8. The automated steps ---------------------------------------------------------------------------

CREATE FUNCTION email_outreach.auto_qualify_lead(p_lead_id uuid)
RETURNS boolean
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  v_contact uuid;
BEGIN
  SELECT c.id INTO v_contact FROM email_outreach.contacts c
  WHERE c.lead_id = p_lead_id AND c.is_primary
  ORDER BY c.created_at, c.id
  LIMIT 1;
  IF NOT FOUND THEN
    RETURN false;
  END IF;
  BEGIN
    PERFORM email_outreach.approve_lead(p_lead_id, v_contact, 'system:auto_qualification',
      'Automated qualification (rules v1): pending review, score 60+, exactly one verified primary contact on the business domain, not opted out, not suppressed, not an internal test.');
    RETURN true;
  EXCEPTION WHEN raise_exception THEN
    RETURN false;
  END;
END;
$$;

CREATE FUNCTION email_outreach.auto_validate_review(p_review_id uuid)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  v_review email_outreach.content_reviews%ROWTYPE;
  v_failures text[];
BEGIN
  SELECT * INTO v_review FROM email_outreach.content_reviews WHERE id = p_review_id FOR UPDATE;
  IF NOT FOUND THEN
    RETURN jsonb_build_object('approved', false, 'failures', jsonb_build_array('review_not_found'));
  END IF;
  IF v_review.review_status <> 'pending_review' OR v_review.import_status <> 'not_imported' THEN
    RETURN jsonb_build_object('approved', false, 'failures', jsonb_build_array('not_pending'));
  END IF;

  v_failures := email_outreach.content_rule_failures(
    v_review.personalized_opening, v_review.evidence_used, v_review.validation_warnings);
  IF v_review.campaign_id <> '3ca4788a-d636-477d-af93-c67ae4425700'::uuid THEN
    v_failures := array_append(v_failures, 'wrong_campaign');
  END IF;
  IF NOT EXISTS (
    SELECT 1 FROM email_outreach.contacts c JOIN email_outreach.leads l ON l.id = c.lead_id
    WHERE c.id = v_review.contact_id AND c.email = v_review.email AND lower(l.domain) = v_review.domain
      AND l.business_name = v_review.business_name AND email_outreach.is_email_eligible(c.id)
  ) THEN
    v_failures := array_append(v_failures, 'contact_not_eligible');
  END IF;

  IF cardinality(v_failures) = 0 THEN
    BEGIN
      PERFORM email_outreach.review_content(p_review_id, 'approved', 'system:auto_validation',
        'Passed automated content validation (rules v1); no manual review needed.', v_review.personalized_opening);
    EXCEPTION WHEN raise_exception THEN
      v_failures := array_append(v_failures, 'review_refused');
    END;
  END IF;

  RETURN jsonb_build_object('approved', cardinality(v_failures) = 0, 'failures', to_jsonb(v_failures));
END;
$$;

-- 9. The n8n API functions (plw-outreach-api) ----------------------------------------------------------

CREATE OR REPLACE FUNCTION public.plw_outreach_store_lead(payload jsonb)
 RETURNS jsonb
 LANGUAGE plpgsql
 SET search_path TO ''
AS $function$
DECLARE
    new_lead_id uuid;
    contact jsonb;
    contact_email text;
    contacts_saved integer := 0;
    affected integer;
    qualified boolean := false;
BEGIN
    IF nullif(btrim(payload->>'google_place_id'), '') IS NULL
       OR nullif(btrim(payload->>'business_name'), '') IS NULL
    THEN
        RAISE EXCEPTION 'Missing required business information';
    END IF;

    INSERT INTO email_outreach.leads (
        google_place_id, business_name, business_category, website, domain, phone, address, city, state,
        country, rating, review_count, has_online_booking, source, language, lead_score, ai_analysis,
        personalized_pitch, status, approved_for_outreach
    )
    VALUES (
        payload->>'google_place_id',
        payload->>'business_name',
        payload->>'business_category',
        payload->>'website',
        payload->>'domain',
        payload->>'phone',
        payload->>'address',
        payload->>'city',
        payload->>'state',
        payload->>'country',
        (payload->>'rating')::numeric,
        (payload->>'review_count')::integer,
        (payload->>'has_online_booking')::boolean,
        'outscraper',
        payload->>'language',
        (payload->>'lead_score')::integer,
        jsonb_build_object(
            'qualification', payload->'ai_analysis',
            'working_hours', payload->'working_hours',
            'service_options', payload->'service_options',
            'company_details', payload->'company_details',
            'site_data', payload->'site_data'
        ),
        payload->>'personalized_pitch',
        CASE
            WHEN payload->>'status' IN ('low_priority', 'no_eligible_contact', 'pending_review', 'qualification_error')
            THEN payload->>'status'
            ELSE 'pending_review'
        END,
        false
    )
    ON CONFLICT (google_place_id) DO NOTHING
    RETURNING id INTO new_lead_id;

    IF new_lead_id IS NULL THEN
        RETURN jsonb_build_object(
            'status', 'duplicate',
            'business_name', payload->>'business_name',
            'contacts_saved', 0
        );
    END IF;

    FOR contact IN
        SELECT value FROM jsonb_array_elements(COALESCE(payload->'contacts', '[]'::jsonb))
    LOOP
        contact_email := lower(btrim(contact->>'email'));

        IF contact_email IS NULL
           OR contact_email !~ '^[^[:space:]@]+@[^[:space:]@]+\.[^[:space:]@]+$'
        THEN
            CONTINUE;
        END IF;

        INSERT INTO email_outreach.contacts (
            lead_id, email, full_name, job_title, source, verification_status, verification_details,
            verified_at, is_primary
        )
        VALUES (
            new_lead_id,
            contact_email,
            contact->>'full_name',
            contact->>'job_title',
            contact->>'source',
            COALESCE(contact->>'verification_status', 'UNKNOWN'),
            contact->>'verification_details',
            now(),
            COALESCE(
                contact_email = lower(payload->>'selected_email')
                AND contact->>'verification_status' = 'RECEIVING'
                AND lower(contact->>'verification_details') IN ('smtp validated', 'verified')
                AND NOT EXISTS (SELECT 1 FROM email_outreach.suppressions s WHERE s.email = contact_email),
                false
            )
        )
        ON CONFLICT (email) DO NOTHING;

        GET DIAGNOSTICS affected = ROW_COUNT;
        contacts_saved := contacts_saved + affected;
    END LOOP;

    -- Automated business qualification: the same rules a person would apply in approve_lead.
    IF EXISTS (SELECT 1 FROM email_outreach.leads WHERE id = new_lead_id AND status = 'pending_review') THEN
        qualified := email_outreach.auto_qualify_lead(new_lead_id);
    END IF;

    RETURN jsonb_build_object(
        'status', 'success',
        'lead_id', new_lead_id,
        'business_name', payload->>'business_name',
        'contacts_saved', contacts_saved,
        'approved_for_outreach', qualified,
        'auto_qualified', qualified
    );
END;
$function$;

CREATE OR REPLACE FUNCTION public.plw_outreach_get_approved_leads()
 RETURNS jsonb
 LANGUAGE sql
 STABLE
 SET search_path TO ''
AS $function$
    SELECT jsonb_build_object(
        'status', 'success',
        'total_leads', COUNT(*),
        'sending_enabled', false,
        'leads', COALESCE(jsonb_agg(to_jsonb(eligible)), '[]'::jsonb)
    )
    FROM (
        SELECT DISTINCT ON (lower(l.domain))
            l.id AS lead_id,
            c.id AS contact_id,
            l.business_name,
            l.business_category,
            l.website,
            l.domain,
            l.city,
            l.state,
            l.language,
            l.lead_score,
            l.personalized_pitch,
            l.approved_for_outreach,
            c.email,
            c.full_name,
            c.job_title,
            c.verification_status,
            c.verification_details,
            c.consent_status,
            true AS email_eligible,
            email_outreach.email_basis(c.id) AS eligibility_basis
        FROM email_outreach.leads l
        JOIN email_outreach.contacts c ON c.lead_id = l.id
        WHERE l.approved_for_outreach = true
          AND l.status = 'approved'
          AND l.lead_score >= 60
          AND c.is_primary = true
          AND email_outreach.is_email_eligible(c.id)
          AND NOT EXISTS (
              SELECT 1 FROM email_outreach.content_reviews r
              WHERE r.campaign_id = '3ca4788a-d636-477d-af93-c67ae4425700'::uuid
                AND (r.contact_id = c.id OR r.email = lower(trim(c.email)) OR r.domain = lower(l.domain))
          )
        ORDER BY lower(l.domain), l.lead_score DESC, l.id, c.id
        LIMIT 5
    ) eligible;
$function$;

CREATE OR REPLACE FUNCTION public.plw_outreach_store_content(payload jsonb)
 RETURNS jsonb
 LANGUAGE plpgsql
 SET search_path TO ''
AS $function$
DECLARE
    v_contact_id uuid;
    v_campaign_id uuid := '3ca4788a-d636-477d-af93-c67ae4425700';
    v_contact record;
    v_opening text;
    v_word_count integer;
    v_review_id uuid;
    v_warnings jsonb;
    v_auto jsonb;
BEGIN
    IF payload IS NULL OR jsonb_typeof(payload) <> 'object' THEN
        RAISE EXCEPTION 'Invalid payload';
    END IF;

    -- requires_manual_review is the workflow's own flag: true sends the opening to a person.
    IF payload->>'test_mode' IS DISTINCT FROM 'false'
       OR payload->>'content_validated' IS DISTINCT FROM 'true'
       OR payload->>'content_approved' IS DISTINCT FROM 'false'
       OR payload->>'sending_enabled' IS DISTINCT FROM 'false'
       OR jsonb_typeof(payload->'requires_manual_review') IS DISTINCT FROM 'boolean'
       OR payload->>'ready_for_import' IS DISTINCT FROM 'false'
    THEN
        RAISE EXCEPTION 'Content safety checks failed';
    END IF;

    IF payload->>'campaign_id' IS DISTINCT FROM v_campaign_id::text THEN
        RAISE EXCEPTION 'Invalid campaign';
    END IF;

    v_contact_id := (payload->>'contact_id')::uuid;
    v_opening := trim(COALESCE(payload->>'personalizedOpening', ''));

    IF length(v_opening) = 0 OR length(v_opening) > 1000 THEN
        RAISE EXCEPTION 'Invalid personalized opening';
    END IF;

    v_word_count := cardinality(regexp_split_to_array(v_opening, '\s+'));
    IF v_word_count NOT BETWEEN 1 AND 40 THEN
        RAISE EXCEPTION 'Invalid word count';
    END IF;

    IF v_opening ~* 'https?://|www\.|[<>]|\{\{|\}\}' OR v_opening ~ E'[\\r\\n]' THEN
        RAISE EXCEPTION 'Disallowed content';
    END IF;

    IF jsonb_typeof(payload->'evidence_used') IS DISTINCT FROM 'array'
       OR jsonb_typeof(payload->'validation_warnings') IS DISTINCT FROM 'array'
    THEN
        RAISE EXCEPTION 'Invalid validation metadata';
    END IF;

    IF jsonb_array_length(payload->'evidence_used') = 0 THEN
        RAISE EXCEPTION 'Missing supporting evidence';
    END IF;

    SELECT c.id AS contact_id, c.email, l.business_name, lower(l.domain) AS domain
    INTO v_contact
    FROM email_outreach.contacts c
    JOIN email_outreach.leads l ON l.id = c.lead_id
    WHERE c.id = v_contact_id
      AND email_outreach.is_email_eligible(c.id);

    IF NOT FOUND THEN
        RAISE EXCEPTION 'Contact is not eligible';
    END IF;

    -- A workflow request for manual review is stored as a warning, so no automated step can skip it.
    v_warnings := payload->'validation_warnings';
    IF (payload->>'requires_manual_review')::boolean THEN
        v_warnings := v_warnings || to_jsonb('Workflow requested manual review.'::text);
    END IF;

    INSERT INTO email_outreach.content_reviews (
        contact_id, campaign_id, business_name, email, domain, personalized_opening, evidence_used,
        validation_warnings, word_count
    )
    VALUES (
        v_contact.contact_id,
        v_campaign_id,
        v_contact.business_name,
        lower(trim(v_contact.email)),
        v_contact.domain,
        v_opening,
        payload->'evidence_used',
        v_warnings,
        v_word_count
    )
    ON CONFLICT DO NOTHING
    RETURNING id INTO v_review_id;

    IF v_review_id IS NULL THEN
        RETURN jsonb_build_object(
            'status', 'duplicate',
            'contact_id', v_contact_id,
            'ready_for_import', false,
            'sending_enabled', false
        );
    END IF;

    v_auto := email_outreach.auto_validate_review(v_review_id);

    RETURN jsonb_build_object(
        'status', 'success',
        'review_id', v_review_id,
        'contact_id', v_contact_id,
        'review_status', CASE WHEN (v_auto->>'approved')::boolean THEN 'approved' ELSE 'pending_review' END,
        'content_approved', (v_auto->>'approved')::boolean,
        'auto_approved', (v_auto->>'approved')::boolean,
        'validation_failures', v_auto->'failures',
        'ready_for_import', false,
        'sending_enabled', false
    );
END;
$function$;

CREATE OR REPLACE FUNCTION public.plw_outreach_get_approved_content()
 RETURNS jsonb
 LANGUAGE sql
 STABLE
 SET search_path TO ''
AS $function$
    SELECT jsonb_build_object(
        'status', 'success',
        'total_leads', COUNT(*),
        'sending_enabled', false,
        'leads', COALESCE(jsonb_agg(to_jsonb(eligible)), '[]'::jsonb)
    )
    FROM (
        SELECT
            r.id AS review_id,
            r.campaign_id,
            r.contact_id,
            l.id AS lead_id,
            r.email,
            r.domain,
            r.business_name,
            r.personalized_opening AS "personalizedOpening",
            r.review_status,
            r.reviewed_by,
            r.reviewed_at,
            r.import_status,
            c.full_name,
            c.job_title,
            c.verification_status,
            c.consent_status,
            l.business_category,
            l.city,
            l.state,
            l.lead_score,
            l.approved_for_outreach,
            email_outreach.has_active_email_consent(c.id, c.email) AS consent_evidence_valid,
            true AS email_eligible,
            email_outreach.email_basis(c.id) AS eligibility_basis,
            email_outreach.active_batch_for(r.id) AS batch_id,
            true AS batch_authorized,
            false AS sending_enabled
        FROM email_outreach.content_reviews r
        JOIN email_outreach.contacts c ON c.id = r.contact_id
        JOIN email_outreach.leads l ON l.id = c.lead_id
        WHERE r.campaign_id = '3ca4788a-d636-477d-af93-c67ae4425700'::uuid
          AND r.review_status = 'approved'
          AND r.reviewed_at IS NOT NULL
          AND r.reviewed_by IS NOT NULL
          AND r.import_status = 'not_imported'
          AND r.instantly_lead_id IS NULL
          AND r.import_reservation_id IS NULL
          AND c.email = r.email
          AND lower(l.domain) = r.domain
          AND l.business_name = r.business_name
          AND email_outreach.active_batch_for(r.id) IS NOT NULL
          AND email_outreach.is_email_eligible(c.id)
        ORDER BY r.reviewed_at ASC, r.id
        LIMIT 5
    ) eligible;
$function$;

-- SECURITY DEFINER (was invoker) only so it can share-lock the batch row (FOR SHARE needs UPDATE
-- privilege); its rules are the same and stricter.
CREATE OR REPLACE FUNCTION public.plw_outreach_reserve_import(p_review_id uuid)
 RETURNS jsonb
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO ''
AS $function$
DECLARE
    v_reservation_id uuid := gen_random_uuid();
    v_batch_id uuid;
    v_review record;
BEGIN
    -- Held until commit: a revocation waits for this reservation, and a reservation that starts after
    -- a revocation committed finds no active batch.
    SELECT b.id INTO v_batch_id
    FROM email_outreach.import_batch_items i
    JOIN email_outreach.import_batches b ON b.id = i.batch_id
    WHERE i.review_id = p_review_id
      AND b.revoked_at IS NULL
      AND b.expires_at > now()
    ORDER BY b.created_at DESC
    LIMIT 1
    FOR SHARE OF b;

    IF v_batch_id IS NULL THEN
        RETURN jsonb_build_object(
            'status', 'not_reserved',
            'review_id', p_review_id,
            'import_reserved', false,
            'batch_authorized', false,
            'ready_for_import', false,
            'sending_enabled', false
        );
    END IF;

    UPDATE email_outreach.content_reviews r
    SET import_status = 'importing',
        import_reservation_id = v_reservation_id,
        import_reserved_at = now(),
        updated_at = now()
    WHERE r.id = p_review_id
      AND r.campaign_id = '3ca4788a-d636-477d-af93-c67ae4425700'::uuid
      AND r.review_status = 'approved'
      AND r.import_status = 'not_imported'
      AND r.instantly_lead_id IS NULL
      AND r.import_reservation_id IS NULL
      AND EXISTS (
          SELECT 1
          FROM email_outreach.contacts c
          JOIN email_outreach.leads l ON l.id = c.lead_id
          WHERE c.id = r.contact_id
            AND c.email = r.email
            AND lower(l.domain) = r.domain
            AND l.business_name = r.business_name
            AND email_outreach.is_email_eligible(c.id)
      )
    RETURNING r.id, r.contact_id, r.campaign_id, r.email, r.domain, r.business_name, r.personalized_opening
    INTO v_review;

    IF NOT FOUND THEN
        RETURN jsonb_build_object(
            'status', 'not_reserved',
            'review_id', p_review_id,
            'import_reserved', false,
            'batch_authorized', true,
            'ready_for_import', false,
            'sending_enabled', false
        );
    END IF;

    RETURN jsonb_build_object(
        'status', 'reserved',
        'review_id', v_review.id,
        'contact_id', v_review.contact_id,
        'campaign_id', v_review.campaign_id,
        'reservation_id', v_reservation_id,
        'batch_id', v_batch_id,
        'batch_authorized', true,
        'eligibility_basis', email_outreach.email_basis(v_review.contact_id),
        'email', v_review.email,
        'domain', v_review.domain,
        'business_name', v_review.business_name,
        'personalizedOpening', v_review.personalized_opening,
        'import_status', 'importing',
        'import_reserved', true,
        'ready_for_import', false,
        'sending_enabled', false
    );
END;
$function$;
ALTER FUNCTION public.plw_outreach_reserve_import(uuid) OWNER TO postgres;

CREATE OR REPLACE FUNCTION public.plw_outreach_validate_import(p_review_id uuid, p_reservation_id uuid)
 RETURNS jsonb
 LANGUAGE plpgsql
 STABLE
 SET search_path TO ''
AS $function$
DECLARE
    v_review record;
BEGIN
    SELECT
        r.id AS review_id,
        r.contact_id,
        r.campaign_id,
        r.import_reservation_id,
        r.email,
        r.domain,
        r.business_name,
        r.personalized_opening,
        r.import_reserved_at,
        email_outreach.active_batch_for(r.id) AS batch_id
    INTO v_review
    FROM email_outreach.content_reviews r
    JOIN email_outreach.contacts c ON c.id = r.contact_id
    JOIN email_outreach.leads l ON l.id = c.lead_id
    WHERE r.id = p_review_id
      AND r.import_reservation_id = p_reservation_id
      AND r.campaign_id = '3ca4788a-d636-477d-af93-c67ae4425700'::uuid
      AND r.review_status = 'approved'
      AND r.reviewed_by IS NOT NULL
      AND r.reviewed_at IS NOT NULL
      AND r.import_status = 'importing'
      AND r.instantly_lead_id IS NULL
      AND r.import_reserved_at >= now() - interval '10 minutes'
      AND r.import_reserved_at <= now()
      AND c.email = r.email
      AND lower(l.domain) = r.domain
      AND l.business_name = r.business_name
      AND email_outreach.active_batch_for(r.id) IS NOT NULL
      AND email_outreach.is_email_eligible(c.id);

    IF NOT FOUND THEN
        RETURN jsonb_build_object(
            'status', 'blocked',
            'review_id', p_review_id,
            'reservation_id', p_reservation_id,
            'final_eligibility_validated', false,
            'ready_for_import', false,
            'sending_enabled', false
        );
    END IF;

    RETURN jsonb_build_object(
        'status', 'validated',
        'review_id', v_review.review_id,
        'contact_id', v_review.contact_id,
        'campaign_id', v_review.campaign_id,
        'reservation_id', v_review.import_reservation_id,
        'batch_id', v_review.batch_id,
        'batch_authorized', true,
        'eligibility_basis', email_outreach.email_basis(v_review.contact_id),
        'email', v_review.email,
        'domain', v_review.domain,
        'business_name', v_review.business_name,
        'personalizedOpening', v_review.personalized_opening,
        'reservation_validated', true,
        'final_eligibility_validated', true,
        'ready_for_import', false,
        'sending_enabled', false
    );
END;
$function$;

-- 10. Outreach Manager reads, on the new decisions -----------------------------------------------------

-- The nine business qualification conditions approve_lead enforces, plus the separate email and
-- telephone decisions for the primary contact and the lead.
CREATE OR REPLACE FUNCTION email_outreach.lead_eligibility(p_lead_id uuid)
RETURNS jsonb
LANGUAGE sql
STABLE
SET search_path = ''
AS $$
  WITH l AS (
    SELECT * FROM email_outreach.leads WHERE id = p_lead_id
  ),
  primaries AS (
    SELECT c.* FROM email_outreach.contacts c WHERE c.lead_id = p_lead_id AND c.is_primary
  ),
  p AS (
    SELECT * FROM primaries WHERE (SELECT count(*) FROM primaries) = 1
  )
  SELECT jsonb_build_object(
    'primary_contact_id', (SELECT id FROM p),
    'conditions', jsonb_build_array(
      jsonb_build_object('key', 'status_pending_review', 'ok',
        COALESCE((SELECT status = 'pending_review' AND NOT approved_for_outreach FROM l), false)),
      jsonb_build_object('key', 'score_at_least_60', 'ok',
        COALESCE((SELECT COALESCE(lead_score, 0) >= 60 FROM l), false)),
      jsonb_build_object('key', 'exactly_one_primary_contact', 'ok',
        (SELECT count(*) = 1 FROM primaries)),
      jsonb_build_object('key', 'contact_receiving', 'ok',
        COALESCE((SELECT verification_status = 'RECEIVING' FROM p), false)),
      jsonb_build_object('key', 'contact_verified', 'ok',
        COALESCE((SELECT lower(COALESCE(verification_details, '')) IN ('verified', 'smtp validated') FROM p), false)),
      jsonb_build_object('key', 'email_domain_matches', 'ok',
        COALESCE((SELECT lower(split_part(p.email, '@', 2)) = lower(l.domain) FROM p, l), false)),
      jsonb_build_object('key', 'not_opted_out', 'ok',
        COALESCE((SELECT consent_status IS DISTINCT FROM 'opted_out' FROM p), false)),
      jsonb_build_object('key', 'not_suppressed', 'ok',
        COALESCE((SELECT NOT EXISTS (SELECT 1 FROM email_outreach.suppressions s WHERE s.email = p.email) FROM p), false)),
      jsonb_build_object('key', 'not_internal_test', 'ok',
        COALESCE((SELECT NOT email_outreach.is_internal_test_lead(source, business_name, domain) FROM l), false))
    ),
    'email', CASE WHEN (SELECT id FROM p) IS NULL
      THEN jsonb_build_object('eligible', false, 'basis', NULL, 'contact_source_class', NULL,
        'checks', jsonb_build_array(jsonb_build_object('key', 'single_primary_contact', 'ok', false)))
      ELSE email_outreach.email_eligibility((SELECT id FROM p)) END,
    'phone', email_outreach.phone_eligibility(p_lead_id)
  )
$$;

CREATE OR REPLACE FUNCTION email_outreach.review_json(p_review email_outreach.content_reviews)
RETURNS jsonb
LANGUAGE sql
STABLE
SET search_path = ''
AS $$
  SELECT jsonb_build_object(
    'id', p_review.id,
    'campaign_id', p_review.campaign_id,
    'contact_id', p_review.contact_id,
    'lead_id', l.id,
    'business_name', p_review.business_name,
    'business_category', l.business_category,
    'city', l.city,
    'state', l.state,
    'website', l.website,
    'rating', l.rating,
    'review_count', l.review_count,
    'lead_score', l.lead_score,
    'contact_name', c.full_name,
    'job_title', c.job_title,
    'email', p_review.email,
    'domain', p_review.domain,
    'personalized_opening', p_review.personalized_opening,
    'evidence_used', p_review.evidence_used,
    'validation_warnings', p_review.validation_warnings,
    'word_count', p_review.word_count,
    'recounted_words', cardinality(regexp_split_to_array(btrim(p_review.personalized_opening), '\s+')),
    'review_status', p_review.review_status,
    'reviewed_by', p_review.reviewed_by,
    'reviewed_at', p_review.reviewed_at,
    'review_notes', p_review.review_notes,
    'auto_approved', p_review.reviewed_by = 'system:auto_validation',
    'rule_failures', to_jsonb(email_outreach.content_rule_failures(
      p_review.personalized_opening, p_review.evidence_used, p_review.validation_warnings)),
    'email_eligible', COALESCE(email_outreach.is_email_eligible(p_review.contact_id), false),
    'email_basis', email_outreach.email_basis(p_review.contact_id),
    'batch_id', email_outreach.active_batch_for(p_review.id),
    'import_status', p_review.import_status,
    'instantly_lead_id', p_review.instantly_lead_id,
    'imported_at', p_review.imported_at,
    'import_error', p_review.import_error,
    'import_reservation_id', p_review.import_reservation_id,
    'import_reserved_at', p_review.import_reserved_at,
    'needs_reconciliation', p_review.import_status = 'import_failed'
      OR (p_review.import_status = 'importing' AND p_review.import_reserved_at < now() - interval '10 minutes'),
    'reconcilable', p_review.import_status = 'import_failed' AND p_review.review_status = 'approved',
    'created_at', p_review.created_at,
    'is_internal_test', COALESCE(email_outreach.is_internal_test_lead(l.source, l.business_name, l.domain), false)
      OR p_review.business_name = 'PLW Internal Test'
      OR email_outreach.is_internal_test_email(p_review.email)
  )
  FROM (SELECT 1) one
  LEFT JOIN email_outreach.contacts c ON c.id = p_review.contact_id
  LEFT JOIN email_outreach.leads l ON l.id = c.lead_id
$$;

CREATE OR REPLACE FUNCTION public.plw_outreach_admin_overview()
RETURNS jsonb
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = ''
AS $$
BEGIN
  PERFORM email_outreach.admin_actor();
  RETURN (
    WITH l AS (
      SELECT * FROM email_outreach.leads x
      WHERE NOT email_outreach.is_internal_test_lead(x.source, x.business_name, x.domain)
    ),
    c AS (
      SELECT x.*, email_outreach.email_basis(x.id) AS basis
      FROM email_outreach.contacts x JOIN l ON l.id = x.lead_id
      WHERE NOT email_outreach.is_internal_test_email(x.email)
    ),
    r AS (
      SELECT x.* FROM email_outreach.content_reviews x JOIN c ON c.id = x.contact_id
      WHERE x.business_name IS DISTINCT FROM 'PLW Internal Test'
    ),
    s AS (
      SELECT * FROM email_outreach.suppressions x
      WHERE NOT email_outreach.is_internal_test_suppression(x.email, x.source)
    ),
    b AS (
      SELECT * FROM email_outreach.import_batches x
      WHERE x.revoked_at IS NULL AND x.expires_at > now()
      ORDER BY x.created_at DESC LIMIT 1
    )
    SELECT jsonb_build_object(
      'businesses', (SELECT count(*) FROM l),
      'contacts', (SELECT count(*) FROM c),
      'verified_contacts', (SELECT count(*) FROM c WHERE c.verification_status = 'RECEIVING'
        AND lower(COALESCE(c.verification_details, '')) IN ('verified', 'smtp validated')),
      'leads_pending_review', (SELECT count(*) FROM l WHERE l.status = 'pending_review'),
      'contacts_with_active_consent', (SELECT count(*) FROM c
        WHERE email_outreach.has_active_email_consent(c.id, c.email)),
      'email_eligible', (SELECT count(*) FROM c WHERE c.basis IS NOT NULL),
      'eligible_by_basis', jsonb_build_object(
        'documented_consent', (SELECT count(*) FROM c WHERE c.basis = 'documented_consent'),
        'b2b_policy', (SELECT count(*) FROM c WHERE c.basis = 'b2b_policy')),
      'phone_eligible_leads', (SELECT count(*) FROM l
        WHERE (email_outreach.phone_eligibility(l.id) ->> 'eligible')::boolean),
      'policy', jsonb_build_object(
        'ready', email_outreach.policy_requirements_verified(),
        'required', cardinality(email_outreach.required_policy_keys()),
        'verified', (SELECT count(*) FROM email_outreach.policy_checks p
          WHERE p.key = ANY (email_outreach.required_policy_keys()) AND p.status = 'verified')),
      'approved_leads', (SELECT count(*) FROM l WHERE l.approved_for_outreach),
      'content_pending', (SELECT count(*) FROM r WHERE r.review_status = 'pending_review'),
      'content_approved', (SELECT count(*) FROM r WHERE r.review_status = 'approved'),
      'content_auto_approved', (SELECT count(*) FROM r WHERE r.reviewed_by = 'system:auto_validation'),
      'content_rejected', (SELECT count(*) FROM r WHERE r.review_status = 'rejected'),
      'awaiting_import', (SELECT count(*) FROM r WHERE r.review_status = 'approved' AND r.import_status = 'not_imported'),
      'importing', (SELECT count(*) FROM r WHERE r.import_status = 'importing'),
      'imported', (SELECT count(*) FROM r WHERE r.import_status = 'imported'),
      'import_failed', (SELECT count(*) FROM r WHERE r.import_status = 'import_failed'),
      'needs_reconciliation', (SELECT count(*) FROM r WHERE r.import_status = 'import_failed'
        OR (r.import_status = 'importing' AND r.import_reserved_at < now() - interval '10 minutes')),
      'suppressed', (SELECT count(*) FROM s),
      'active_batch', (SELECT jsonb_build_object('id', b.id, 'created_by', b.created_by, 'expires_at', b.expires_at,
        'items', (SELECT count(*) FROM email_outreach.import_batch_items i WHERE i.batch_id = b.id)) FROM b),
      'lead_status', (SELECT COALESCE(jsonb_object_agg(status, n), '{}'::jsonb)
        FROM (SELECT l.status, count(*) AS n FROM l GROUP BY l.status) g),
      'excluded_internal_test', jsonb_build_object(
        'leads', (SELECT count(*) FROM email_outreach.leads x
          WHERE email_outreach.is_internal_test_lead(x.source, x.business_name, x.domain)),
        'suppressions', (SELECT count(*) FROM email_outreach.suppressions x
          WHERE email_outreach.is_internal_test_suppression(x.email, x.source))
      ),
      'generated_at', now()
    )
  );
END;
$$;

CREATE OR REPLACE FUNCTION public.plw_outreach_admin_list_leads(
  p_search text DEFAULT NULL,
  p_status text DEFAULT NULL,
  p_approval text DEFAULT NULL,
  p_consent text DEFAULT NULL,
  p_limit integer DEFAULT 25,
  p_offset integer DEFAULT 0
)
RETURNS jsonb
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  v_search text := NULLIF(lower(btrim(COALESCE(p_search, ''))), '');
BEGIN
  PERFORM email_outreach.admin_actor();
  IF p_limit IS NULL OR p_limit NOT BETWEEN 1 AND 100 OR p_offset IS NULL OR p_offset NOT BETWEEN 0 AND 1000000
     OR length(COALESCE(v_search, '')) > 100 OR length(COALESCE(p_status, '')) > 40
     OR (p_approval IS NOT NULL AND p_approval NOT IN ('approved', 'not_approved'))
     OR (p_consent IS NOT NULL AND p_consent NOT IN ('active', 'opted_in', 'opted_out', 'unknown'))
  THEN
    RAISE EXCEPTION 'invalid_request' USING ERRCODE = '22023';
  END IF;

  RETURN (
    WITH base AS (
      SELECT l.*, pc.id AS pc_id, pc.email AS pc_email, pc.full_name AS pc_name,
             pc.verification_status AS pc_status, pc.verification_details AS pc_details,
             pc.consent_status AS pc_consent,
             (pc.id IS NOT NULL AND email_outreach.has_active_email_consent(pc.id, pc.email)) AS pc_active,
             (SELECT count(*) FROM email_outreach.contacts k WHERE k.lead_id = l.id) AS contact_count,
             (SELECT count(*) FROM email_outreach.contacts k WHERE k.lead_id = l.id AND k.is_primary) AS primary_count,
             (SELECT max(a.reviewed_at) FROM email_outreach.lead_approvals a WHERE a.lead_id = l.id) AS last_approval_at
      FROM email_outreach.leads l
      LEFT JOIN LATERAL (
        SELECT c.* FROM email_outreach.contacts c
        WHERE c.lead_id = l.id AND c.is_primary
        ORDER BY c.created_at, c.id
        LIMIT 1
      ) pc ON true
      WHERE NOT email_outreach.is_internal_test_lead(l.source, l.business_name, l.domain)
        AND (p_status IS NULL OR l.status = p_status)
        AND (p_approval IS NULL OR l.approved_for_outreach = (p_approval = 'approved'))
        AND (p_consent IS NULL
             OR (p_consent = 'active' AND pc.id IS NOT NULL AND email_outreach.has_active_email_consent(pc.id, pc.email))
             OR (p_consent <> 'active' AND pc.consent_status = p_consent))
        AND (v_search IS NULL OR position(v_search IN lower(concat_ws(' ',
              l.business_name, l.business_category, l.city, l.state, l.domain, pc.email, pc.full_name))) > 0)
    ),
    page AS (
      SELECT * FROM base ORDER BY created_at DESC NULLS LAST, id LIMIT p_limit OFFSET p_offset
    )
    SELECT jsonb_build_object(
      'total', (SELECT count(*) FROM base),
      'rows', COALESCE((SELECT jsonb_agg(jsonb_build_object(
        'id', id, 'business_name', business_name, 'business_category', business_category,
        'website', website, 'domain', domain, 'city', city, 'state', state, 'lead_score', lead_score,
        'status', status, 'approved_for_outreach', approved_for_outreach, 'created_at', created_at,
        'contact_count', contact_count, 'primary_count', primary_count, 'last_approval_at', last_approval_at,
        'email_basis', CASE WHEN primary_count = 1 THEN email_outreach.email_basis(pc_id) END,
        'phone_eligible', (email_outreach.phone_eligibility(id) ->> 'eligible')::boolean,
        'primary_contact', CASE WHEN pc_id IS NULL THEN NULL ELSE jsonb_build_object(
          'id', pc_id, 'email', pc_email, 'full_name', pc_name, 'verification_status', pc_status,
          'verification_details', pc_details, 'consent_status', pc_consent, 'active_consent', pc_active) END
      ) ORDER BY created_at DESC NULLS LAST, id) FROM page), '[]'::jsonb)
    )
  );
END;
$$;

CREATE OR REPLACE FUNCTION public.plw_outreach_admin_lead_detail(p_lead_id uuid)
RETURNS jsonb
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  v_lead email_outreach.leads%ROWTYPE;
BEGIN
  PERFORM email_outreach.admin_actor();
  SELECT * INTO v_lead FROM email_outreach.leads WHERE id = p_lead_id;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'not_found' USING ERRCODE = 'P0002';
  END IF;

  RETURN jsonb_build_object(
    'lead', to_jsonb(v_lead) || jsonb_build_object(
      'is_internal_test', email_outreach.is_internal_test_lead(v_lead.source, v_lead.business_name, v_lead.domain)),
    'contacts', COALESCE((
      SELECT jsonb_agg(to_jsonb(c) || jsonb_build_object(
        'active_consent', email_outreach.has_active_email_consent(c.id, c.email),
        'suppressed', EXISTS (SELECT 1 FROM email_outreach.suppressions s WHERE s.email = c.email),
        'is_internal_test', email_outreach.is_internal_test_email(c.email),
        'email_basis', email_outreach.email_basis(c.id),
        'source_class', email_outreach.contact_source_class(c.source, v_lead.domain),
        'evidence', COALESCE((
          SELECT jsonb_agg(jsonb_build_object(
            'id', e.id, 'consent_channel', e.consent_channel, 'consent_scope', e.consent_scope,
            'consent_statement', e.consent_statement, 'evidence_reference', e.evidence_reference,
            'consent_given_at', e.consent_given_at, 'recorded_by', e.recorded_by,
            'recorded_at', e.recorded_at, 'revoked_at', e.revoked_at,
            'revocation_reason', e.revocation_reason) ORDER BY e.recorded_at DESC)
          FROM email_outreach.consent_evidence e WHERE e.contact_id = c.id), '[]'::jsonb)
      ) ORDER BY c.is_primary DESC, c.created_at, c.id)
      FROM email_outreach.contacts c WHERE c.lead_id = p_lead_id), '[]'::jsonb),
    'approvals', COALESCE((
      SELECT jsonb_agg(to_jsonb(a) ORDER BY a.reviewed_at DESC)
      FROM email_outreach.lead_approvals a WHERE a.lead_id = p_lead_id), '[]'::jsonb),
    'content', COALESCE((
      SELECT jsonb_agg(jsonb_build_object(
        'id', r.id, 'review_status', r.review_status, 'import_status', r.import_status,
        'personalized_opening', r.personalized_opening, 'created_at', r.created_at,
        'reviewed_by', r.reviewed_by, 'reviewed_at', r.reviewed_at) ORDER BY r.created_at DESC)
      FROM email_outreach.content_reviews r
      JOIN email_outreach.contacts c ON c.id = r.contact_id
      WHERE c.lead_id = p_lead_id), '[]'::jsonb),
    'phone_do_not_call', EXISTS (SELECT 1 FROM email_outreach.phone_suppressions s
      WHERE s.phone = email_outreach.normalize_us_phone(v_lead.phone)),
    'eligibility', email_outreach.lead_eligibility(p_lead_id)
  );
END;
$$;

CREATE OR REPLACE FUNCTION public.plw_outreach_admin_list_contacts(
  p_search text DEFAULT NULL,
  p_consent text DEFAULT NULL,
  p_limit integer DEFAULT 25,
  p_offset integer DEFAULT 0
)
RETURNS jsonb
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  v_search text := NULLIF(lower(btrim(COALESCE(p_search, ''))), '');
BEGIN
  PERFORM email_outreach.admin_actor();
  IF p_limit IS NULL OR p_limit NOT BETWEEN 1 AND 100 OR p_offset IS NULL OR p_offset NOT BETWEEN 0 AND 1000000
     OR length(COALESCE(v_search, '')) > 100
     OR (p_consent IS NOT NULL AND p_consent NOT IN ('active', 'opted_in', 'opted_out', 'unknown'))
  THEN
    RAISE EXCEPTION 'invalid_request' USING ERRCODE = '22023';
  END IF;

  RETURN (
    WITH base AS (
      SELECT c.*, l.business_name, l.city, l.state,
             email_outreach.has_active_email_consent(c.id, c.email) AS active_consent,
             EXISTS (SELECT 1 FROM email_outreach.suppressions s WHERE s.email = c.email) AS suppressed,
             (SELECT count(*) FROM email_outreach.consent_evidence e WHERE e.contact_id = c.id) AS evidence_count,
             (SELECT max(e.recorded_at) FROM email_outreach.consent_evidence e WHERE e.contact_id = c.id) AS last_evidence_at,
             email_outreach.contact_source_class(c.source, l.domain) AS source_class
      FROM email_outreach.contacts c
      JOIN email_outreach.leads l ON l.id = c.lead_id
      WHERE NOT email_outreach.is_internal_test_lead(l.source, l.business_name, l.domain)
        AND NOT email_outreach.is_internal_test_email(c.email)
        AND (p_consent IS NULL
             OR (p_consent = 'active' AND email_outreach.has_active_email_consent(c.id, c.email))
             OR (p_consent <> 'active' AND c.consent_status = p_consent))
        AND (v_search IS NULL OR position(v_search IN lower(concat_ws(' ',
              c.email, c.full_name, c.job_title, l.business_name, l.city, l.state))) > 0)
    ),
    page AS (
      SELECT * FROM base ORDER BY is_primary DESC, created_at DESC NULLS LAST, id LIMIT p_limit OFFSET p_offset
    )
    SELECT jsonb_build_object(
      'total', (SELECT count(*) FROM base),
      'rows', COALESCE((SELECT jsonb_agg(jsonb_build_object(
        'id', id, 'lead_id', lead_id, 'email', email, 'full_name', full_name, 'job_title', job_title,
        'verification_status', verification_status, 'verification_details', verification_details,
        'consent_status', consent_status, 'is_primary', is_primary, 'active_consent', active_consent,
        'suppressed', suppressed, 'evidence_count', evidence_count, 'last_evidence_at', last_evidence_at,
        'business_name', business_name, 'city', city, 'state', state,
        'source_class', source_class, 'email_basis', email_outreach.email_basis(id)
      ) ORDER BY is_primary DESC, created_at DESC NULLS LAST, id) FROM page), '[]'::jsonb)
    )
  );
END;
$$;

CREATE OR REPLACE FUNCTION public.plw_outreach_admin_list_content(
  p_review_status text DEFAULT NULL,
  p_import_view text DEFAULT NULL,
  p_limit integer DEFAULT 25,
  p_offset integer DEFAULT 0
)
RETURNS jsonb
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = ''
AS $$
BEGIN
  PERFORM email_outreach.admin_actor();
  IF p_limit IS NULL OR p_limit NOT BETWEEN 1 AND 100 OR p_offset IS NULL OR p_offset NOT BETWEEN 0 AND 1000000
     OR (p_review_status IS NOT NULL AND p_review_status NOT IN ('pending_review', 'approved', 'rejected'))
     OR (p_import_view IS NOT NULL
         AND p_import_view NOT IN ('awaiting', 'authorized', 'reserved', 'imported', 'failed', 'reconciliation'))
  THEN
    RAISE EXCEPTION 'invalid_request' USING ERRCODE = '22023';
  END IF;

  RETURN (
    WITH prod AS (
      SELECT r.*, email_outreach.active_batch_for(r.id) AS batch_id
      FROM email_outreach.content_reviews r
      JOIN email_outreach.contacts c ON c.id = r.contact_id
      JOIN email_outreach.leads l ON l.id = c.lead_id
      WHERE NOT email_outreach.is_internal_test_lead(l.source, l.business_name, l.domain)
        AND NOT email_outreach.is_internal_test_email(r.email)
        AND r.business_name IS DISTINCT FROM 'PLW Internal Test'
    ),
    base AS (
      SELECT * FROM prod r
      WHERE (p_review_status IS NULL OR r.review_status = p_review_status)
        AND (p_import_view IS NULL
          OR (p_import_view = 'awaiting' AND r.review_status = 'approved' AND r.import_status = 'not_imported')
          OR (p_import_view = 'authorized' AND r.review_status = 'approved' AND r.import_status = 'not_imported'
              AND r.batch_id IS NOT NULL)
          OR (p_import_view = 'reserved' AND r.import_status = 'importing'
              AND r.import_reserved_at >= now() - interval '10 minutes')
          OR (p_import_view = 'imported' AND r.import_status = 'imported')
          OR (p_import_view = 'failed' AND r.import_status = 'import_failed')
          OR (p_import_view = 'reconciliation' AND (r.import_status = 'import_failed'
              OR (r.import_status = 'importing' AND r.import_reserved_at < now() - interval '10 minutes'))))
    ),
    page AS (
      SELECT r.id FROM base r ORDER BY r.created_at, r.id LIMIT p_limit OFFSET p_offset
    )
    SELECT jsonb_build_object(
      'total', (SELECT count(*) FROM base),
      'counts', jsonb_build_object(
        'pending_review', (SELECT count(*) FROM prod WHERE review_status = 'pending_review'),
        'awaiting', (SELECT count(*) FROM prod WHERE review_status = 'approved' AND import_status = 'not_imported'),
        'authorized', (SELECT count(*) FROM prod WHERE review_status = 'approved' AND import_status = 'not_imported'
          AND batch_id IS NOT NULL),
        'reserved', (SELECT count(*) FROM prod WHERE import_status = 'importing'
          AND import_reserved_at >= now() - interval '10 minutes'),
        'imported', (SELECT count(*) FROM prod WHERE import_status = 'imported'),
        'failed', (SELECT count(*) FROM prod WHERE import_status = 'import_failed'),
        'reconciliation', (SELECT count(*) FROM prod WHERE import_status = 'import_failed'
          OR (import_status = 'importing' AND import_reserved_at < now() - interval '10 minutes'))
      ),
      'rows', COALESCE((SELECT jsonb_agg(email_outreach.review_json(r) ORDER BY r.created_at, r.id)
        FROM email_outreach.content_reviews r JOIN page ON page.id = r.id), '[]'::jsonb)
    )
  );
END;
$$;

-- 11. New Outreach Manager functions ---------------------------------------------------------------

CREATE FUNCTION public.plw_outreach_admin_policy_checks()
RETURNS jsonb
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = ''
AS $$
BEGIN
  PERFORM email_outreach.admin_actor();
  RETURN (
    WITH seen AS (
      SELECT 'lead_source:' || lower(l.source) AS key, count(*) AS n
      FROM email_outreach.leads l
      WHERE NOT email_outreach.is_internal_test_lead(l.source, l.business_name, l.domain)
        AND l.source ~ '^[A-Za-z0-9_]{1,40}$'
      GROUP BY 1
      UNION ALL
      SELECT 'contact_source:' || email_outreach.contact_source_class(c.source, l.domain), count(*)
      FROM email_outreach.contacts c JOIN email_outreach.leads l ON l.id = c.lead_id
      WHERE NOT email_outreach.is_internal_test_lead(l.source, l.business_name, l.domain)
        AND NOT email_outreach.is_internal_test_email(c.email)
      GROUP BY 1
    ),
    keys AS (
      SELECT key FROM email_outreach.policy_checks UNION SELECT key FROM seen
    )
    SELECT jsonb_build_object(
      'ready', email_outreach.policy_requirements_verified(),
      'rows', COALESCE(jsonb_agg(jsonb_build_object(
        'key', k.key,
        'kind', split_part(k.key, ':', 1),
        'label', COALESCE(p.label, email_outreach.policy_default_label(k.key)),
        'status', COALESCE(p.status, 'unverified'),
        'required', k.key = ANY (email_outreach.required_policy_keys()),
        'decidable', k.key <> 'contact_source:unknown',
        'records', COALESCE((SELECT sum(s.n) FROM seen s WHERE s.key = k.key), 0),
        'evidence_reference', p.evidence_reference,
        'notes', p.notes,
        'decided_by', p.decided_by,
        'decided_at', p.decided_at
      ) ORDER BY split_part(k.key, ':', 1) DESC, k.key), '[]'::jsonb)
    )
    FROM keys k LEFT JOIN email_outreach.policy_checks p ON p.key = k.key
  );
END;
$$;

CREATE FUNCTION public.plw_outreach_admin_decide_policy(
  p_key text,
  p_status text,
  p_evidence_reference text,
  p_notes text
)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  v_actor text := email_outreach.admin_actor();
  v_evidence text := NULLIF(btrim(COALESCE(p_evidence_reference, '')), '');
  v_notes text := btrim(COALESCE(p_notes, ''));
  v_previous text;
  v_detail jsonb := jsonb_build_object('key', left(p_key, 60), 'status', p_status);
BEGIN
  IF p_key IS NULL OR p_key !~ '^(requirement|lead_source|contact_source):[a-z0-9_]{1,40}$'
     OR p_key = 'contact_source:unknown'
     OR p_status IS NULL OR p_status NOT IN ('verified', 'rejected', 'unverified')
  THEN
    RETURN email_outreach.admin_reject(v_actor, 'policy.decide', NULL, 'invalid_request', v_detail);
  END IF;
  IF length(v_notes) NOT BETWEEN 3 AND 2000 THEN
    RETURN email_outreach.admin_reject(v_actor, 'policy.decide', NULL, 'notes_required', v_detail);
  END IF;
  IF p_status <> 'unverified' AND (v_evidence IS NULL OR length(v_evidence) NOT BETWEEN 3 AND 500) THEN
    RETURN email_outreach.admin_reject(v_actor, 'policy.decide', NULL, 'evidence_required', v_detail);
  END IF;

  SELECT status INTO v_previous FROM email_outreach.policy_checks WHERE key = p_key FOR UPDATE;
  IF NOT FOUND AND p_key LIKE 'requirement:%' THEN
    RETURN email_outreach.admin_reject(v_actor, 'policy.decide', NULL, 'policy_key_unknown', v_detail);
  END IF;

  INSERT INTO email_outreach.policy_checks AS p (key, label, status, evidence_reference, notes, decided_by, decided_at)
  VALUES (p_key, email_outreach.policy_default_label(p_key), p_status, v_evidence, v_notes, v_actor, now())
  ON CONFLICT (key) DO UPDATE
    SET status = EXCLUDED.status, evidence_reference = EXCLUDED.evidence_reference, notes = EXCLUDED.notes,
        decided_by = EXCLUDED.decided_by, decided_at = EXCLUDED.decided_at;

  PERFORM email_outreach.admin_record(v_actor, 'policy.decide', NULL, 'success',
    v_detail || jsonb_build_object('previous_status', COALESCE(v_previous, 'unverified'),
      'evidence_reference', v_evidence, 'notes', v_notes,
      'requirements_ready', email_outreach.policy_requirements_verified()));
  RETURN jsonb_build_object('status', 'success', 'key', p_key, 'policy_status', p_status,
    'previous_status', COALESCE(v_previous, 'unverified'),
    'requirements_ready', email_outreach.policy_requirements_verified(), 'sending_enabled', false);
END;
$$;

-- Runs the automated qualification over leads still pending review (e.g. stored before it existed).
CREATE FUNCTION public.plw_outreach_admin_run_qualification()
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  v_actor text := email_outreach.admin_actor();
  v_lead uuid;
  v_checked integer := 0;
  v_qualified integer := 0;
BEGIN
  FOR v_lead IN
    SELECT l.id FROM email_outreach.leads l
    WHERE l.status = 'pending_review' AND NOT l.approved_for_outreach
      AND NOT email_outreach.is_internal_test_lead(l.source, l.business_name, l.domain)
    ORDER BY l.created_at, l.id
    LIMIT 500
  LOOP
    v_checked := v_checked + 1;
    IF email_outreach.auto_qualify_lead(v_lead) THEN
      v_qualified := v_qualified + 1;
    END IF;
  END LOOP;

  PERFORM email_outreach.admin_record(v_actor, 'lead.qualify', NULL, 'success',
    jsonb_build_object('checked', v_checked, 'qualified', v_qualified, 'rules', 'v1'));
  RETURN jsonb_build_object('status', 'success', 'checked', v_checked, 'qualified', v_qualified,
    'sending_enabled', false);
END;
$$;

CREATE FUNCTION public.plw_outreach_admin_list_batches(p_limit integer DEFAULT 20)
RETURNS jsonb
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = ''
AS $$
BEGIN
  PERFORM email_outreach.admin_actor();
  IF p_limit IS NULL OR p_limit NOT BETWEEN 1 AND 100 THEN
    RAISE EXCEPTION 'invalid_request' USING ERRCODE = '22023';
  END IF;
  RETURN COALESCE((
    SELECT jsonb_agg(jsonb_build_object(
      'id', b.id,
      'created_by', b.created_by,
      'created_at', b.created_at,
      'expires_at', b.expires_at,
      'notes', b.notes,
      'revoked_by', b.revoked_by,
      'revoked_at', b.revoked_at,
      'revoke_reason', b.revoke_reason,
      'state', CASE WHEN b.revoked_at IS NOT NULL THEN 'revoked'
                    WHEN b.expires_at <= now() THEN 'expired' ELSE 'active' END,
      'items', COALESCE((
        SELECT jsonb_agg(jsonb_build_object(
          'review_id', r.id, 'business_name', r.business_name, 'email', r.email,
          'review_status', r.review_status, 'import_status', r.import_status) ORDER BY r.business_name, r.id)
        FROM email_outreach.import_batch_items i
        JOIN email_outreach.content_reviews r ON r.id = i.review_id
        WHERE i.batch_id = b.id), '[]'::jsonb)
    ) ORDER BY b.created_at DESC)
    FROM (SELECT * FROM email_outreach.import_batches ORDER BY created_at DESC LIMIT p_limit) b
  ), '[]'::jsonb);
END;
$$;

-- Authorizes specific approved openings for import (Workflow 03) for a limited time. Bounded: 1–25
-- items, 1–24 hours, one active batch at a time. All or nothing.
CREATE FUNCTION public.plw_outreach_admin_create_import_batch(
  p_review_ids uuid[],
  p_expires_hours integer,
  p_notes text
)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  v_actor text := email_outreach.admin_actor();
  v_campaign constant uuid := '3ca4788a-d636-477d-af93-c67ae4425700';
  v_notes text := btrim(COALESCE(p_notes, ''));
  v_ids uuid[];
  v_refused uuid[];
  v_batch email_outreach.import_batches%ROWTYPE;
  v_detail jsonb;
BEGIN
  SELECT array_agg(DISTINCT x ORDER BY x) INTO v_ids FROM unnest(p_review_ids) x WHERE x IS NOT NULL;
  v_detail := jsonb_build_object('review_ids', COALESCE(to_jsonb(v_ids), '[]'::jsonb), 'expires_hours', p_expires_hours);
  IF p_review_ids IS NULL OR v_ids IS NULL OR cardinality(v_ids) <> cardinality(p_review_ids)
     OR cardinality(v_ids) > 25 OR p_expires_hours IS NULL OR p_expires_hours NOT BETWEEN 1 AND 24
  THEN
    RETURN email_outreach.admin_reject(v_actor, 'batch.create', NULL, 'invalid_request', v_detail);
  END IF;
  IF length(v_notes) NOT BETWEEN 3 AND 2000 THEN
    RETURN email_outreach.admin_reject(v_actor, 'batch.create', NULL, 'notes_required', v_detail);
  END IF;

  -- One creator at a time, so "one active batch" holds under concurrency.
  PERFORM pg_advisory_xact_lock(hashtext('email_outreach.import_batches'));
  IF EXISTS (SELECT 1 FROM email_outreach.import_batches WHERE revoked_at IS NULL AND expires_at > now()) THEN
    RETURN email_outreach.admin_reject(v_actor, 'batch.create', NULL, 'active_batch_exists', v_detail);
  END IF;

  PERFORM 1 FROM email_outreach.content_reviews WHERE id = ANY (v_ids) ORDER BY id FOR UPDATE;
  SELECT array_agg(i ORDER BY i) INTO v_refused
  FROM unnest(v_ids) i
  WHERE NOT EXISTS (
    SELECT 1
    FROM email_outreach.content_reviews r
    JOIN email_outreach.contacts c ON c.id = r.contact_id
    JOIN email_outreach.leads l ON l.id = c.lead_id
    WHERE r.id = i
      AND r.campaign_id = v_campaign
      AND r.review_status = 'approved'
      AND r.import_status = 'not_imported'
      AND r.instantly_lead_id IS NULL
      AND r.import_reservation_id IS NULL
      AND c.email = r.email
      AND lower(l.domain) = r.domain
      AND l.business_name = r.business_name
      AND email_outreach.is_email_eligible(c.id)
  );
  IF v_refused IS NOT NULL THEN
    RETURN email_outreach.admin_reject(v_actor, 'batch.create', NULL, 'reviews_not_authorizable',
      v_detail || jsonb_build_object('refused', to_jsonb(v_refused))) || jsonb_build_object('refused', to_jsonb(v_refused));
  END IF;

  INSERT INTO email_outreach.import_batches (campaign_id, created_by, expires_at, notes)
  VALUES (v_campaign, v_actor, now() + make_interval(hours => p_expires_hours), v_notes)
  RETURNING * INTO v_batch;
  INSERT INTO email_outreach.import_batch_items (batch_id, review_id)
  SELECT v_batch.id, unnest(v_ids);

  PERFORM email_outreach.admin_record(v_actor, 'batch.create', v_batch.id, 'success',
    v_detail || jsonb_build_object('expires_at', v_batch.expires_at, 'notes', v_notes, 'items', cardinality(v_ids)));
  RETURN jsonb_build_object('status', 'success', 'batch_id', v_batch.id, 'items', cardinality(v_ids),
    'expires_at', v_batch.expires_at, 'sending_enabled', false);
END;
$$;

-- Stops a batch at once: no new reservation or final validation succeeds after this commits.
CREATE FUNCTION public.plw_outreach_admin_revoke_import_batch(p_batch_id uuid, p_reason text)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  v_actor text := email_outreach.admin_actor();
  v_reason text := btrim(COALESCE(p_reason, ''));
  v_batch email_outreach.import_batches%ROWTYPE;
  v_in_flight integer;
  v_imported integer;
BEGIN
  IF p_batch_id IS NULL THEN
    RETURN email_outreach.admin_reject(v_actor, 'batch.revoke', NULL, 'invalid_request');
  END IF;
  IF length(v_reason) NOT BETWEEN 3 AND 1000 THEN
    RETURN email_outreach.admin_reject(v_actor, 'batch.revoke', p_batch_id, 'reason_required');
  END IF;

  -- Waits for reservations holding the batch's share lock.
  SELECT * INTO v_batch FROM email_outreach.import_batches WHERE id = p_batch_id FOR UPDATE;
  IF NOT FOUND THEN
    RETURN email_outreach.admin_reject(v_actor, 'batch.revoke', p_batch_id, 'batch_not_found');
  END IF;
  IF v_batch.revoked_at IS NOT NULL THEN
    RETURN email_outreach.admin_reject(v_actor, 'batch.revoke', p_batch_id, 'batch_already_revoked');
  END IF;

  UPDATE email_outreach.import_batches
  SET revoked_at = now(), revoked_by = v_actor, revoke_reason = v_reason
  WHERE id = p_batch_id;

  SELECT count(*) FILTER (WHERE r.import_status = 'importing'), count(*) FILTER (WHERE r.import_status = 'imported')
  INTO v_in_flight, v_imported
  FROM email_outreach.import_batch_items i JOIN email_outreach.content_reviews r ON r.id = i.review_id
  WHERE i.batch_id = p_batch_id;

  PERFORM email_outreach.admin_record(v_actor, 'batch.revoke', p_batch_id, 'success',
    jsonb_build_object('reason', v_reason, 'was_expired', v_batch.expires_at <= now(),
      'in_flight', v_in_flight, 'imported', v_imported));
  RETURN jsonb_build_object('status', 'success', 'batch_id', p_batch_id, 'in_flight', v_in_flight,
    'imported', v_imported, 'sending_enabled', false);
END;
$$;

-- A do-not-call request for a lead's phone. Never removed; does not touch email eligibility.
CREATE FUNCTION public.plw_outreach_admin_record_do_not_call(p_lead_id uuid, p_reason text)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  v_actor text := email_outreach.admin_actor();
  v_reason text := btrim(COALESCE(p_reason, ''));
  v_phone text;
  v_inserted integer;
BEGIN
  IF p_lead_id IS NULL THEN
    RETURN email_outreach.admin_reject(v_actor, 'phone.do_not_call', NULL, 'invalid_request');
  END IF;
  IF length(v_reason) NOT BETWEEN 3 AND 1000 THEN
    RETURN email_outreach.admin_reject(v_actor, 'phone.do_not_call', p_lead_id, 'reason_required');
  END IF;
  SELECT email_outreach.normalize_us_phone(l.phone) INTO v_phone FROM email_outreach.leads l WHERE l.id = p_lead_id;
  IF NOT FOUND THEN
    RETURN email_outreach.admin_reject(v_actor, 'phone.do_not_call', p_lead_id, 'lead_not_found');
  END IF;
  IF v_phone IS NULL THEN
    RETURN email_outreach.admin_reject(v_actor, 'phone.do_not_call', p_lead_id, 'no_valid_phone');
  END IF;

  INSERT INTO email_outreach.phone_suppressions (phone, reason, source)
  VALUES (v_phone, v_reason, 'manual_do_not_call:' || v_actor)
  ON CONFLICT (phone) DO NOTHING;
  GET DIAGNOSTICS v_inserted = ROW_COUNT;
  IF v_inserted = 0 THEN
    RETURN email_outreach.admin_reject(v_actor, 'phone.do_not_call', p_lead_id, 'already_do_not_call');
  END IF;

  PERFORM email_outreach.admin_record(v_actor, 'phone.do_not_call', p_lead_id, 'success',
    jsonb_build_object('reason', v_reason));
  RETURN jsonb_build_object('status', 'success', 'lead_id', p_lead_id, 'do_not_call', true,
    'sending_enabled', false);
END;
$$;

-- 12. Ownership and grants -----------------------------------------------------------------------

DO $grants$
DECLARE
  f regprocedure;
BEGIN
  FOR f IN
    SELECT p.oid::regprocedure FROM pg_proc p
    WHERE p.pronamespace = 'email_outreach'::regnamespace
      AND p.proname IN ('append_only', 'required_policy_keys', 'policy_key_verified', 'policy_requirements_verified',
        'contact_source_class', 'policy_default_label', 'email_eligibility', 'is_email_eligible', 'email_basis',
        'normalize_us_phone', 'phone_eligibility', 'import_batches_guard', 'active_batch_for',
        'content_rule_failures', 'auto_qualify_lead', 'auto_validate_review')
  LOOP
    EXECUTE format('ALTER FUNCTION %s OWNER TO postgres', f);
    EXECUTE format('REVOKE ALL ON FUNCTION %s FROM PUBLIC, anon, authenticated, service_role', f);
  END LOOP;

  FOR f IN
    SELECT p.oid::regprocedure FROM pg_proc p
    WHERE p.pronamespace = 'public'::regnamespace AND p.proname LIKE 'plw\_outreach\_admin\_%'
  LOOP
    EXECUTE format('ALTER FUNCTION %s OWNER TO postgres', f);
    EXECUTE format('REVOKE ALL ON FUNCTION %s FROM PUBLIC, anon, service_role', f);
    EXECUTE format('GRANT EXECUTE ON FUNCTION %s TO authenticated', f);
  END LOOP;
END
$grants$;

-- The n8n functions run as service_role and use these read-only decisions and the two fixed automated steps.
GRANT EXECUTE ON FUNCTION email_outreach.email_eligibility(uuid) TO service_role;
GRANT EXECUTE ON FUNCTION email_outreach.is_email_eligible(uuid) TO service_role;
GRANT EXECUTE ON FUNCTION email_outreach.email_basis(uuid) TO service_role;
GRANT EXECUTE ON FUNCTION email_outreach.active_batch_for(uuid) TO service_role;
GRANT EXECUTE ON FUNCTION email_outreach.auto_qualify_lead(uuid) TO service_role;
GRANT EXECUTE ON FUNCTION email_outreach.auto_validate_review(uuid) TO service_role;

COMMIT;
