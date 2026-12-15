-- Rollback of supabase/migrations/20261216120000_outreach_b2b_eligibility.sql (B2B eligibility).
-- Run only with the owner's approval: npx supabase db query --linked -f scripts/sql/outreach_b2b_rollback.sql
-- Generated from the previous migrations (20261214120000 baseline, 20261214120100 admin); do not edit by hand.
--
-- Puts back the consent-only rules: every replaced function gets its previous definition again, the seven
-- new admin functions and the new helpers are dropped. Keeps, readable by postgres only:
--   - email_outreach.policy_checks, import_batches, import_batch_items, phone_suppressions (decisions and
--     authorizations are audit records; outreach_b2b_rollback_drop_tables.sql removes them);
--   - the widened admin_events_action_check: admin_events is append-only and may hold the new actions.
-- Touches no lead, contact, consent record, suppression, review or audit row. One transaction.
-- Run it BEFORE scripts/sql/outreach_admin_rollback.sql if the whole Outreach Manager is rolled back.
-- Note: the n8n baseline functions on live were created with CR line endings; restored from this file
-- they have LF, so a later drift check shows definition_md5 differences for them (whitespace only).
BEGIN;

DROP FUNCTION public.plw_outreach_admin_policy_checks();
DROP FUNCTION public.plw_outreach_admin_decide_policy(text, text, text, text);
DROP FUNCTION public.plw_outreach_admin_run_qualification();
DROP FUNCTION public.plw_outreach_admin_list_batches(integer);
DROP FUNCTION public.plw_outreach_admin_create_import_batch(uuid[], integer, text);
DROP FUNCTION public.plw_outreach_admin_revoke_import_batch(uuid, text);
DROP FUNCTION public.plw_outreach_admin_record_do_not_call(uuid, text);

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

    SELECT *
    INTO v_lead
    FROM email_outreach.leads
    WHERE id = p_lead_id
    FOR UPDATE;

    IF NOT FOUND THEN
        RAISE EXCEPTION 'Lead not found';
    END IF;

    IF v_lead.status <> 'pending_review'
       OR v_lead.approved_for_outreach
       OR COALESCE(v_lead.lead_score, 0) < 60
       OR v_lead.source = 'manual_e2e_test'
    THEN
        RAISE EXCEPTION 'Lead is not eligible';
    END IF;

    SELECT *
    INTO v_contact
    FROM email_outreach.contacts
    WHERE id = p_contact_id
      AND lead_id = p_lead_id
    FOR UPDATE;

    IF NOT FOUND THEN
        RAISE EXCEPTION 'Contact not found';
    END IF;

    IF v_contact.is_primary IS NOT TRUE
       OR v_contact.verification_status
          IS DISTINCT FROM 'RECEIVING'
       OR COALESCE(
           lower(v_contact.verification_details), ''
       ) NOT IN ('verified', 'smtp validated')
       OR v_contact.consent_status
          IS DISTINCT FROM 'opted_in'
       OR lower(split_part(v_contact.email, '@', 2))
          IS DISTINCT FROM lower(v_lead.domain)
    THEN
        RAISE EXCEPTION 'Contact is not eligible';
    END IF;

    IF (
        SELECT count(*)
        FROM email_outreach.contacts
        WHERE lead_id = p_lead_id
          AND is_primary = true
    ) <> 1 THEN
        RAISE EXCEPTION 'Exactly one primary contact required';
    END IF;

    IF NOT email_outreach.has_active_email_consent(
        v_contact.id,
        v_contact.email
    ) THEN
        RAISE EXCEPTION 'Active consent evidence required';
    END IF;

    IF EXISTS (
        SELECT 1
        FROM email_outreach.suppressions
        WHERE email = v_contact.email
    ) THEN
        RAISE EXCEPTION 'Contact is suppressed';
    END IF;

    UPDATE email_outreach.leads
    SET
        approved_for_outreach = true,
        status = 'approved',
        updated_at = now()
    WHERE id = p_lead_id;

    INSERT INTO email_outreach.lead_approvals (
        lead_id,
        contact_id,
        reviewed_by,
        review_notes
    )
    VALUES (
        p_lead_id,
        p_contact_id,
        trim(p_reviewer),
        trim(p_notes)
    );

    RETURN jsonb_build_object(
        'status', 'success',
        'lead_id', p_lead_id,
        'contact_id', p_contact_id,
        'approved_for_outreach', true,
        'sending_enabled', false
    );

