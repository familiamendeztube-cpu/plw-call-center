-- Rollback of supabase/migrations/20261220120000_outreach_reply_handoff.sql: replies take only 'reply' and
-- 'ambiguous' again, POST /replies stores the reply without a hand-off, and Create callback is its 20261217120000
-- self (definitions copied unchanged). Stored replies, funnel decisions and call-center customers are kept; if
-- 'interested', 'demo' or 'call' replies exist, the old signal check applies to new rows only (NOT VALID).
-- Redeploy plw-outreach-api from before this change first, then run, only with the owner's approval:
-- npx supabase db query --linked -f scripts/sql/outreach_reply_handoff_rollback.sql
BEGIN;
CREATE OR REPLACE FUNCTION public.plw_outreach_record_reply(
  p_email text, p_campaign_id uuid, p_event_timestamp timestamptz, p_subject text, p_snippet text,
  p_unibox_url text, p_signal text
)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  v_email text := lower(btrim(p_email));
  v_contact uuid;
  v_id uuid;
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

  SELECT c.id INTO v_contact FROM email_outreach.contacts c WHERE c.email = v_email;
  INSERT INTO email_outreach.replies (campaign_id, email, contact_id, received_at, subject, snippet, unibox_url, signal)
  VALUES (p_campaign_id, v_email, v_contact, p_event_timestamp, left(COALESCE(p_subject, ''), 300),
          left(COALESCE(p_snippet, ''), 2000), p_unibox_url, p_signal)
  ON CONFLICT (email, received_at) DO NOTHING
  RETURNING id INTO v_id;

  RETURN jsonb_build_object(
    'status', CASE WHEN v_id IS NULL THEN 'duplicate' ELSE 'success' END,
    'reply_id', v_id,
    'email', v_email,
    'matched', v_contact IS NOT NULL,
    'sending_enabled', false
  );
END;
$$;

CREATE OR REPLACE FUNCTION public.plw_outreach_admin_create_callback(p_contact_id uuid, p_due_at timestamptz, p_phone text, p_notes text)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  v_actor text := email_outreach.admin_actor();
  v_agent constant text := 'agent-2';
  v_notes text := btrim(COALESCE(p_notes, ''));
  v_contact email_outreach.contacts%ROWTYPE;
  v_lead email_outreach.leads%ROWTYPE;
  v_call jsonb;
  v_phone text;
  v_e164 text;
  v_key text;
  v_existing uuid;
  v_existing_key text;
  v_existing_owner text;
  v_prospect uuid;
  v_followup uuid;
  v_name text;
  v_snippet text;
  v_current text;
