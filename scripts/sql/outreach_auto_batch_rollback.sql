-- Rollback of 20261222120000_outreach_auto_batch: stops the automatic approval of flagged openings and the
-- automatic hourly batch, and removes their functions. Keeps every batch, batch item, review decision and audit
-- row (they are append-only or history). Flagged openings wait for a person again, and batches are created only
-- by an administrator in Imports. Run it first, before any other outreach rollback.
BEGIN;

DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM cron.job WHERE jobname = 'plw-outreach-auto-approve') THEN
    PERFORM cron.unschedule('plw-outreach-auto-approve');
  END IF;
  IF EXISTS (SELECT 1 FROM cron.job WHERE jobname = 'plw-outreach-auto-batch') THEN
    PERFORM cron.unschedule('plw-outreach-auto-batch');
  END IF;
END;
$$;

DROP FUNCTION IF EXISTS email_outreach.auto_authorize_batch();
DROP FUNCTION IF EXISTS email_outreach.auto_approve_flagged();

COMMIT;