END;
$function$;

CREATE OR REPLACE FUNCTION email_outreach.review_content(p_review_id uuid, p_decision text, p_reviewer text, p_notes text, p_expected_opening text)
 RETURNS jsonb
 LANGUAGE plpgsql
 SET search_path TO ''
AS $function$
DECLARE
    v_review record;
BEGIN
    IF p_decision IS NULL
       OR p_decision NOT IN ('approved', 'rejected')
    THEN
        RAISE EXCEPTION 'Invalid review decision';
    END IF;

    IF COALESCE(trim(p_reviewer), '') = ''
       OR COALESCE(trim(p_notes), '') = ''
    THEN
        RAISE EXCEPTION
            'Reviewer and review notes are required';
    END IF;

    SELECT *
    INTO v_review
    FROM email_outreach.content_reviews
    WHERE id = p_review_id
    FOR UPDATE;

    IF NOT FOUND THEN
        RAISE EXCEPTION 'Review not found';
    END IF;

    IF v_review.review_status <> 'pending_review'
       OR v_review.import_status <> 'not_imported'
    THEN
        RAISE EXCEPTION 'Review already processed';
    END IF;

    IF v_review.personalized_opening
       IS DISTINCT FROM p_expected_opening
    THEN
        RAISE EXCEPTION 'Review content has changed';
    END IF;

    IF p_decision = 'approved' AND NOT EXISTS (
        SELECT 1
        FROM email_outreach.contacts c
        JOIN email_outreach.leads l
            ON l.id = c.lead_id
        WHERE c.id = v_review.contact_id
          AND c.email = v_review.email
          AND lower(l.domain) = v_review.domain
          AND l.business_name = v_review.business_name
          AND l.approved_for_outreach = true
          AND l.status = 'approved'
          AND l.lead_score >= 60
          AND c.is_primary = true
          AND c.consent_status = 'opted_in'
         AND email_outreach.has_active_email_consent(
             c.id, c.email
         )
          AND c.verification_status = 'RECEIVING'
          AND lower(c.verification_details)
              IN ('smtp validated', 'verified')
          AND NOT EXISTS (
              SELECT 1
              FROM email_outreach.suppressions s
              WHERE s.email = c.email
          )
    ) THEN
        RAISE EXCEPTION 'Contact is no longer eligible';
    END IF;

    UPDATE email_outreach.content_reviews
    SET
        review_status = p_decision,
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
BEGIN
    IF nullif(btrim(payload->>'google_place_id'), '') IS NULL
       OR nullif(btrim(payload->>'business_name'), '') IS NULL
    THEN
        RAISE EXCEPTION 'Missing required business information';
    END IF;

    INSERT INTO email_outreach.leads (
        google_place_id,
        business_name,
        business_category,
        website,
        domain,
        phone,
        address,
        city,
        state,
        country,
        rating,
        review_count,
        has_online_booking,
        source,
        language,
        lead_score,
        ai_analysis,
        personalized_pitch,
        status,
        approved_for_outreach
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
            WHEN payload->>'status' IN (
                'low_priority',
                'no_eligible_contact',
                'pending_review',
                'qualification_error'
            )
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
        SELECT value
        FROM jsonb_array_elements(
            COALESCE(payload->'contacts', '[]'::jsonb)
        )
    LOOP
        contact_email := lower(
            btrim(contact->>'email')
        );

        IF contact_email IS NULL
           OR contact_email !~ '^[^[:space:]@]+@[^[:space:]@]+\.[^[:space:]@]+$'
        THEN
            CONTINUE;
        END IF;

        INSERT INTO email_outreach.contacts (
            lead_id,
            email,
            full_name,
            job_title,
            source,
            verification_status,
            verification_details,
            verified_at,
            is_primary
        )
        VALUES (
            new_lead_id,
            contact_email,
            contact->>'full_name',
            contact->>'job_title',
            contact->>'source',
            COALESCE(
                contact->>'verification_status',
                'UNKNOWN'
            ),
            contact->>'verification_details',
            now(),
            COALESCE(
                contact_email = lower(payload->>'selected_email')
                AND contact->>'verification_status' = 'RECEIVING'
                AND lower(contact->>'verification_details')
                    IN ('smtp validated', 'verified')
                AND NOT EXISTS (
                    SELECT 1
                    FROM email_outreach.suppressions s
                    WHERE s.email = contact_email
                ),
                false
            )
        )
        ON CONFLICT (email) DO NOTHING;

        GET DIAGNOSTICS affected = ROW_COUNT;
        contacts_saved := contacts_saved + affected;
    END LOOP;

    RETURN jsonb_build_object(
        'status', 'success',
        'lead_id', new_lead_id,
        'business_name', payload->>'business_name',
        'contacts_saved', contacts_saved,
        'approved_for_outreach', false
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
        'leads', COALESCE(
            jsonb_agg(to_jsonb(eligible)),
            '[]'::jsonb
        )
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
            c.consent_status

        FROM email_outreach.leads l

        JOIN email_outreach.contacts c
            ON c.lead_id = l.id

        WHERE l.approved_for_outreach = true
          AND l.status = 'approved'
          AND l.lead_score >= 60
          AND c.is_primary = true
          AND c.verification_status = 'RECEIVING'
          AND lower(c.verification_details)
              IN ('smtp validated', 'verified')
          AND c.consent_status = 'opted_in'
         AND email_outreach.has_active_email_consent(
             c.id, c.email
         )
          AND lower(split_part(c.email, '@', 2))
              = lower(l.domain)

          AND NOT EXISTS (
              SELECT 1
              FROM email_outreach.suppressions s
              WHERE s.email = c.email
          )

          AND NOT EXISTS (
              SELECT 1
              FROM email_outreach.content_reviews r
              WHERE r.campaign_id =
                  '3ca4788a-d636-477d-af93-c67ae4425700'::uuid
                AND (
                    r.contact_id = c.id
                    OR r.email = lower(trim(c.email))
                    OR r.domain = lower(l.domain)
                )
          )

        ORDER BY lower(l.domain),
                 l.lead_score DESC,
                 l.id,
                 c.id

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
    v_campaign_id uuid :=
        '3ca4788a-d636-477d-af93-c67ae4425700';

    v_contact record;
    v_opening text;
    v_word_count integer;
    v_review_id uuid;

BEGIN
    IF payload IS NULL
       OR jsonb_typeof(payload) <> 'object'
    THEN
        RAISE EXCEPTION 'Invalid payload';
    END IF;

    IF payload->>'test_mode' IS DISTINCT FROM 'false'
       OR payload->>'content_validated' IS DISTINCT FROM 'true'
       OR payload->>'content_approved' IS DISTINCT FROM 'false'
       OR payload->>'sending_enabled' IS DISTINCT FROM 'false'
       OR payload->>'requires_manual_review' IS DISTINCT FROM 'true'
       OR payload->>'ready_for_import' IS DISTINCT FROM 'false'
    THEN
        RAISE EXCEPTION 'Content safety checks failed';
    END IF;

    IF payload->>'campaign_id'
       IS DISTINCT FROM v_campaign_id::text
    THEN
        RAISE EXCEPTION 'Invalid campaign';
    END IF;

    v_contact_id := (payload->>'contact_id')::uuid;

    v_opening := trim(
        COALESCE(payload->>'personalizedOpening', '')
    );

    IF length(v_opening) = 0
       OR length(v_opening) > 1000
    THEN
        RAISE EXCEPTION 'Invalid personalized opening';
    END IF;

    v_word_count := cardinality(
        regexp_split_to_array(v_opening, '\s+')
    );

    IF v_word_count NOT BETWEEN 1 AND 40 THEN
        RAISE EXCEPTION 'Invalid word count';
    END IF;

    IF v_opening ~* 'https?://|www\.|[<>]|\{\{|\}\}'
       OR v_opening ~ E'[\\r\\n]'
    THEN
        RAISE EXCEPTION 'Disallowed content';
    END IF;

    IF jsonb_typeof(payload->'evidence_used')
           IS DISTINCT FROM 'array'
       OR jsonb_typeof(payload->'validation_warnings')
           IS DISTINCT FROM 'array'
    THEN
        RAISE EXCEPTION 'Invalid validation metadata';
    END IF;

    IF jsonb_array_length(payload->'evidence_used') = 0 THEN
        RAISE EXCEPTION 'Missing supporting evidence';
    END IF;

    SELECT
        c.id AS contact_id,
        c.email,
        l.business_name,
        lower(l.domain) AS domain
    INTO v_contact
    FROM email_outreach.contacts c
    JOIN email_outreach.leads l
        ON l.id = c.lead_id

    WHERE c.id = v_contact_id
      AND l.approved_for_outreach = true
      AND l.status = 'approved'
      AND l.lead_score >= 60
      AND c.is_primary = true
      AND c.consent_status = 'opted_in'
         AND email_outreach.has_active_email_consent(
             c.id, c.email
         )
      AND c.verification_status = 'RECEIVING'
      AND lower(c.verification_details)
          IN ('smtp validated', 'verified')
      AND lower(split_part(c.email, '@', 2))
          = lower(l.domain)
      AND NOT EXISTS (
          SELECT 1
          FROM email_outreach.suppressions s
          WHERE s.email = c.email
      );

    IF NOT FOUND THEN
        RAISE EXCEPTION 'Contact is not eligible';
    END IF;

    INSERT INTO email_outreach.content_reviews (
        contact_id,
        campaign_id,
        business_name,
        email,
        domain,
        personalized_opening,
        evidence_used,
        validation_warnings,
        word_count
    )
    VALUES (
        v_contact.contact_id,
        v_campaign_id,
        v_contact.business_name,
        lower(trim(v_contact.email)),
        v_contact.domain,
        v_opening,
        payload->'evidence_used',
        payload->'validation_warnings',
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

    RETURN jsonb_build_object(
        'status', 'success',
        'review_id', v_review_id,
        'contact_id', v_contact_id,
        'review_status', 'pending_review',
        'content_approved', false,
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
        'leads', COALESCE(
            jsonb_agg(to_jsonb(eligible)),
            '[]'::jsonb
        )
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
            true AS consent_evidence_valid,
            false AS sending_enabled

        FROM email_outreach.content_reviews r

        JOIN email_outreach.contacts c
            ON c.id = r.contact_id

        JOIN email_outreach.leads l
            ON l.id = c.lead_id

        WHERE r.campaign_id =
            '3ca4788a-d636-477d-af93-c67ae4425700'::uuid

          AND r.review_status = 'approved'
          AND r.reviewed_at IS NOT NULL
          AND r.reviewed_by IS NOT NULL
          AND r.import_status = 'not_imported'
          AND r.instantly_lead_id IS NULL

          AND l.approved_for_outreach = true
          AND l.status = 'approved'
          AND l.lead_score >= 60

          AND c.is_primary = true
          AND c.email = r.email
          AND lower(l.domain) = r.domain
          AND l.business_name = r.business_name

          AND c.verification_status = 'RECEIVING'
          AND lower(c.verification_details)
              IN ('smtp validated', 'verified')

          AND c.consent_status = 'opted_in'

          AND email_outreach.has_active_email_consent(
              c.id, c.email
          )

          AND NOT EXISTS (
              SELECT 1
              FROM email_outreach.suppressions s
              WHERE s.email = c.email
          )

        ORDER BY r.reviewed_at ASC, r.id

        LIMIT 5
    ) eligible;
$function$;

CREATE OR REPLACE FUNCTION public.plw_outreach_reserve_import(p_review_id uuid)
 RETURNS jsonb
 LANGUAGE plpgsql
 SET search_path TO ''
AS $function$
DECLARE
    v_reservation_id uuid := gen_random_uuid();
    v_review record;

BEGIN

    UPDATE email_outreach.content_reviews r
    SET
        import_status = 'importing',
        import_reservation_id = v_reservation_id,
        import_reserved_at = now(),
        updated_at = now()

    WHERE r.id = p_review_id

      AND r.campaign_id =
        '3ca4788a-d636-477d-af93-c67ae4425700'::uuid

      AND r.review_status = 'approved'
      AND r.import_status = 'not_imported'
      AND r.instantly_lead_id IS NULL
      AND r.import_reservation_id IS NULL

      AND EXISTS (
          SELECT 1
          FROM email_outreach.contacts c
          JOIN email_outreach.leads l
              ON l.id = c.lead_id

          WHERE c.id = r.contact_id
            AND c.email = r.email
            AND lower(l.domain) = r.domain
            AND l.business_name = r.business_name

            AND l.approved_for_outreach = true
            AND l.status = 'approved'
            AND l.lead_score >= 60

            AND c.is_primary = true
            AND c.verification_status = 'RECEIVING'
            AND lower(c.verification_details)
                IN ('smtp validated', 'verified')

            AND c.consent_status = 'opted_in'

            AND email_outreach.has_active_email_consent(
                c.id, c.email
            )

            AND NOT EXISTS (
                SELECT 1
                FROM email_outreach.suppressions s
                WHERE s.email = c.email
            )
      )

    RETURNING
        r.id,
        r.contact_id,
        r.campaign_id,
        r.email,
        r.domain,
        r.business_name,
        r.personalized_opening
    INTO v_review;

    IF NOT FOUND THEN
        RETURN jsonb_build_object(
            'status', 'not_reserved',
            'review_id', p_review_id,
            'import_reserved', false,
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
        'email', v_review.email,
        'domain', v_review.domain,
        'business_name', v_review.business_name,
        'personalizedOpening',
            v_review.personalized_opening,
        'import_status', 'importing',
        'import_reserved', true,
        'ready_for_import', false,
        'sending_enabled', false
    );

END;
$function$;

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
        r.import_reserved_at

    INTO v_review

    FROM email_outreach.content_reviews r

    JOIN email_outreach.contacts c
        ON c.id = r.contact_id

    JOIN email_outreach.leads l
        ON l.id = c.lead_id

    WHERE r.id = p_review_id

      AND r.import_reservation_id = p_reservation_id

      AND r.campaign_id =
        '3ca4788a-d636-477d-af93-c67ae4425700'::uuid

      AND r.review_status = 'approved'
      AND r.reviewed_by IS NOT NULL
      AND r.reviewed_at IS NOT NULL

      AND r.import_status = 'importing'
      AND r.instantly_lead_id IS NULL

      AND r.import_reserved_at
          >= now() - interval '10 minutes'

      AND r.import_reserved_at <= now()

      AND l.approved_for_outreach = true
      AND l.status = 'approved'
      AND l.lead_score >= 60

      AND c.is_primary = true
      AND c.email = r.email
      AND lower(l.domain) = r.domain
      AND l.business_name = r.business_name

      AND c.verification_status = 'RECEIVING'

      AND lower(c.verification_details)
          IN ('smtp validated', 'verified')

      AND c.consent_status = 'opted_in'

      AND email_outreach.has_active_email_consent(
          c.id, c.email
      )

      AND NOT EXISTS (
          SELECT 1
          FROM email_outreach.suppressions s
          WHERE s.email = c.email
      );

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
        'email', v_review.email,
        'domain', v_review.domain,
        'business_name', v_review.business_name,
        'personalizedOpening',
            v_review.personalized_opening,
        'reservation_validated', true,
        'final_eligibility_validated', true,
        'ready_for_import', false,
        'sending_enabled', false
    );

END;
$function$;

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
      jsonb_build_object('key', 'active_consent', 'ok',
        COALESCE((SELECT consent_status = 'opted_in' AND email_outreach.has_active_email_consent(id, email) FROM p), false)),
      jsonb_build_object('key', 'not_suppressed', 'ok',
        COALESCE((SELECT NOT EXISTS (SELECT 1 FROM email_outreach.suppressions s WHERE s.email = p.email) FROM p), false)),
      jsonb_build_object('key', 'not_internal_test', 'ok',
        COALESCE((SELECT NOT email_outreach.is_internal_test_lead(source, business_name, domain) FROM l), false))
    )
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
      SELECT x.* FROM email_outreach.contacts x JOIN l ON l.id = x.lead_id
      WHERE NOT email_outreach.is_internal_test_email(x.email)
    ),
    r AS (
      SELECT x.* FROM email_outreach.content_reviews x JOIN c ON c.id = x.contact_id
      WHERE x.business_name IS DISTINCT FROM 'PLW Internal Test'
    ),
    s AS (
      SELECT * FROM email_outreach.suppressions x
      WHERE NOT email_outreach.is_internal_test_suppression(x.email, x.source)
    )
    SELECT jsonb_build_object(
      'businesses', (SELECT count(*) FROM l),
      'contacts', (SELECT count(*) FROM c),
      'verified_contacts', (SELECT count(*) FROM c WHERE c.verification_status = 'RECEIVING'
        AND lower(COALESCE(c.verification_details, '')) IN ('verified', 'smtp validated')),
      'leads_pending_review', (SELECT count(*) FROM l WHERE l.status = 'pending_review'),
      'contacts_with_active_consent', (SELECT count(*) FROM c
        WHERE email_outreach.has_active_email_consent(c.id, c.email)),
      'approved_leads', (SELECT count(*) FROM l WHERE l.approved_for_outreach),
      'content_pending', (SELECT count(*) FROM r WHERE r.review_status = 'pending_review'),
      'content_approved', (SELECT count(*) FROM r WHERE r.review_status = 'approved'),
      'content_rejected', (SELECT count(*) FROM r WHERE r.review_status = 'rejected'),
      'awaiting_import', (SELECT count(*) FROM r WHERE r.review_status = 'approved' AND r.import_status = 'not_imported'),
      'importing', (SELECT count(*) FROM r WHERE r.import_status = 'importing'),
      'imported', (SELECT count(*) FROM r WHERE r.import_status = 'imported'),
      'import_failed', (SELECT count(*) FROM r WHERE r.import_status = 'import_failed'),
      'needs_reconciliation', (SELECT count(*) FROM r WHERE r.import_status = 'import_failed'
        OR (r.import_status = 'importing' AND r.import_reserved_at < now() - interval '10 minutes')),
      'suppressed', (SELECT count(*) FROM s),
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
             (SELECT max(e.recorded_at) FROM email_outreach.consent_evidence e WHERE e.contact_id = c.id) AS last_evidence_at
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
        'business_name', business_name, 'city', city, 'state', state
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
     OR (p_import_view IS NOT NULL AND p_import_view NOT IN ('awaiting', 'reserved', 'imported', 'failed', 'reconciliation'))
  THEN
    RAISE EXCEPTION 'invalid_request' USING ERRCODE = '22023';
  END IF;

  RETURN (
    WITH prod AS (
      SELECT r.*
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

DROP FUNCTION email_outreach.auto_validate_review(uuid);
DROP FUNCTION email_outreach.auto_qualify_lead(uuid);
DROP FUNCTION email_outreach.content_rule_failures(text, jsonb, jsonb);
DROP FUNCTION email_outreach.active_batch_for(uuid);
DROP FUNCTION email_outreach.phone_eligibility(uuid);
DROP FUNCTION email_outreach.normalize_us_phone(text);
DROP FUNCTION email_outreach.email_basis(uuid);
DROP FUNCTION email_outreach.is_email_eligible(uuid);
DROP FUNCTION email_outreach.email_eligibility(uuid);
DROP FUNCTION email_outreach.policy_default_label(text);
DROP FUNCTION email_outreach.contact_source_class(text, text);
DROP FUNCTION email_outreach.policy_requirements_verified();
DROP FUNCTION email_outreach.policy_key_verified(text);
DROP FUNCTION email_outreach.required_policy_keys();

COMMIT;
