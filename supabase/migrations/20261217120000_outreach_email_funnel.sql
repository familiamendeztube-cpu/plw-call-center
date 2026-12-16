-- Email-first sales funnel: replies are tracked, a person moves each replying contact through the funnel by
-- email, and only a prospect who agreed to a call AND passes phone eligibility becomes a callback for
-- Alejandro (agent-2) in the call center.
--
-- - email_outreach.replies (append-only): every reply Workflow 07 did not turn into an automatic opt-out,
--   posted by plw-outreach-api POST /replies (plw_outreach_record_reply, service_role only).
-- - email_outreach.funnel_events (append-only): what an administrator decided after reading the replies:
--   interested, qualifying (one entry per qualification step), not_interested (also records an email
--   opt-out: suppression, opted out, consent revoked), call_agreed (with the callback it created).
-- - The funnel only holds contacts this engine emailed (an imported opening): nothing enters from outside
--   the eligibility, batch and import checks. Continuing by email needs the contact not suppressed and not
--   opted out. Phone stays separate (20261216120000): an email opt-out does not stop a call the prospect
--   asked for, and a do-not-call stops the callback.
-- - The callback: email_outreach.call_eligibility = phone_eligibility's checks (valid US number, US business,
--   not an internal test, not on PLW's outreach do-not-call list) plus the call center's own do-not-call
--   list (public.ai_outbound_do_not_call). The customer is created as source 'lista_agente', which neither
--   AI dialer calls (claim_us_call skips existing customers; claim_remarker_call skips 'lista_agente').
-- Every admin write is audited in email_outreach.admin_events. Nothing here sends email or enables sending.
BEGIN;

ALTER TABLE email_outreach.admin_events
  DROP CONSTRAINT admin_events_action_check,
  ADD CONSTRAINT admin_events_action_check CHECK (action IN (
    'lead.approve', 'consent.record', 'consent.revoke', 'content.review',
    'import.reconcile', 'import.mark_for_reconciliation',
    'policy.decide', 'lead.qualify', 'batch.create', 'batch.revoke', 'phone.do_not_call',
    'funnel.stage', 'funnel.callback'
  ));

-- 1. Replies ------------------------------------------------------------------------------------------

CREATE TABLE email_outreach.replies (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  campaign_id uuid NOT NULL,
  email text NOT NULL CHECK (email = lower(btrim(email)) AND length(email) BETWEEN 3 AND 254),
  contact_id uuid REFERENCES email_outreach.contacts(id) ON DELETE RESTRICT,
  received_at timestamptz NOT NULL,
  subject text NOT NULL DEFAULT '' CHECK (length(subject) <= 300),
  snippet text NOT NULL DEFAULT '' CHECK (length(snippet) <= 2000),
  unibox_url text CHECK (unibox_url IS NULL OR (unibox_url ~ '^https://app\.instantly\.ai/' AND length(unibox_url) <= 500)),
  signal text NOT NULL CHECK (signal IN ('reply', 'ambiguous')),
  recorded_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (email, received_at)
);
CREATE INDEX replies_contact_idx ON email_outreach.replies (contact_id, received_at DESC);

-- 2. Funnel decisions ---------------------------------------------------------------------------------

CREATE TABLE email_outreach.funnel_events (
  id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  contact_id uuid NOT NULL REFERENCES email_outreach.contacts(id) ON DELETE RESTRICT,
  stage text NOT NULL CHECK (stage IN ('interested', 'qualifying', 'not_interested', 'call_agreed')),
  notes text NOT NULL CHECK (length(btrim(notes)) BETWEEN 3 AND 2000),
  decided_by text NOT NULL CHECK (length(btrim(decided_by)) BETWEEN 1 AND 40),
  decided_at timestamptz NOT NULL DEFAULT now(),
  -- call_agreed only: the call-center records it created (no foreign keys: call-center cleanups stay free).
  callback_prospect_id uuid,
  callback_followup_id uuid,
  callback_due_at timestamptz,
  callback_phone text CHECK (callback_phone IS NULL OR callback_phone ~ '^\+1[2-9][0-9]{2}[2-9][0-9]{6}$'),
  CHECK ((stage = 'call_agreed') = (callback_followup_id IS NOT NULL AND callback_prospect_id IS NOT NULL
                                    AND callback_due_at IS NOT NULL AND callback_phone IS NOT NULL))
);
CREATE INDEX funnel_events_contact_idx ON email_outreach.funnel_events (contact_id, id DESC);

