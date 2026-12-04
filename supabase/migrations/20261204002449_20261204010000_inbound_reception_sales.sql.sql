-- Owner, 2026-12-04: callers returning Anna's US call (+1 754-799-1065) now reach the AI
-- receptionist FIRST; she is a callback AND sales agent. This migration makes every inbound
-- AI call fully traceable in Solicitudes IA and moves interested callers to the top of the
-- pipeline.
--
-- 1. New columns on ai_call_requests:
--    - call_outcome (text): how the call ended (code from the receptionist's data collection,
--      e.g. APPOINTMENT_CONFIRMED, CURRENT_CLIENT, DO_NOT_CALL).
--    - transcript (text): what was said, "Anna: ..." / "Cliente: ...", capped at 40 000 chars.
--    (contact_email already exists since 20261203022550 with NOT NULL DEFAULT ''; the function
--    below writes COALESCE(p_call->>'contact_email', ''), so NULL never reaches it.)
-- 2. record_ai_call v2, in one pass per call:
--    - Saves contact_email, call_outcome and transcript.
--    - Links the caller to a business Anna called: if no prospect matched by phone, looks up
--      us_leads by phone (via any of its calls) and converts that lead to a customer, so the
--      callback lands in Solicitudes IA assigned round-robin like any other.
--    - Interested outcomes (appointment, callback, email request, demo, explicit interest):
--      prospect stage 'interested', email saved, and a 10-minute "Seguimiento: mostró interés"
--      callback follow-up for the assigned agent (one per call).
-- 3. Grants unchanged: service_role executes record_ai_call (webhook), agents read the
--    request rows through the existing policies.

ALTER TABLE public.ai_call_requests
  ADD COLUMN IF NOT EXISTS call_outcome text,
  ADD COLUMN IF NOT EXISTS transcript text CHECK (char_length(transcript) <= 40000);

CREATE OR REPLACE FUNCTION public.record_ai_call(p_call jsonb, p_route boolean)
 RETURNS uuid
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO ''
AS $function$
DECLARE
  v_conversation text := p_call->>'conversation_id';
  v_phone text := COALESCE(p_call->>'callback_phone', p_call->>'caller_phone');
  v_digits text := public.phone_key(v_phone);
  v_id uuid;
  v_prospect uuid;
  v_lead uuid;
  v_lead_staff text;
  v_outcome text := left(btrim(COALESCE(p_call->>'call_outcome', '')), 40);
  v_interested boolean := v_outcome IN (
    'APPOINTMENT_CONFIRMED', 'INTERESTED_FOLLOW_UP', 'EMAIL_INFO_REQUESTED',
    'CALLBACK_REQUESTED', 'DEMO_SCHEDULED'
  );
BEGIN
  -- Serializes concurrent deliveries of the same call; the second one returns the first row.
  PERFORM pg_advisory_xact_lock(1110, hashtext(v_conversation));
  SELECT r.id INTO v_id FROM public.ai_call_requests r WHERE r.conversation_id = v_conversation;
  IF FOUND THEN
    RETURN v_id;
  END IF;

  IF p_route THEN
    -- ponytail: phone_key scans prospects; index a normalized phone column if it grows.
    IF char_length(v_digits) >= 8 THEN
      SELECT p.id INTO v_prospect FROM public.prospects p
      WHERE NOT p.is_test AND public.phone_key(p.phone) = v_digits
        -- Same number, different name: another person on a shared phone, so a new customer.
        AND public.ai_same_person(p.contact_name, p_call->>'customer_name')
      ORDER BY p.created_at DESC
      LIMIT 1;
    END IF;
    -- A business Anna called but no customer yet: convert the lead, like handle_missed_calls.
    IF v_prospect IS NULL AND char_length(v_digits) >= 8 THEN
      SELECT l.id, c.staff_id INTO v_lead, v_lead_staff
      FROM public.us_leads l
      JOIN public.us_calls c ON c.lead_id = l.id
      WHERE l.dest = 'us' AND public.phone_key(l.phone_e164) = v_digits
        AND NOT c.is_test AND c.staff_id IS NOT NULL
      ORDER BY c.created_at DESC
      LIMIT 1;
      IF v_lead IS NOT NULL THEN
        v_prospect := public.us_lead_to_customer(v_lead, v_lead_staff);
      END IF;
    END IF;
    IF v_prospect IS NULL THEN
      v_prospect := public.intake_inquiry(
        left(COALESCE(p_call->>'business_name', p_call->>'customer_name', v_phone, 'Llamada IA'), 160),
        COALESCE(p_call->>'customer_name', ''),
        '',
        COALESCE(v_phone, ''),
        '',
        '',
        'ai_call',
        NULL,
        false,
        'elevenlabs:' || v_conversation,
        NULL
      );
    END IF;

    -- New and returning callers alike: fill only what is still empty.
    UPDATE public.prospects p
    SET contact_name = COALESCE(NULLIF(p.contact_name, ''), p_call->>'customer_name', ''),
        business_category = COALESCE(NULLIF(p.business_category, ''), p_call->>'business_type', ''),
        service_interest = COALESCE(NULLIF(p.service_interest, ''), left(p_call->>'reason', 160), ''),
        updated_at = now()
    WHERE p.id = v_prospect;
  END IF;

  INSERT INTO public.ai_call_requests (
    conversation_id, prospect_id, caller_phone, callback_phone, customer_name, business_name,
    business_type, reason, preferred_contact, preferred_time, consent, summary, call_started_at,
    call_duration_seconds, status, contact_email, call_outcome, transcript
  )
  VALUES (
    v_conversation, v_prospect, p_call->>'caller_phone', p_call->>'callback_phone',
    p_call->>'customer_name', p_call->>'business_name', p_call->>'business_type', p_call->>'reason',
    p_call->>'preferred_contact', p_call->>'preferred_time', (p_call->>'consent')::boolean,
    p_call->>'summary', (p_call->>'call_started_at')::timestamptz,
    (p_call->>'call_duration_seconds')::integer,
    CASE WHEN p_route THEN 'pending' ELSE 'canceled' END,
    COALESCE(p_call->>'contact_email', ''), v_outcome,
    left(p_call->>'transcript', 40000)
  )
  RETURNING id INTO v_id;

  -- Real interest: the caller goes to the top of the pipeline and their agent gets a
  -- follow-up, so the 10-minute call Anna promised actually happens.
  IF p_route AND v_interested AND v_prospect IS NOT NULL THEN
    UPDATE public.prospects
    SET stage = 'interested',
        email = COALESCE(NULLIF(p_call->>'contact_email', ''), email),
        updated_at = now()
    WHERE id = v_prospect;
    INSERT INTO public.followups (prospect_id, agent_id, kind, title, due_at)
    SELECT v_prospect, p.owner_id, 'callback',
           left('Seguimiento: mostró interés en la llamada a PLW — ' || p.business_name, 200),
           now() + interval '10 minutes'
    FROM public.prospects p
    WHERE p.id = v_prospect AND p.owner_id IS NOT NULL;
  END IF;

  RETURN v_id;
END;
$function$;
