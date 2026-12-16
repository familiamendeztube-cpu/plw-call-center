-- Optional second step after outreach_funnel_rollback.sql: also delete the stored replies and funnel decisions.
-- Only if the owner decides they are not needed; they cannot be recovered afterwards (the admin_events audit
-- rows about them stay, and Alejandro's customers and callbacks are not touched). Needed before
-- scripts/sql/outreach_b2b_rollback_drop_tables.sql, whose append_only() these tables use.
-- Afterwards the only difference from 20261216130000 is the widened admin_events_action_check
-- (scripts/lib/outreachRollback.test.mjs).
BEGIN;
DROP TABLE email_outreach.funnel_events;
DROP TABLE email_outreach.replies;
COMMIT;
