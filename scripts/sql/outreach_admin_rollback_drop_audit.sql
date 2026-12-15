-- Optional second step after outreach_admin_rollback.sql: also delete the Outreach Manager audit
-- history. Only if the owner decides the history is not needed; it cannot be recovered afterwards.
-- After this the outreach schema is exactly as before 20261214120100 (scripts/lib/outreachRollback.test.mjs).
BEGIN;

DROP TABLE email_outreach.admin_events;
DROP FUNCTION email_outreach.admin_events_append_only();

COMMIT;
