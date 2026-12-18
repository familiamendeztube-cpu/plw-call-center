-- Outreach runs of 25 (owner decision 2026-12-18: at least 30 approved leads an hour and 100 emails a day).
-- Every step after a lead is approved moved at most 5 a run, once an hour (Workflow 02 at :25, the automatic
-- batch at :35, Workflow 03 at :45): 120 a day at best, and leads approved in a burst waited for hours. Now 25:
--   - public.plw_outreach_get_approved_leads(): the queue Workflow 02 writes openings for, LIMIT 5 -> 25.
--   - public.plw_outreach_get_approved_content(): the openings Workflow 03 imports, LIMIT 5 -> 25.
--   - email_outreach.auto_authorize_batch(): up to 25 openings a batch (was 5).
-- Nothing else changes: the same eligibility checks, one active batch at a time, 50-minute batches, and the Instantly
-- campaign's own limits (100 emails a day, 100 new leads a day) still decide what is sent.
-- Owners and grants are kept (CREATE OR REPLACE). Rollback: scripts/sql/outreach_runs_of_25_rollback.sql.

BEGIN;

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
            -- Absent keys are left out, so the model never sees an empty or invented field.
            jsonb_strip_nulls(jsonb_build_object(
                'google_rating', l.rating,
                'google_review_count', l.review_count,
                'online_booking', l.has_online_booking,
                'industry', l.ai_analysis #> ARRAY['company_details', 'industry'],
                'languages_offered', left(l.ai_analysis #>> ARRAY['service_options', 'Language assistance'], 200),
                'opening_hours', l.ai_analysis -> 'working_hours',
                'website_title', left(l.ai_analysis #>> ARRAY['site_data', 'title'], 200),
                'website_description', left(l.ai_analysis #>> ARRAY['site_data', 'description'], 400)
            )) AS facts,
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
        LIMIT 25
    ) eligible;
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
        LIMIT 25
    ) eligible;
$function$;

CREATE OR REPLACE FUNCTION email_outreach.auto_authorize_batch()
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  v_actor constant text := 'system:auto_batch';
  v_campaign constant uuid := '3ca4788a-d636-477d-af93-c67ae4425700';
  v_max constant integer := 25;
  v_minutes constant integer := 50;
  v_ids uuid[];
  v_batch email_outreach.import_batches%ROWTYPE;
BEGIN
  -- Same lock as an administrator's batch, so "one active batch" holds under concurrency.
  PERFORM pg_advisory_xact_lock(hashtext('email_outreach.import_batches'));
  IF EXISTS (SELECT 1 FROM email_outreach.import_batches WHERE revoked_at IS NULL AND expires_at > now()) THEN
    RETURN jsonb_build_object('status', 'skipped', 'reason', 'active_batch_exists', 'sending_enabled', false);
  END IF;

  SELECT array_agg(x.id ORDER BY x.id) INTO v_ids
  FROM (
    SELECT r.id
    FROM email_outreach.content_reviews r
    JOIN email_outreach.contacts c ON c.id = r.contact_id
    JOIN email_outreach.leads l ON l.id = c.lead_id
    WHERE r.campaign_id = v_campaign
      AND r.review_status = 'approved'
      AND r.import_status = 'not_imported'
      AND r.instantly_lead_id IS NULL
      AND r.import_reservation_id IS NULL
      AND c.email = r.email
      AND lower(l.domain) = r.domain
      AND l.business_name = r.business_name
      AND email_outreach.is_email_eligible(c.id)
    ORDER BY COALESCE(r.reviewed_at, r.created_at), r.id
    LIMIT v_max
    FOR UPDATE OF r
  ) x;

  IF v_ids IS NULL THEN
    RETURN jsonb_build_object('status', 'skipped', 'reason', 'no_authorizable_openings', 'sending_enabled', false);
  END IF;

  INSERT INTO email_outreach.import_batches (campaign_id, created_by, expires_at, notes)
  VALUES (v_campaign, v_actor, now() + make_interval(mins => v_minutes),
          'Automatic hourly batch (owner decision 2026-12-18): approved, email-eligible openings only.')
  RETURNING * INTO v_batch;
  INSERT INTO email_outreach.import_batch_items (batch_id, review_id)
  SELECT v_batch.id, unnest(v_ids);

  PERFORM email_outreach.admin_record(v_actor, 'batch.create', v_batch.id, 'success',
    jsonb_build_object('review_ids', to_jsonb(v_ids), 'items', cardinality(v_ids),
                       'expires_at', v_batch.expires_at, 'automatic', true));
  RETURN jsonb_build_object('status', 'success', 'batch_id', v_batch.id, 'items', cardinality(v_ids),
    'expires_at', v_batch.expires_at, 'sending_enabled', false);
END;
$$;

COMMIT;
