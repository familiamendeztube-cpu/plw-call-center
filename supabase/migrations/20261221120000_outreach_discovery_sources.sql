-- Workflow 01 gets a second lead source, Instantly Local Business Search, next to Outscraper (2026-12-17).
-- - The lead's real source is kept. plw_outreach_store_lead wrote 'outscraper' on every lead whatever the payload
--   said; now it stores the payload's source when it is one of the two discovery sources ('outscraper',
--   'instantly_local_search'), keeps 'outscraper' when the payload names none (the Workflow 01 of 12-17 always sends
--   one), and refuses any other value, so a workflow can never mark a lead as an internal test ('manual_e2e_test') or
--   invent a source. The search that found it (payload.discovery: rotation slot, Instantly business ID) is kept in
--   ai_analysis.discovery.
-- - Duplicates across sources: a business is stored once per Google place ID (unchanged) and now also once per
--   website domain, so the same company found by both sources, or a second branch on the same domain, is a
--   'duplicate' (duplicate_of 'place_id' or 'domain'). Shared hosts (facebook.com, yelp.com, sites.google.com...)
--   never count as a domain match. POST /leads/check also takes the domains, so Workflow 01 drops known businesses
--   before it spends Outscraper credits on their contacts.
-- - Barbershops and spas are never stored (status 'excluded'; owner, 12-17). Workflow 01 filters them first; this is
--   the backstop. A pool and spa (hot tub) service is a home service and is kept.
-- Unchanged: contact storage, verification fields, suppression check, automatic qualification and every other rule.
-- Rollback: scripts/sql/outreach_discovery_sources_rollback.sql.

BEGIN;

-- Website hosts many businesses share: never a sign that two leads are the same business.
CREATE FUNCTION email_outreach.is_shared_web_host(p_domain text)
RETURNS boolean
LANGUAGE sql
IMMUTABLE
SET search_path = ''
AS $$
  SELECT COALESCE(lower(btrim(p_domain)) IN (
    'facebook.com', 'm.facebook.com', 'fb.com', 'instagram.com', 'linkedin.com', 'twitter.com', 'x.com', 'tiktok.com',
    'youtube.com', 'yelp.com', 'm.yelp.com', 'google.com', 'maps.google.com', 'sites.google.com', 'business.google.com',
    'g.page', 'goo.gl', 'business.site', 'linktr.ee', 'nextdoor.com', 'angi.com', 'angieslist.com', 'homeadvisor.com',
    'thumbtack.com', 'bbb.org', 'houzz.com', 'porch.com', 'yellowpages.com', 'mapquest.com', 'wixsite.com',
    'square.site', 'godaddysites.com', 'weebly.com', 'wordpress.com', 'squarespace.com', 'myshopify.com', 'carrd.co'
  ), false)
$$;

-- Barbershops and spas are not PLW customers (owner, 12-17). Spa by category only (a "Pool & Spa" company is a home
-- service); barber by category, or a barbershop by name (Barber is also a surname).
CREATE FUNCTION email_outreach.is_excluded_business(p_category text, p_name text)
RETURNS boolean
LANGUAGE sql
IMMUTABLE
SET search_path = ''
AS $$
  SELECT COALESCE(p_category, '') ~* '\mbarber'
      OR COALESCE(p_name, '') ~* '\mbarber[[:space:]]*shops?\M|\mbarber[ií]a|\mbarbers\M'
      OR (COALESCE(p_category, '') ~* '\m(spas?|medspa)\M'
          AND COALESCE(p_category, '') !~* '\m(pools?|hot[[:space:]]+tubs?|jacuzzis?|swimming)\M')
      OR COALESCE(p_name, '') ~* '\m(day|med|medical|massage)[[:space:]]*spa\M|\mmedspa\M'
$$;

CREATE INDEX outreach_leads_domain_idx ON email_outreach.leads USING btree (lower(domain));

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

-- The duplicate check before Workflow 01 spends credits: known place IDs and, new, known website domains. The domains
-- argument has a default, so a caller that sends only place_ids (plw-outreach-api v18) is answered as before.
DROP FUNCTION public.plw_outreach_check_leads(text[]);

CREATE FUNCTION public.plw_outreach_check_leads(place_ids text[], domains text[] DEFAULT '{}'::text[])
 RETURNS jsonb
 LANGUAGE sql
 STABLE
 SET search_path TO ''
AS $function$
    SELECT jsonb_build_object(
        'status', 'success',
        'existing_place_ids', COALESCE(
            (SELECT jsonb_agg(l.google_place_id) FROM email_outreach.leads l WHERE l.google_place_id = ANY(place_ids)),
            '[]'::jsonb),
        'existing_domains', COALESCE(
            (SELECT jsonb_agg(DISTINCT lower(l.domain)) FROM email_outreach.leads l
             WHERE lower(l.domain) IN (SELECT lower(btrim(d)) FROM unnest(COALESCE(domains, '{}'::text[])) d)
               AND NOT email_outreach.is_shared_web_host(l.domain)),
            '[]'::jsonb)
    );
$function$;

ALTER FUNCTION public.plw_outreach_check_leads(text[], text[]) OWNER TO postgres;
REVOKE ALL ON FUNCTION public.plw_outreach_check_leads(text[], text[]) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.plw_outreach_check_leads(text[], text[]) TO service_role;

-- The n8n functions run as service_role and read these two rules; no other API role can.
ALTER FUNCTION email_outreach.is_shared_web_host(text) OWNER TO postgres;
ALTER FUNCTION email_outreach.is_excluded_business(text, text) OWNER TO postgres;
REVOKE ALL ON FUNCTION email_outreach.is_shared_web_host(text) FROM PUBLIC, anon, authenticated, service_role;
REVOKE ALL ON FUNCTION email_outreach.is_excluded_business(text, text) FROM PUBLIC, anon, authenticated, service_role;
GRANT EXECUTE ON FUNCTION email_outreach.is_shared_web_host(text) TO service_role;
GRANT EXECUTE ON FUNCTION email_outreach.is_excluded_business(text, text) TO service_role;

COMMIT;
