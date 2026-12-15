-- Rollback of supabase/migrations/20261214120100_outreach_manager_admin.sql (Outreach Manager).
-- Run only with the owner's approval: npx supabase db query --linked -f scripts/sql/outreach_admin_rollback.sql
--
-- Removes every function that migration added, so the Outreach Manager screen and the
-- outreach-admin edge function stop working at once. Keeps email_outreach.admin_events (the audit
-- history, readable by postgres only); outreach_admin_rollback_drop_audit.sql removes it too.
-- Touches nothing that existed before the migration: the n8n tables, functions, grants, policies
-- and every suppression stay exactly as they are (scripts/lib/outreachRollback.test.mjs).
-- One transaction: either everything is removed or nothing is. No IF EXISTS, so a surprise stops it.
-- If 20261216120000 (B2B eligibility) is deployed, run scripts/sql/outreach_b2b_rollback.sql first:
-- this file does not drop its seven wrappers or restore the n8n functions it changed.
BEGIN;

-- The one exception: 20261215120000 (reservation recovery) may or may not be deployed yet.
DROP FUNCTION IF EXISTS public.plw_outreach_admin_mark_for_reconciliation(uuid, uuid, text, text, boolean);
DROP FUNCTION public.plw_outreach_admin_overview();
DROP FUNCTION public.plw_outreach_admin_list_leads(text, text, text, text, integer, integer);
DROP FUNCTION public.plw_outreach_admin_lead_detail(uuid);
DROP FUNCTION public.plw_outreach_admin_list_contacts(text, text, integer, integer);
DROP FUNCTION public.plw_outreach_admin_list_content(text, text, integer, integer);
DROP FUNCTION public.plw_outreach_admin_get_review(uuid);
DROP FUNCTION public.plw_outreach_admin_list_suppressions(text, integer, integer);
DROP FUNCTION public.plw_outreach_admin_audit(text, integer);
DROP FUNCTION public.plw_outreach_admin_approve_lead(uuid, uuid, text);
DROP FUNCTION public.plw_outreach_admin_record_consent(uuid, text, text, text, timestamptz);
DROP FUNCTION public.plw_outreach_admin_revoke_consent(uuid, text);
DROP FUNCTION public.plw_outreach_admin_review_content(uuid, text, text, text, boolean, boolean, boolean);
DROP FUNCTION public.plw_outreach_admin_reconcile_import(uuid, text, text, uuid, text, uuid, text);

DROP FUNCTION email_outreach.review_json(email_outreach.content_reviews);
DROP FUNCTION email_outreach.lead_eligibility(uuid);
DROP FUNCTION email_outreach.admin_reject(text, text, uuid, text, jsonb);
DROP FUNCTION email_outreach.admin_record(text, text, uuid, text, jsonb);
DROP FUNCTION email_outreach.admin_reason(text);
DROP FUNCTION email_outreach.admin_actor();
DROP FUNCTION email_outreach.is_internal_test_suppression(text, text);
DROP FUNCTION email_outreach.is_internal_test_email(text);
DROP FUNCTION email_outreach.is_internal_test_lead(text, text, text);

COMMIT;
