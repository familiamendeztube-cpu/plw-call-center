-- Rollback of 20261221120000_outreach_discovery_sources (Instantly Local Business Search as a second lead source).
-- Restores plw_outreach_store_lead as 20261216120000 left it (every lead stored as 'outscraper', place-ID duplicates
-- only) and plw_outreach_check_leads as the baseline (place IDs only), and drops the two helpers and the domain index.
-- Keeps every record: leads already stored with source 'instantly_local_search' and their ai_analysis.discovery stay
-- as they are. Run it first, before any other outreach rollback. Then redeploy the previous plw-outreach-api and put
-- the previous Workflow 01 back (a check with domains, or a lead with source 'instantly_local_search', would fail).

BEGIN;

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

DROP FUNCTION public.plw_outreach_check_leads(text[], text[]);

CREATE OR REPLACE FUNCTION public.plw_outreach_check_leads(place_ids text[])
 RETURNS jsonb
 LANGUAGE sql
 STABLE
 SET search_path TO ''
AS $function$
    SELECT jsonb_build_object(
        'status', 'success',
        'existing_place_ids',
        COALESCE(
            jsonb_agg(l.google_place_id),
            '[]'::jsonb
        )
    )
    FROM email_outreach.leads l
    WHERE l.google_place_id = ANY(place_ids);
$function$;

REVOKE ALL ON FUNCTION public.plw_outreach_check_leads(place_ids text[]) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.plw_outreach_check_leads(place_ids text[]) TO service_role;

DROP INDEX email_outreach.outreach_leads_domain_idx;
DROP FUNCTION email_outreach.is_excluded_business(text, text);
DROP FUNCTION email_outreach.is_shared_web_host(text);

COMMIT;
