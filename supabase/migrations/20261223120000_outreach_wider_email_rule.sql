/*
  # Outreach: wider email rule (owner decision, 2026-12-18)

  Until now a contact could be emailed only if its address was on the business's own domain AND the verifier
  answered RECEIVING with "SMTP validated" or "Verified". Small home-service businesses rarely pass that: most list a
  Gmail/AOL address, or an info@ address on a catch-all domain. Of the first 14 leads the hourly Workflow 01 stored on
  2026-12-18, none qualified. The owner chose to accept two more kinds of address:

  - business_domain: an address on the business's own domain that the verifier says is RECEIVING, whatever the
    detail (SMTP validated, Verified, Catch All, Role, Confirmed...).
  - website_free_mail: an address at a free mail provider (Gmail, Yahoo, AOL, Outlook/Hotmail, iCloud...) that was
    found on a page of the business's own website (contact source class business_website), unless the verifier
    answered INVALID. Free providers often cannot be verified, so UNKNOWN is accepted here.

  Never accepted, as before: an address the verifier marked INVALID, an address found on Facebook or any other site
  (only the business's own website counts for a free-mail address), another company's domain, a suppressed or
  opted-out address, an internal test.

  One rule, email_outreach.contact_mail_route / contact_mailable, now decides it everywhere the old test was:
  plw_outreach_store_lead (which address may become the primary contact), approve_lead (qualification),
  email_eligibility (every gate from the lead queue to the final check before Instantly) and lead_eligibility (the
  Leads checklist). Workflow 01's Merge Lead Data applies the same rule to eligible_for_review
  (n8n/01-merge-lead-data.js). Everything else is unchanged: score 60+, one primary contact, suppressions, opt-outs,
  the US-business basis, batches and the final check.

  Rollback: scripts/sql/outreach_wider_email_rule_rollback.sql (run it first, before any other outreach rollback).
*/

BEGIN;

-- Free mail providers: an address there says nothing about which business it belongs to, so it is accepted only when
-- the business's own website lists it.
CREATE FUNCTION email_outreach.is_free_mail_domain(p_domain text)
RETURNS boolean
LANGUAGE sql
IMMUTABLE
SET search_path = ''
AS $$
  SELECT lower(btrim(COALESCE(p_domain, ''))) = ANY (ARRAY[
    'gmail.com', 'googlemail.com', 'yahoo.com', 'ymail.com', 'rocketmail.com', 'aol.com', 'outlook.com',
    'hotmail.com', 'live.com', 'msn.com', 'icloud.com', 'me.com', 'mac.com', 'att.net', 'sbcglobal.net',
    'bellsouth.net', 'comcast.net', 'verizon.net', 'cox.net', 'charter.net', 'earthlink.net', 'protonmail.com',
    'proton.me', 'zoho.com', 'gmx.com', 'mail.com'
  ])
$$;

-- Why an address may be emailed: 'business_domain', 'website_free_mail', or NULL when it may not.
CREATE FUNCTION email_outreach.contact_mail_route(
  p_email text, p_status text, p_details text, p_source text, p_domain text
)
RETURNS text
LANGUAGE sql
IMMUTABLE
SET search_path = ''
AS $$
  SELECT CASE
    WHEN NULLIF(lower(btrim(p_email)), '') IS NULL OR NULLIF(lower(btrim(p_domain)), '') IS NULL THEN NULL
    WHEN upper(btrim(COALESCE(p_status, ''))) = 'INVALID' THEN NULL
    WHEN lower(split_part(btrim(p_email), '@', 2)) = lower(btrim(p_domain))
      THEN CASE WHEN upper(btrim(COALESCE(p_status, ''))) = 'RECEIVING' THEN 'business_domain' END
    WHEN email_outreach.is_free_mail_domain(split_part(btrim(p_email), '@', 2))
         AND email_outreach.contact_source_class(p_source, p_domain) = 'business_website'
      THEN 'website_free_mail'
  END
$$;

-- SECURITY DEFINER only so plw_outreach_store_lead, which runs as service_role (the n8n API), can use it without
-- being granted the helpers it reads.
CREATE FUNCTION email_outreach.contact_mailable(
  p_email text, p_status text, p_details text, p_source text, p_domain text
)
RETURNS boolean
LANGUAGE sql
IMMUTABLE
SECURITY DEFINER
SET search_path = ''
AS $$
  SELECT email_outreach.contact_mail_route(p_email, p_status, p_details, p_source, p_domain) IS NOT NULL
