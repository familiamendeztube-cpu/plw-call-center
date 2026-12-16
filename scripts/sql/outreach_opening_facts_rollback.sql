-- Rollback of supabase/migrations/20261218120000_outreach_opening_facts.sql: GET /leads/approved returns
-- personalized_pitch again and no facts, and the content check flags only openings that name PLW (both the
-- 20261216120000 definitions, unchanged). When rolling back several migrations, run this one first.
-- Run only with the owner's approval:
-- npx supabase db query --linked -f scripts/sql/outreach_opening_facts_rollback.sql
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

CREATE OR REPLACE FUNCTION email_outreach.content_rule_failures(p_opening text, p_evidence jsonb, p_warnings jsonb)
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
COMMIT;
