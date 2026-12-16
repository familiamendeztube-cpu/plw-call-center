-- Reply opt-outs: a reply asking to stop becomes a suppression and an opt-out automatically.
--
-- Instantly counts only its unsubscribe link and header as "Unsubscribed" (lead_unsubscribed, Workflow 04).
-- A reply such as "please remove me" reaches n8n as reply_received; Workflow 06's "Detect Reply Opt-out"
-- node (n8n/06-detect-reply-optout.js) posts it to plw-outreach-api /suppressions/reply-optout, which calls
-- this function. Same effect as an unsubscribe (suppress, opt out, revoke any consent; Workflow 04 pushes the
-- address to Instantly's blocklist on its schedule), recorded as reason 'reply_optout', source
-- 'instantly_reply' so the record shows how the person asked. Additive: nothing existing is changed.
BEGIN;

CREATE FUNCTION public.plw_outreach_record_reply_optout(p_email text, p_campaign_id uuid, p_event_timestamp timestamptz)
RETURNS jsonb
LANGUAGE plpgsql
SET search_path = ''
AS $$
DECLARE
  v_email text := lower(btrim(p_email));
  v_contacts_updated integer;
  v_evidence_revoked integer;
BEGIN
  IF p_campaign_id IS DISTINCT FROM '3ca4788a-d636-477d-af93-c67ae4425700'::uuid THEN
    RAISE EXCEPTION 'Unauthorized campaign';
  END IF;
  IF v_email IS NULL OR length(v_email) > 254 OR v_email !~ '^[^[:space:]@]+@[^[:space:]@]+\.[^[:space:]@]+$' THEN
    RAISE EXCEPTION 'Invalid email address';
  END IF;
  IF p_event_timestamp IS NULL OR p_event_timestamp > now() + interval '5 minutes' THEN
    RAISE EXCEPTION 'Invalid event timestamp';
  END IF;

  PERFORM id FROM email_outreach.contacts WHERE email = v_email FOR UPDATE;

  INSERT INTO email_outreach.suppressions (email, reason, source)
  VALUES (v_email, 'reply_optout', 'instantly_reply')
  ON CONFLICT (email) DO NOTHING;

  UPDATE email_outreach.consent_evidence
  SET revoked_at = now(), revocation_reason = 'Reply asked to stop'
  WHERE email = v_email AND revoked_at IS NULL;
  GET DIAGNOSTICS v_evidence_revoked = ROW_COUNT;

  UPDATE email_outreach.contacts
  SET consent_status = 'opted_out', updated_at = now()
  WHERE email = v_email AND consent_status IS DISTINCT FROM 'opted_out';
  GET DIAGNOSTICS v_contacts_updated = ROW_COUNT;

  RETURN jsonb_build_object(
    'status', 'success',
    'email', v_email,
    'suppressed', true,
    'consent_status', 'opted_out',
    'contacts_updated', v_contacts_updated,
    'evidence_revoked', v_evidence_revoked,
    'event_timestamp', p_event_timestamp,
    'blocklist_sync_required', true,
    'sending_enabled', false
  );
END;
$$;

REVOKE ALL ON FUNCTION public.plw_outreach_record_reply_optout(text, uuid, timestamptz) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.plw_outreach_record_reply_optout(text, uuid, timestamptz) TO service_role;

COMMIT;
