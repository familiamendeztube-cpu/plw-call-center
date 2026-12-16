-- Rollback of supabase/migrations/20261216130000_outreach_reply_optout.sql (reply opt-outs).
-- Run only with the owner's approval: npx supabase db query --linked -f scripts/sql/outreach_reply_optout_rollback.sql
-- Then redeploy the previous plw-outreach-api. Keeps every suppression and opt-out already recorded.
-- Run it BEFORE scripts/sql/outreach_b2b_rollback.sql.
BEGIN;
DROP FUNCTION public.plw_outreach_record_reply_optout(text, uuid, timestamptz);
COMMIT;