$$;

ALTER FUNCTION email_outreach.is_free_mail_domain(text) OWNER TO postgres;
ALTER FUNCTION email_outreach.contact_mail_route(text, text, text, text, text) OWNER TO postgres;
ALTER FUNCTION email_outreach.contact_mailable(text, text, text, text, text) OWNER TO postgres;
REVOKE ALL ON FUNCTION email_outreach.is_free_mail_domain(text) FROM PUBLIC, anon, authenticated, service_role;
REVOKE ALL ON FUNCTION email_outreach.contact_mail_route(text, text, text, text, text) FROM PUBLIC, anon, authenticated, service_role;
REVOKE ALL ON FUNCTION email_outreach.contact_mailable(text, text, text, text, text) FROM PUBLIC, anon, authenticated, service_role;
GRANT EXECUTE ON FUNCTION email_outreach.contact_mailable(text, text, text, text, text) TO service_role;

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
    lead_source text := COALESCE(nullif(btrim(payload->>'source'), ''), 'outscraper');
    lead_domain text := lower(nullif(btrim(payload->>'domain'), ''));
BEGIN
    IF nullif(btrim(payload->>'google_place_id'), '') IS NULL
       OR nullif(btrim(payload->>'business_name'), '') IS NULL
    THEN
        RAISE EXCEPTION 'Missing required business information';
    END IF;

    -- Only the discovery sources Workflow 01 uses; never an internal-test or invented source.
    IF lead_source NOT IN ('outscraper', 'instantly_local_search') THEN
        RAISE EXCEPTION 'Invalid lead source';
    END IF;

    IF email_outreach.is_excluded_business(payload->>'business_category', payload->>'business_name') THEN
        RETURN jsonb_build_object(
            'status', 'excluded',
            'business_name', payload->>'business_name',
            'contacts_saved', 0
        );
    END IF;

    -- One lead per business website, whichever source found it (shared hosts excepted).
    IF lead_domain IS NOT NULL AND NOT email_outreach.is_shared_web_host(lead_domain) THEN
        PERFORM pg_advisory_xact_lock(hashtext('email_outreach.lead_domain:' || lead_domain));
        IF EXISTS (SELECT 1 FROM email_outreach.leads l WHERE lower(l.domain) = lead_domain) THEN
            RETURN jsonb_build_object(
                'status', 'duplicate',
                'duplicate_of', 'domain',
                'business_name', payload->>'business_name',
                'contacts_saved', 0
            );
        END IF;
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
        lead_source,
        payload->>'language',
        (payload->>'lead_score')::integer,
        jsonb_build_object(
            'qualification', payload->'ai_analysis',
            'working_hours', payload->'working_hours',
            'service_options', payload->'service_options',
            'company_details', payload->'company_details',
            'site_data', payload->'site_data',
            'discovery', CASE WHEN jsonb_typeof(payload->'discovery') = 'object' THEN payload->'discovery' END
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
            'duplicate_of', 'place_id',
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
                AND email_outreach.contact_mailable(contact_email, contact->>'verification_status',
                    contact->>'verification_details', contact->>'source', lead_domain)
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
       OR NOT email_outreach.contact_mailable(v_contact.email, v_contact.verification_status,
              v_contact.verification_details, v_contact.source, v_lead.domain)
       OR v_contact.consent_status = 'opted_out'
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
      email_outreach.contact_mailable(c.email, c.verification_status, c.verification_details, c.source, l.domain)
        AS contact_verified,
      email_outreach.contact_mail_route(c.email, c.verification_status, c.verification_details, c.source, l.domain)
        IS NOT NULL AS email_domain_matches,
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
        COALESCE((SELECT p.verification_status = 'RECEIVING'
          OR email_outreach.contact_mail_route(p.email, p.verification_status, p.verification_details, p.source, l.domain)
             = 'website_free_mail' FROM p, l), false)),
      jsonb_build_object('key', 'contact_verified', 'ok',
        COALESCE((SELECT email_outreach.contact_mailable(p.email, p.verification_status, p.verification_details,
          p.source, l.domain) FROM p, l), false)),
      jsonb_build_object('key', 'email_domain_matches', 'ok',
        COALESCE((SELECT email_outreach.contact_mail_route(p.email, p.verification_status, p.verification_details,
          p.source, l.domain) IS NOT NULL FROM p, l), false)),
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

COMMIT;