ALTER TABLE email_outreach.replies ENABLE ROW LEVEL SECURITY;
ALTER TABLE email_outreach.funnel_events ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON TABLE email_outreach.replies FROM PUBLIC, anon, authenticated, service_role;
REVOKE ALL ON TABLE email_outreach.funnel_events FROM PUBLIC, anon, authenticated, service_role;
CREATE TRIGGER replies_append_only BEFORE UPDATE OR DELETE ON email_outreach.replies
  FOR EACH ROW EXECUTE FUNCTION email_outreach.append_only();
CREATE TRIGGER replies_no_truncate BEFORE TRUNCATE ON email_outreach.replies
  FOR EACH STATEMENT EXECUTE FUNCTION email_outreach.append_only();
CREATE TRIGGER funnel_events_append_only BEFORE UPDATE OR DELETE ON email_outreach.funnel_events
  FOR EACH ROW EXECUTE FUNCTION email_outreach.append_only();
CREATE TRIGGER funnel_events_no_truncate BEFORE TRUNCATE ON email_outreach.funnel_events
  FOR EACH STATEMENT EXECUTE FUNCTION email_outreach.append_only();

-- 3. Decisions ----------------------------------------------------------------------------------------

-- replied (a reply, no decision yet) → the latest decision.
CREATE FUNCTION email_outreach.funnel_stage(p_contact_id uuid)
RETURNS text
LANGUAGE sql
STABLE
SET search_path = ''
AS $$
  SELECT COALESCE(
    (SELECT e.stage FROM email_outreach.funnel_events e WHERE e.contact_id = p_contact_id ORDER BY e.id DESC LIMIT 1),
    CASE WHEN EXISTS (SELECT 1 FROM email_outreach.replies r WHERE r.contact_id = p_contact_id) THEN 'replied' END)
$$;

-- Emailed by this engine: an opening for the contact was imported through a batch (the gated path).
CREATE FUNCTION email_outreach.emailed_by_engine(p_contact_id uuid)
RETURNS boolean
LANGUAGE sql
STABLE
SET search_path = ''
AS $$
  SELECT EXISTS (SELECT 1 FROM email_outreach.content_reviews r
                 WHERE r.contact_id = p_contact_id AND r.import_status = 'imported')
$$;

-- A manual call by Alejandro: phone_eligibility's checks, on the number the prospect gave (else the
-- listed one), plus the call center's own do-not-call list.
CREATE FUNCTION email_outreach.call_eligibility(p_lead_id uuid, p_phone text)
RETURNS jsonb
LANGUAGE sql
STABLE
SET search_path = ''
AS $$
  SELECT COALESCE(
    (SELECT jsonb_build_object(
      'eligible', n.phone IS NOT NULL AND n.us AND n.not_test AND n.not_dnc AND n.not_call_center_dnc,
      'phone', n.phone,
      'channel', 'manual_call_only',
      'checks', jsonb_build_array(
        jsonb_build_object('key', 'has_valid_us_phone', 'ok', n.phone IS NOT NULL),
        jsonb_build_object('key', 'us_business', 'ok', n.us),
        jsonb_build_object('key', 'not_internal_test', 'ok', n.not_test),
        jsonb_build_object('key', 'not_on_do_not_call', 'ok', n.not_dnc),
        jsonb_build_object('key', 'not_on_call_center_do_not_call', 'ok', n.not_call_center_dnc)))
     FROM (
       SELECT x.phone, x.us, x.not_test,
              NOT EXISTS (SELECT 1 FROM email_outreach.phone_suppressions s WHERE s.phone = x.phone) AS not_dnc,
              NOT EXISTS (SELECT 1 FROM public.ai_outbound_do_not_call d WHERE public.phone_key(d.phone) = x.phone)
                AS not_call_center_dnc
       FROM (
         SELECT email_outreach.normalize_us_phone(COALESCE(NULLIF(btrim(p_phone), ''), l.phone)) AS phone,
                COALESCE(l.country = 'US', false) AS us,
                NOT email_outreach.is_internal_test_lead(l.source, l.business_name, l.domain) AS not_test
         FROM email_outreach.leads l WHERE l.id = p_lead_id) x) n),
    jsonb_build_object('eligible', false, 'phone', NULL, 'channel', 'manual_call_only',
      'checks', jsonb_build_array(jsonb_build_object('key', 'lead_exists', 'ok', false))))
