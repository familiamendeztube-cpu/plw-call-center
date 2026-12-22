-- Rollback of 20261226120000_outreach_no_catch_all: catch-all addresses on the business's own domain are accepted
-- again (the definition from 20261223120000). Owner and grants are kept; no record is touched.

BEGIN;

CREATE OR REPLACE FUNCTION email_outreach.contact_mail_route(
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

COMMIT;
