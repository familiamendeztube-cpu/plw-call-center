-- Rollback of supabase/migrations/20261217120000_outreach_email_funnel.sql (the email-first funnel).
-- Run only with the owner's approval: npx supabase db query --linked -f scripts/sql/outreach_funnel_rollback.sql
-- Then redeploy the previous outreach-admin and plw-outreach-api, and remove the POST /replies step from Workflow 07.
-- Keeps the stored replies and funnel decisions, and every callback already given to Alejandro (his customers,
-- notes and callbacks are call-center records). Run it BEFORE scripts/sql/outreach_reply_optout_rollback.sql.
BEGIN;
DROP FUNCTION public.plw_outreach_admin_create_callback(uuid, timestamptz, text, text);
DROP FUNCTION public.plw_outreach_admin_set_funnel_stage(uuid, text, text);
DROP FUNCTION public.plw_outreach_admin_list_funnel(text, integer, integer);
DROP FUNCTION public.plw_outreach_record_reply(text, uuid, timestamptz, text, text, text, text);
DROP FUNCTION email_outreach.call_eligibility(uuid, text);
DROP FUNCTION email_outreach.emailed_by_engine(uuid);
DROP FUNCTION email_outreach.funnel_stage(uuid);
COMMIT;