$$;

-- 4. Workflow 07: store a reply -----------------------------------------------------------------------

CREATE FUNCTION public.plw_outreach_record_reply(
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

-- 5. Outreach Manager ---------------------------------------------------------------------------------

CREATE FUNCTION public.plw_outreach_admin_list_funnel(p_stage text DEFAULT NULL, p_limit integer DEFAULT 25, p_offset integer DEFAULT 0)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  v_actor text := email_outreach.admin_actor();
  v_limit integer := least(greatest(COALESCE(p_limit, 25), 1), 100);
  v_offset integer := greatest(COALESCE(p_offset, 0), 0);
BEGIN
  IF p_stage IS NOT NULL AND p_stage NOT IN ('needs_decision', 'replied', 'interested', 'qualifying', 'not_interested', 'call_agreed') THEN
    RAISE EXCEPTION 'invalid stage' USING ERRCODE = '22023';
  END IF;
  RETURN (
    WITH people AS (
      SELECT c.id AS contact_id, c.lead_id, c.email, c.full_name, c.consent_status, l.business_name, l.city, l.state,
             email_outreach.funnel_stage(c.id) AS stage,
             (SELECT max(r.received_at) FROM email_outreach.replies r WHERE r.contact_id = c.id) AS last_reply_at,
             (SELECT max(e.decided_at) FROM email_outreach.funnel_events e WHERE e.contact_id = c.id) AS last_decision_at,
             email_outreach.is_internal_test_lead(l.source, l.business_name, l.domain) AS is_internal_test
      FROM email_outreach.contacts c
      JOIN email_outreach.leads l ON l.id = c.lead_id
      WHERE EXISTS (SELECT 1 FROM email_outreach.replies r WHERE r.contact_id = c.id)
    ),
    marked AS (
      SELECT p.*, (p.last_decision_at IS NULL OR p.last_reply_at > p.last_decision_at) AS needs_decision
      FROM people p
    ),
    picked AS (
      SELECT * FROM marked m
      WHERE p_stage IS NULL OR (p_stage = 'needs_decision' AND m.needs_decision) OR m.stage = p_stage
    )
    SELECT jsonb_build_object(
      'total', (SELECT count(*) FROM picked),
      'counts', jsonb_build_object(
        'needs_decision', (SELECT count(*) FROM marked WHERE needs_decision),
        'replied', (SELECT count(*) FROM marked WHERE stage = 'replied'),
        'interested', (SELECT count(*) FROM marked WHERE stage = 'interested'),
        'qualifying', (SELECT count(*) FROM marked WHERE stage = 'qualifying'),
        'not_interested', (SELECT count(*) FROM marked WHERE stage = 'not_interested'),
        'call_agreed', (SELECT count(*) FROM marked WHERE stage = 'call_agreed')),
      'unmatched', COALESCE((
        SELECT jsonb_agg(jsonb_build_object('email', u.email, 'received_at', u.received_at, 'subject', u.subject,
                 'snippet', u.snippet, 'unibox_url', u.unibox_url, 'signal', u.signal) ORDER BY u.received_at DESC)
        FROM (SELECT * FROM email_outreach.replies r WHERE r.contact_id IS NULL ORDER BY r.received_at DESC LIMIT 20) u), '[]'::jsonb),
      'rows', COALESCE((
        SELECT jsonb_agg(item ORDER BY ord DESC, cid)
        FROM (
          SELECT greatest(m.last_reply_at, COALESCE(m.last_decision_at, m.last_reply_at)) AS ord, m.contact_id AS cid,
            jsonb_build_object(
              'contact_id', m.contact_id, 'lead_id', m.lead_id, 'business_name', m.business_name, 'email', m.email,
              'full_name', m.full_name, 'city', m.city, 'state', m.state, 'stage', m.stage,
              'needs_decision', m.needs_decision, 'is_internal_test', m.is_internal_test,
              'emailed', email_outreach.emailed_by_engine(m.contact_id),
              'suppressed', EXISTS (SELECT 1 FROM email_outreach.suppressions s WHERE s.email = m.email),
              'opted_out', m.consent_status = 'opted_out',
              'reply_count', (SELECT count(*) FROM email_outreach.replies r WHERE r.contact_id = m.contact_id),
              'replies', (SELECT COALESCE(jsonb_agg(jsonb_build_object('received_at', r.received_at, 'subject', r.subject,
                            'snippet', r.snippet, 'unibox_url', r.unibox_url, 'signal', r.signal) ORDER BY r.received_at DESC), '[]'::jsonb)
                          FROM (SELECT * FROM email_outreach.replies x WHERE x.contact_id = m.contact_id
                                ORDER BY x.received_at DESC LIMIT 5) r),
              'decisions', (SELECT COALESCE(jsonb_agg(jsonb_build_object('stage', e.stage, 'notes', e.notes,
                              'decided_by', e.decided_by, 'decided_at', e.decided_at, 'callback_due_at', e.callback_due_at)
                              ORDER BY e.id DESC), '[]'::jsonb)
                            FROM (SELECT * FROM email_outreach.funnel_events x WHERE x.contact_id = m.contact_id
                                  ORDER BY x.id DESC LIMIT 10) e),
              'call', email_outreach.call_eligibility(m.lead_id, NULL),
              'callback', (SELECT jsonb_build_object('prospect_id', e.callback_prospect_id, 'followup_id', e.callback_followup_id,
                             'due_at', e.callback_due_at, 'phone', e.callback_phone,
                             'completed', COALESCE((SELECT f.completed FROM public.followups f WHERE f.id = e.callback_followup_id), true))
                           FROM email_outreach.funnel_events e
                           WHERE e.contact_id = m.contact_id AND e.stage = 'call_agreed'
                           ORDER BY e.id DESC LIMIT 1)
            ) AS item
          FROM picked m
          ORDER BY greatest(m.last_reply_at, COALESCE(m.last_decision_at, m.last_reply_at)) DESC, m.contact_id
          LIMIT v_limit OFFSET v_offset
        ) page), '[]'::jsonb),
      'sending_enabled', false
    )
  );
END;
$$;

CREATE FUNCTION public.plw_outreach_admin_set_funnel_stage(p_contact_id uuid, p_stage text, p_notes text)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  v_actor text := email_outreach.admin_actor();
  v_notes text := btrim(COALESCE(p_notes, ''));
  v_contact email_outreach.contacts%ROWTYPE;
  v_current text;
  v_blocked boolean;
BEGIN
  IF p_contact_id IS NULL OR p_stage IS NULL OR p_stage NOT IN ('interested', 'qualifying', 'not_interested') THEN
    RETURN email_outreach.admin_reject(v_actor, 'funnel.stage', p_contact_id, 'invalid_request');
  END IF;
  IF length(v_notes) NOT BETWEEN 3 AND 2000 THEN
    RETURN email_outreach.admin_reject(v_actor, 'funnel.stage', p_contact_id, 'notes_required');
  END IF;
  SELECT * INTO v_contact FROM email_outreach.contacts WHERE id = p_contact_id FOR UPDATE;
  IF NOT FOUND THEN
    RETURN email_outreach.admin_reject(v_actor, 'funnel.stage', p_contact_id, 'contact_not_found');
  END IF;
  IF NOT email_outreach.emailed_by_engine(p_contact_id) THEN
    RETURN email_outreach.admin_reject(v_actor, 'funnel.stage', p_contact_id, 'not_emailed');
  END IF;
  v_current := email_outreach.funnel_stage(p_contact_id);
  IF v_current IS NULL THEN
    RETURN email_outreach.admin_reject(v_actor, 'funnel.stage', p_contact_id, 'no_reply');
  END IF;
  IF v_current = p_stage AND p_stage <> 'qualifying' THEN
    RETURN email_outreach.admin_reject(v_actor, 'funnel.stage', p_contact_id, 'already_in_stage');
  END IF;
  v_blocked := v_contact.consent_status = 'opted_out'
    OR EXISTS (SELECT 1 FROM email_outreach.suppressions s WHERE s.email = v_contact.email);
  -- Qualification continues by email: never with someone who opted out.
  IF p_stage IN ('interested', 'qualifying') AND v_blocked THEN
    RETURN email_outreach.admin_reject(v_actor, 'funnel.stage', p_contact_id, 'contact_opted_out');
  END IF;
  IF p_stage = 'qualifying' AND v_current NOT IN ('interested', 'qualifying') THEN
    RETURN email_outreach.admin_reject(v_actor, 'funnel.stage', p_contact_id, 'mark_interested_first');
  END IF;

  -- "Not interested" stops every further email: the same opt-out as Record opt-out.
  IF p_stage = 'not_interested' THEN
    PERFORM email_outreach.revoke_email_consent(p_contact_id, 'Replied not interested (funnel)', v_actor);
  END IF;
  INSERT INTO email_outreach.funnel_events (contact_id, stage, notes, decided_by)
  VALUES (p_contact_id, p_stage, v_notes, v_actor);

  PERFORM email_outreach.admin_record(v_actor, 'funnel.stage', p_contact_id, 'success',
    jsonb_build_object('stage', p_stage, 'previous', v_current));
  RETURN jsonb_build_object('status', 'success', 'contact_id', p_contact_id, 'stage', p_stage, 'previous_stage', v_current,
    'opted_out', p_stage = 'not_interested' OR v_blocked, 'sending_enabled', false);
END;
$$;

-- ponytail: Alejandro is staff id agent-2 (stable since 11-17); a setting if callbacks ever go to someone else.
CREATE FUNCTION public.plw_outreach_admin_create_callback(p_contact_id uuid, p_due_at timestamptz, p_phone text, p_notes text)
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

-- 6. Ownership and grants -----------------------------------------------------------------------------

DO $grants$
DECLARE
  f regprocedure;
BEGIN
  FOR f IN
    SELECT p.oid::regprocedure FROM pg_proc p
    WHERE p.pronamespace = 'email_outreach'::regnamespace
      AND p.proname IN ('funnel_stage', 'emailed_by_engine', 'call_eligibility')
  LOOP
    EXECUTE format('ALTER FUNCTION %s OWNER TO postgres', f);
    EXECUTE format('REVOKE ALL ON FUNCTION %s FROM PUBLIC, anon, authenticated, service_role', f);
  END LOOP;
  FOR f IN
    SELECT p.oid::regprocedure FROM pg_proc p
    WHERE p.pronamespace = 'public'::regnamespace
      AND p.proname IN ('plw_outreach_admin_list_funnel', 'plw_outreach_admin_set_funnel_stage', 'plw_outreach_admin_create_callback')
  LOOP
    EXECUTE format('ALTER FUNCTION %s OWNER TO postgres', f);
    EXECUTE format('REVOKE ALL ON FUNCTION %s FROM PUBLIC, anon, service_role', f);
    EXECUTE format('GRANT EXECUTE ON FUNCTION %s TO authenticated', f);
  END LOOP;
END
$grants$;

ALTER FUNCTION public.plw_outreach_record_reply(text, uuid, timestamptz, text, text, text, text) OWNER TO postgres;
REVOKE ALL ON FUNCTION public.plw_outreach_record_reply(text, uuid, timestamptz, text, text, text, text) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.plw_outreach_record_reply(text, uuid, timestamptz, text, text, text, text) TO service_role;

COMMIT;
