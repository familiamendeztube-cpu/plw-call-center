-- Openings about the business, not about PLW (12-16 review).
-- Workflow 02 writes each personalized opening from GET /leads/approved. That answer carried only the name, category,
-- city and website, plus personalized_pitch: Workflow 01's AI sales pitch for PLW ("Our 24/7 AI virtual receptionist
-- could..."). With nothing about the business to cite, the one live opening repeated PLW's services and cited PLW's
-- own offering as its evidence. Now the answer carries `facts`: only data stored from the business's own Google
-- listing and website (Workflow 01, Outscraper), and no longer the pitch. Nothing else changes: same leads, same
-- eligibility, same cap of 5, same grants.
-- Also: the automatic content check now sends an opening that describes PLW's services (receptionist, AI, promotional
-- videos, "we"/"our") to a person, as it already did for one that names PLW. It never blocks a person's decision. Rollback: scripts/sql/outreach_opening_facts_rollback.sql.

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
        LIMIT 5
    ) eligible;
$function$;

-- An opening is the business's, so PLW's services, or "we"/"our", need a person (same key as naming PLW).
CREATE OR REPLACE FUNCTION email_outreach.content_rule_failures(p_opening text, p_evidence jsonb, p_warnings jsonb)
RETURNS text[]
LANGUAGE sql
IMMUTABLE
SET search_path = ''
AS $$
  SELECT array_remove(ARRAY[
    CASE WHEN o.t = '' THEN 'empty' END,
    CASE WHEN o.t <> '' AND cardinality(regexp_split_to_array(o.t, '\s+')) > 25 THEN 'too_many_words' END,
    CASE WHEN o.t ~* '(\mPLW\M|professional[[:space:]]+latino|receptionist|virtual[[:space:]]+assistant|answering[[:space:]]+service|chat[[:space:]]?bot|\mAI\M|artificial[[:space:]]+intelligence|promotional[[:space:]]+videos?|\m(we|our)\M)'
      THEN 'repeated_pitch' END,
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

COMMIT;
