-- Rollback of 20261224120000_outreach_free_mail_openings: content_reviews again requires the address's domain to be the
-- business domain. Openings already saved for a free-mail address are kept: if any exist, the check is added NOT VALID
-- (it applies to new rows only). Run it first, before outreach_wider_email_rule_rollback.sql.
BEGIN;

ALTER TABLE email_outreach.content_reviews DROP CONSTRAINT content_reviews_check;
DO $$
BEGIN
  ALTER TABLE email_outreach.content_reviews ADD CONSTRAINT content_reviews_check CHECK (split_part(email, '@', 2) = domain);
EXCEPTION WHEN check_violation THEN
  ALTER TABLE email_outreach.content_reviews ADD CONSTRAINT content_reviews_check CHECK (split_part(email, '@', 2) = domain) NOT VALID;
END;
$$;

REVOKE EXECUTE ON FUNCTION email_outreach.is_free_mail_domain(text) FROM service_role;

COMMIT;
