-- Optional second step after outreach_b2b_rollback.sql: also delete the policy decisions, import batch
-- authorizations and the telephone do-not-call list. Only if the owner decides they are not needed; they
-- cannot be recovered afterwards (the admin_events audit rows about them stay).
-- Afterwards the only difference from 20261215120000 is the widened admin_events_action_check
-- (scripts/lib/outreachRollback.test.mjs).
BEGIN;

DROP TABLE email_outreach.import_batch_items;
DROP TABLE email_outreach.import_batches;
DROP TABLE email_outreach.phone_suppressions;
DROP TABLE email_outreach.policy_checks;
DROP FUNCTION email_outreach.import_batches_guard();
DROP FUNCTION email_outreach.append_only();

COMMIT;
