/*
  # Outreach: no hand steps between discovery and Instantly (owner decisions, 2026-12-18)

  The owner asked for the email pipeline to run with nobody at the screen. Lead qualification (Workflow 01)
  and the approval of openings that pass every content rule (Workflow 02) were already automatic. Two hand
  steps were left, and this migration automates both:

  A. **AI content → Approve** for flagged openings. The owner chose to send every flagged opening as written
     (insufficient facts, a fact or number not in the stored facts, a workflow warning, length, wording).
     pg_cron at :33 approves each pending opening through email_outreach.review_content, the same call an
     administrator's approval makes, as reviewer 'system:auto_approve_all'. That call still refuses an opening
     whose contact is no longer email-eligible (suppressed, opted out, unverified, unqualified) or whose text
     changed; a refused opening stays pending and is tried again the next hour. A person's rejection is never
     undone: only pending openings are touched. Audited as content.review.

  B. **Imports → Authorize batch**. Workflow 03 imports only openings in an active batch, and without one every
     hourly run ended at *Authorize Batch Import* with no items. A system batch is created every hour by pg_cron
     at :35, between Workflow 02 (:25) and Workflow 03 (:45):

  - Only when no batch is active. An administrator's batch always wins; nothing is revoked or replaced.
  - At most 5 openings (Workflow 03's per-run cap), oldest first. Each passes exactly the checks
    plw_outreach_admin_create_import_batch applies: the production campaign, approved, not imported, no
    Instantly lead, no reservation, the email, domain and business name still match the lead, and
    email_outreach.is_email_eligible (suppressions, opt-outs, verification, qualification).
  - Expires after 50 minutes, so each hour starts clean and an unimported opening is picked up again later.
  - created_by 'system:auto_batch', audited as batch.create by 'system:auto_batch'. Nothing to add: the
    audit row is written only when a batch is created.

  Kept as they were: every eligibility check, reservation locking, the final check before Instantly, the
  5-per-run caps, suppressions and opt-outs, rejected openings, reconciliation, and the Instantly campaign
  state (never touched here).

  Stop it:
  - SELECT cron.unschedule('plw-outreach-auto-approve');  flagged openings wait for a person again
  - SELECT cron.unschedule('plw-outreach-auto-batch');    no new automatic batches
  - Imports → Revoke batch                                stops the current one at once
  - Pause the campaign in Instantly                       stops sending
  Rollback: scripts/sql/outreach_auto_batch_rollback.sql
*/

BEGIN;

-- A. Flagged openings ----------------------------------------------------------------------------------

CREATE FUNCTION email_outreach.auto_approve_flagged()
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  v_actor constant text := 'system:auto_approve_all';
  v_campaign constant uuid := '3ca4788a-d636-477d-af93-c67ae4425700';
  v_review record;
  v_approved uuid[] := '{}';
  v_refused uuid[] := '{}';
BEGIN
  FOR v_review IN
    SELECT r.id, r.personalized_opening, r.validation_warnings
    FROM email_outreach.content_reviews r
    WHERE r.campaign_id = v_campaign
      AND r.review_status = 'pending_review'
      AND r.import_status = 'not_imported'
    ORDER BY r.created_at, r.id
    LIMIT 50
  LOOP
    BEGIN
      PERFORM email_outreach.review_content(v_review.id, 'approved', v_actor,
        'Approved automatically (owner decision 2026-12-18): flagged openings are sent as written.',
        v_review.personalized_opening);
      v_approved := array_append(v_approved, v_review.id);
      PERFORM email_outreach.admin_record(v_actor, 'content.review', v_review.id, 'success',
        jsonb_build_object('decision', 'approved', 'automatic', true, 'warnings', v_review.validation_warnings));
    EXCEPTION WHEN raise_exception THEN
      v_refused := array_append(v_refused, v_review.id);
    END;
  END LOOP;
  RETURN jsonb_build_object('status', 'success', 'approved', cardinality(v_approved),
    'still_pending', cardinality(v_refused), 'sending_enabled', false);
END;
$$;