BEGIN
  IF p_contact_id IS NULL THEN
    RETURN email_outreach.admin_reject(v_actor, 'funnel.callback', NULL, 'invalid_request');
  END IF;
  IF length(v_notes) NOT BETWEEN 3 AND 2000 THEN
    RETURN email_outreach.admin_reject(v_actor, 'funnel.callback', p_contact_id, 'notes_required');
  END IF;
  IF p_due_at IS NULL OR p_due_at < now() - interval '1 hour' OR p_due_at > now() + interval '45 days' THEN
    RETURN email_outreach.admin_reject(v_actor, 'funnel.callback', p_contact_id, 'invalid_due_at');
  END IF;
  IF p_phone IS NOT NULL AND length(p_phone) > 40 THEN
    RETURN email_outreach.admin_reject(v_actor, 'funnel.callback', p_contact_id, 'invalid_request');
  END IF;
  SELECT * INTO v_contact FROM email_outreach.contacts WHERE id = p_contact_id FOR UPDATE;
  IF NOT FOUND THEN
    RETURN email_outreach.admin_reject(v_actor, 'funnel.callback', p_contact_id, 'contact_not_found');
  END IF;
  SELECT * INTO v_lead FROM email_outreach.leads WHERE id = v_contact.lead_id;
  IF NOT email_outreach.emailed_by_engine(p_contact_id) THEN
    RETURN email_outreach.admin_reject(v_actor, 'funnel.callback', p_contact_id, 'not_emailed');
  END IF;
  v_current := email_outreach.funnel_stage(p_contact_id);
  IF v_current IS NULL THEN
    RETURN email_outreach.admin_reject(v_actor, 'funnel.callback', p_contact_id, 'no_reply');
  END IF;
  IF EXISTS (
    SELECT 1 FROM email_outreach.funnel_events e JOIN public.followups f ON f.id = e.callback_followup_id
    WHERE e.contact_id = p_contact_id AND NOT f.completed
  ) THEN
    RETURN email_outreach.admin_reject(v_actor, 'funnel.callback', p_contact_id, 'callback_exists');
  END IF;

  v_call := email_outreach.call_eligibility(v_lead.id, p_phone);
  IF NOT (v_call->>'eligible')::boolean THEN
    RETURN email_outreach.admin_reject(v_actor, 'funnel.callback', p_contact_id, 'phone_not_eligible',
      jsonb_build_object('checks', v_call->'checks'));
  END IF;
  IF NOT EXISTS (SELECT 1 FROM public.staff_profiles s WHERE s.id = v_agent AND s.role = 'agent' AND s.is_enabled) THEN
    RETURN email_outreach.admin_reject(v_actor, 'funnel.callback', p_contact_id, 'agent_unavailable');
  END IF;

  v_phone := v_call->>'phone';
  v_e164 := '+1' || v_phone;
  v_key := 'email_outreach:' || p_contact_id::text;
  v_name := left(COALESCE(NULLIF(btrim(v_lead.business_name), ''), v_contact.email), 160);
  -- Same lock as agent_create_prospect: an agent adding this number at the same moment cannot duplicate it.
  PERFORM pg_advisory_xact_lock(1113, hashtext(v_phone));
  SELECT p.id, p.idempotency_key, p.owner_id INTO v_existing, v_existing_key, v_existing_owner
  FROM public.prospects p
  WHERE p.idempotency_key = v_key OR (NOT p.is_test AND public.phone_key(p.phone) = v_phone)
  ORDER BY (p.idempotency_key IS NOT DISTINCT FROM v_key) DESC, p.created_at DESC
  LIMIT 1;
  -- A number already in the call center stays with its owner and its rules (Anna's customers can be
  -- re-dialed by the remarker): the administrator reassigns it there first.
  IF v_existing IS NOT NULL AND (v_existing_key IS DISTINCT FROM v_key OR v_existing_owner IS DISTINCT FROM v_agent) THEN
    RETURN email_outreach.admin_reject(v_actor, 'funnel.callback', p_contact_id, 'phone_belongs_to_other_customer');
  END IF;

  IF v_existing IS NULL THEN
    INSERT INTO public.prospects (business_name, contact_name, email, phone, business_category, service_interest,
      source, owner_id, stage, next_action, next_follow_up_at, idempotency_key, created_by)
    VALUES (v_name, left(COALESCE(v_contact.full_name, ''), 120), left(v_contact.email, 254), v_e164,
      left(concat_ws(' · ', 'Correo', NULLIF(btrim(v_lead.business_category), ''),
                     NULLIF(concat_ws(', ', NULLIF(btrim(v_lead.city), ''), NULLIF(btrim(v_lead.state), '')), '')), 120),
      'Respondió al correo y aceptó una llamada', 'lista_agente', v_agent, 'interested',
      'Llamar: aceptó por correo', p_due_at, v_key, v_actor)
    RETURNING id INTO v_prospect;
    INSERT INTO public.conversations (prospect_id, subject, status) VALUES (v_prospect, left(v_name, 200), 'waiting_customer');
    INSERT INTO public.assignment_queue (prospect_id, status, assigned_at, assigned_to)
    VALUES (v_prospect, 'assigned', now(), v_agent);
    INSERT INTO public.assignment_history (prospect_id, to_owner_id, mechanism, reason, actor_id)
    VALUES (v_prospect, v_agent, 'manual', 'Aceptó una llamada por correo (Outreach Manager)', v_actor);
  ELSE
    v_prospect := v_existing;
    UPDATE public.prospects SET next_action = 'Llamar: aceptó por correo', next_follow_up_at = p_due_at,
      stage = CASE WHEN stage IN ('won', 'lost') THEN stage ELSE 'interested' END, updated_at = now()
    WHERE id = v_prospect;
  END IF;

  SELECT r.snippet INTO v_snippet FROM email_outreach.replies r WHERE r.contact_id = p_contact_id
  ORDER BY r.received_at DESC LIMIT 1;
  -- The app shows only notes by an agent; the note is Alejandro's briefing, in Spanish like his screen.
  INSERT INTO public.private_notes (prospect_id, author_id, body)
  VALUES (v_prospect, v_agent, left(
    'Respondió a nuestro correo y aceptó una llamada.' || chr(10)
    || 'Hora acordada: ' || to_char(p_due_at AT TIME ZONE 'America/Los_Angeles', 'YYYY-MM-DD HH24:MI') || ' (hora del Pacífico)' || chr(10)
    || 'Teléfono: ' || v_e164 || chr(10)
    || 'Correo: ' || v_contact.email || chr(10)
    || 'Notas: ' || v_notes || chr(10)
    || 'Su última respuesta: ' || left(COALESCE(v_snippet, ''), 600), 2000));
  INSERT INTO public.followups (prospect_id, agent_id, kind, title, due_at)
  VALUES (v_prospect, v_agent, 'callback', left('Llamar (aceptó por correo): ' || v_name, 200), p_due_at)
  RETURNING id INTO v_followup;
  INSERT INTO public.notifications (staff_id, prospect_id, kind, body)
  VALUES (v_agent, v_prospect, 'assignment', left('Un negocio que respondió por correo aceptó una llamada: ' || v_name, 300));
  INSERT INTO public.activity_events (agent_id, prospect_id, kind, summary)
  VALUES (v_agent, v_prospect, 'followup', left('Llamada aceptada por correo: ' || v_name, 300));

  INSERT INTO email_outreach.funnel_events (contact_id, stage, notes, decided_by,
    callback_prospect_id, callback_followup_id, callback_due_at, callback_phone)
  VALUES (p_contact_id, 'call_agreed', v_notes, v_actor, v_prospect, v_followup, p_due_at, v_e164);

  PERFORM email_outreach.admin_record(v_actor, 'funnel.callback', p_contact_id, 'success',
    jsonb_build_object('prospect_id', v_prospect, 'followup_id', v_followup, 'due_at', p_due_at,
      'agent_id', v_agent, 'previous', v_current, 'reused_customer', v_existing IS NOT NULL));
  RETURN jsonb_build_object('status', 'success', 'contact_id', p_contact_id, 'prospect_id', v_prospect,
    'followup_id', v_followup, 'due_at', p_due_at, 'agent_id', v_agent, 'phone', v_e164, 'sending_enabled', false);
END;
$$;

DROP FUNCTION email_outreach.hand_to_agent(uuid, timestamptz, text, text, text, text);

ALTER TABLE email_outreach.replies
  DROP CONSTRAINT replies_signal_check,
  ADD CONSTRAINT replies_signal_check CHECK (signal IN ('reply', 'ambiguous')) NOT VALID;
DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM email_outreach.replies WHERE signal NOT IN ('reply', 'ambiguous')) THEN
    ALTER TABLE email_outreach.replies VALIDATE CONSTRAINT replies_signal_check;
  END IF;
END
$$;

COMMIT;
