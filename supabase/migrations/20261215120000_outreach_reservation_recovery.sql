BEGIN;

ALTER TABLE email_outreach.admin_events
  DROP CONSTRAINT admin_events_action_check,
  ADD CONSTRAINT admin_events_action_check CHECK (action IN (
    'lead.approve', 'consent.record', 'consent.revoke', 'content.review',
    'import.reconcile', 'import.mark_for_reconciliation'
  ));

CREATE FUNCTION public.plw_outreach_admin_mark_for_reconciliation(
  p_review_id uuid,
  p_reservation_id uuid,
  p_execution_id text,
  p_reason text,
  p_execution_stopped boolean
)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  v_actor text := email_outreach.admin_actor();
  v_review email_outreach.content_reviews%ROWTYPE;
  v_now timestamptz;
  v_detail jsonb := jsonb_build_object('reservation_id', p_reservation_id);
BEGIN
  -- Refusals are audited like every other admin write (email_outreach.admin_reject).
  IF p_review_id IS NULL OR p_reservation_id IS NULL
     OR p_execution_id IS NULL OR p_execution_id !~ '^[0-9]{1,40}$'
     OR p_reason IS NULL OR length(btrim(p_reason)) NOT BETWEEN 3 AND 1000
     OR p_execution_stopped IS DISTINCT FROM true
  THEN
    RETURN email_outreach.admin_reject(v_actor, 'import.mark_for_reconciliation', p_review_id,
      'invalid_request', v_detail);
  END IF;

  -- All result and reconciliation writers serialize on this same review row.
  SELECT * INTO v_review FROM email_outreach.content_reviews
  WHERE id = p_review_id FOR UPDATE;
  v_now := clock_timestamp();

  IF NOT FOUND OR v_review.import_reservation_id IS DISTINCT FROM p_reservation_id
     OR v_review.campaign_id <> '3ca4788a-d636-477d-af93-c67ae4425700'::uuid
     OR v_review.review_status <> 'approved'
     OR v_review.import_status <> 'importing'
     OR v_review.instantly_lead_id IS NOT NULL OR v_review.imported_at IS NOT NULL
     OR v_review.import_reserved_at IS NULL
     OR v_review.import_reserved_at >= v_now - interval '10 minutes'
  THEN
    RETURN email_outreach.admin_reject(v_actor, 'import.mark_for_reconciliation', p_review_id,
      'reservation_not_recoverable',
      v_detail || jsonb_build_object('import_status', v_review.import_status, 'execution_id', p_execution_id));
  END IF;

  UPDATE email_outreach.content_reviews
  SET import_status = 'import_failed',
      import_error = 'Original import outcome unknown. Administrator marked this reservation for reconciliation.',
      updated_at = v_now
  WHERE id = p_review_id;

  INSERT INTO email_outreach.admin_events (occurred_at, actor_id, action, target_id, outcome, detail)
  VALUES (v_now, v_actor, 'import.mark_for_reconciliation', p_review_id, 'success',
    jsonb_build_object(
      'previous_import_status', v_review.import_status,
      'new_import_status', 'import_failed',
      'previous_import_error', v_review.import_error,
      'reservation_id', v_review.import_reservation_id,
      'reserved_at', v_review.import_reserved_at,
      'execution_id', p_execution_id,
      'execution_stopped_confirmed', true,
      'reason', btrim(p_reason)
    ));

  RETURN jsonb_build_object('status', 'success', 'review_id', p_review_id,
    'reservation_id', p_reservation_id, 'import_status', 'import_failed',
    'reconciliation_required', true, 'sending_enabled', false);
END;
$$;

-- Same ownership and grants as the other admin wrappers (20261214120100, section 6).
ALTER FUNCTION public.plw_outreach_admin_mark_for_reconciliation(uuid, uuid, text, text, boolean) OWNER TO postgres;
REVOKE ALL ON FUNCTION public.plw_outreach_admin_mark_for_reconciliation(uuid, uuid, text, text, boolean)
  FROM PUBLIC, anon, service_role;
GRANT EXECUTE ON FUNCTION public.plw_outreach_admin_mark_for_reconciliation(uuid, uuid, text, text, boolean)
  TO authenticated;

COMMIT;
