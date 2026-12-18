/*
  # Outreach: openings for free-mail addresses (follow-up to 20261223120000, 2026-12-18)

  The wider email rule lets a free-mail address listed on the business's own website (Gmail, AOL...) be emailed, but
  content_reviews still required the address's domain to equal the business domain (content_reviews_check), so
  plw_outreach_store_content failed for such a contact and Workflow 02 could not save an opening. The column `domain`
  stays the business's domain (one opening per business, content_reviews_campaign_id_domain_key); the check now also
  accepts an address at a free mail provider (email_outreach.is_free_mail_domain). A check constraint runs with the
  inserting role's rights, so service_role (the n8n API) may now execute is_free_mail_domain, a fixed list of provider
  domains with no access to data.

  Rollback: scripts/sql/outreach_free_mail_openings_rollback.sql (run it first, before the wider-rule rollback).
*/

BEGIN;

ALTER TABLE email_outreach.content_reviews DROP CONSTRAINT content_reviews_check;
ALTER TABLE email_outreach.content_reviews ADD CONSTRAINT content_reviews_check
  CHECK (split_part(email, '@', 2) = domain OR email_outreach.is_free_mail_domain(split_part(email, '@', 2)));

GRANT EXECUTE ON FUNCTION email_outreach.is_free_mail_domain(text) TO service_role;

COMMIT;