ALTER FUNCTION email_outreach.auto_approve_flagged() OWNER TO postgres;
REVOKE ALL ON FUNCTION email_outreach.auto_approve_flagged() FROM PUBLIC, anon, authenticated, service_role;

-- B. Import batches ------------------------------------------------------------------------------------

CREATE FUNCTION email_outreach.auto_authorize_batch()
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  v_actor constant text := 'system:auto_batch';
  v_campaign constant uuid := '3ca4788a-d636-477d-af93-c67ae4425700';
  v_max constant integer := 5;
  v_minutes constant integer := 50;
  v_ids uuid[];
  v_batch email_outreach.import_batches%ROWTYPE;
BEGIN
  -- Same lock as an administrator's batch, so "one active batch" holds under concurrency.
  PERFORM pg_advisory_xact_lock(hashtext('email_outreach.import_batches'));
  IF EXISTS (SELECT 1 FROM email_outreach.import_batches WHERE revoked_at IS NULL AND expires_at > now()) THEN
    RETURN jsonb_build_object('status', 'skipped', 'reason', 'active_batch_exists', 'sending_enabled', false);
  END IF;

  SELECT array_agg(x.id ORDER BY x.id) INTO v_ids
  FROM (
    SELECT r.id
    FROM email_outreach.content_reviews r
    JOIN email_outreach.contacts c ON c.id = r.contact_id
    JOIN email_outreach.leads l ON l.id = c.lead_id
    WHERE r.campaign_id = v_campaign
      AND r.review_status = 'approved'
      AND r.import_status = 'not_imported'
      AND r.instantly_lead_id IS NULL
      AND r.import_reservation_id IS NULL
      AND c.email = r.email
      AND lower(l.domain) = r.domain
      AND l.business_name = r.business_name
      AND email_outreach.is_email_eligible(c.id)
    ORDER BY COALESCE(r.reviewed_at, r.created_at), r.id
    LIMIT v_max
    FOR UPDATE OF r
  ) x;

  IF v_ids IS NULL THEN
    RETURN jsonb_build_object('status', 'skipped', 'reason', 'no_authorizable_openings', 'sending_enabled', false);
  END IF;

  INSERT INTO email_outreach.import_batches (campaign_id, created_by, expires_at, notes)
  VALUES (v_campaign, v_actor, now() + make_interval(mins => v_minutes),
          'Automatic hourly batch (owner decision 2026-12-18): approved, email-eligible openings only.')
  RETURNING * INTO v_batch;
  INSERT INTO email_outreach.import_batch_items (batch_id, review_id)
  SELECT v_batch.id, unnest(v_ids);

  PERFORM email_outreach.admin_record(v_actor, 'batch.create', v_batch.id, 'success',
    jsonb_build_object('review_ids', to_jsonb(v_ids), 'items', cardinality(v_ids),
                       'expires_at', v_batch.expires_at, 'automatic', true));
  RETURN jsonb_build_object('status', 'success', 'batch_id', v_batch.id, 'items', cardinality(v_ids),
    'expires_at', v_batch.expires_at, 'sending_enabled', false);
END;
$$;

ALTER FUNCTION email_outreach.auto_authorize_batch() OWNER TO postgres;
REVOKE ALL ON FUNCTION email_outreach.auto_authorize_batch() FROM PUBLIC, anon, authenticated, service_role;

-- Every hour: approvals at :33, the batch at :35 (pg_cron runs as postgres). Replaces jobs of the same name.
DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM cron.job WHERE jobname = 'plw-outreach-auto-approve') THEN
    PERFORM cron.unschedule('plw-outreach-auto-approve');
  END IF;
  IF EXISTS (SELECT 1 FROM cron.job WHERE jobname = 'plw-outreach-auto-batch') THEN
    PERFORM cron.unschedule('plw-outreach-auto-batch');
  END IF;
  PERFORM cron.schedule('plw-outreach-auto-approve', '33 * * * *', 'SELECT email_outreach.auto_approve_flagged()');
  PERFORM cron.schedule('plw-outreach-auto-batch', '35 * * * *', 'SELECT email_outreach.auto_authorize_batch()');
END;
$$;

COMMIT;
