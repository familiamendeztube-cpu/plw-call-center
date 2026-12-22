/*
  # Outreach: no catch-all addresses (owner decision, 2026-12-22)

  Instantly paused the campaign on 2026-12-22 for too many bounces: 14 of the first 220 emails bounced (6.4%). By
  what our verifier had said: 5 of the 16 catch-all addresses emailed bounced (31%), against 6 SMTP-validated,
  2 website-listed free-mail and 1 role address. A catch-all server accepts every address, so the verifier cannot
  tell a real mailbox from a missing one. The owner chose to stop emailing them.

  email_outreach.contact_mail_route (migration 20261223120000) now refuses an address on the business's own domain
  when the verifier's detail says catch-all ("Catch All", "catch-all", "catch_all"...). Everything that uses the rule
  follows: plw_outreach_store_lead (primary contact), approve_lead, email_eligibility (every gate from the lead queue to
  the final check before Instantly, so catch-all openings already approved are no longer imported) and
  lead_eligibility. Workflow 01's Merge Lead Data applies the same rule (n8n/01-merge-lead-data.js). Role addresses,
  SMTP-validated addresses and website-listed free-mail addresses are unchanged.

  Rollback: scripts/sql/outreach_no_catch_all_rollback.sql (run it first, before any other outreach rollback).
*/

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
      THEN CASE WHEN upper(btrim(COALESCE(p_status, ''))) = 'RECEIVING'
                 AND COALESCE(p_details, '') !~* 'catch[^a-z]*all' THEN 'business_domain' END
    WHEN email_outreach.is_free_mail_domain(split_part(btrim(p_email), '@', 2))
         AND email_outreach.contact_source_class(p_source, p_domain) = 'business_website'
      THEN 'website_free_mail'
  END
$$;

COMMIT;
