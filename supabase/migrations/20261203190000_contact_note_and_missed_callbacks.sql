-- Owner, 2026-12-03: "make sure every warm lead gets called" and "don't let leads' calls ring out".
--
-- 1. An AI request is marked Completado only with how the customer was reached and a note.
-- 2. admin_uncontacted_ai_calls(): requests whose callback time (else 4 h after the call) has
--    passed with no contact recorded, for the admin's Resumen.
-- 3. handle_missed_calls(), every minute: an incoming call no agent answered and the AI
--    receptionist didn't take becomes a "Devolver llamada perdida" follow-up for the customer's
--    agent. A business Anna called becomes that agent's customer first, as when they answer.

ALTER TABLE public.ai_call_requests
  ADD COLUMN IF NOT EXISTS contact_method text CHECK (contact_method IN ('phone', 'whatsapp', 'email')),
  ADD COLUMN IF NOT EXISTS contact_note text CHECK (char_length(contact_note) <= 500);

-- Replaced, not overloaded: two versions would make the browser's two-argument call ambiguous.
DROP FUNCTION IF EXISTS public.set_ai_call_status(uuid, text);
CREATE FUNCTION public.set_ai_call_status(
  p_request_id uuid,
  p_status text,
  p_contact_method text DEFAULT NULL,
  p_contact_note text DEFAULT NULL
)
RETURNS void
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  v_me text := public.current_staff_id();
  v_prospect uuid;
  v_note text := btrim(COALESCE(p_contact_note, ''));
BEGIN
  SELECT r.prospect_id INTO v_prospect FROM public.ai_call_requests r WHERE r.id = p_request_id FOR UPDATE;
  IF NOT FOUND OR v_me IS NULL OR v_prospect IS NULL OR NOT public.can_access_prospect(v_prospect) THEN
    RAISE EXCEPTION 'No autorizado.' USING ERRCODE = '42501';
  END IF;
  IF p_status IS NULL OR p_status NOT IN ('pending', 'in_progress', 'completed', 'canceled') THEN
    RAISE EXCEPTION 'Estado no válido.';
  END IF;
  IF p_status = 'completed'
     AND (COALESCE(p_contact_method, '') NOT IN ('phone', 'whatsapp', 'email') OR char_length(v_note) < 10) THEN
    RAISE EXCEPTION 'Para completarla, indique cómo contactó al cliente y escriba una nota (al menos 10 caracteres).'
      USING ERRCODE = '22023';
  END IF;

  -- The note stays if the request is reopened: the contact still happened.
  UPDATE public.ai_call_requests
  SET status = p_status, status_by = v_me, status_at = now(),
      contact_method = CASE WHEN p_status = 'completed' THEN p_contact_method ELSE contact_method END,
      contact_note = CASE WHEN p_status = 'completed' THEN left(v_note, 500) ELSE contact_note END
  WHERE id = p_request_id;
END;
$$;
REVOKE EXECUTE ON FUNCTION public.set_ai_call_status(uuid, text, text, text) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.set_ai_call_status(uuid, text, text, text) TO authenticated;

-- Due = the earliest callback after the call (Anna's agreed time, the agent's own follow-up or
-- a missed call back), else 4 hours after the call. Only what fell due in the last 7 days,
-- so the November requests from before the rule don't bury this week's.
CREATE OR REPLACE FUNCTION public.admin_uncontacted_ai_calls()
RETURNS TABLE (
  request_id uuid, prospect_id uuid, business_name text, phone text,
  owner_id text, status text, due_at timestamptz
)
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = ''
AS $$
  SELECT r.id, r.prospect_id, COALESCE(NULLIF(r.business_name, ''), p.business_name),
         COALESCE(r.callback_phone, r.caller_phone), p.owner_id, r.status, d.due
  FROM public.ai_call_requests r
  JOIN public.prospects p ON p.id = r.prospect_id
  CROSS JOIN LATERAL (
    SELECT COALESCE(min(f.due_at), r.call_started_at + interval '4 hours') AS due
    FROM public.followups f
    WHERE f.prospect_id = r.prospect_id AND f.kind = 'callback' AND f.due_at > r.call_started_at
  ) d
  WHERE public.is_admin()
    AND r.status <> 'canceled' AND r.contact_note IS NULL
    AND d.due <= now() AND d.due > now() - interval '7 days'
  ORDER BY d.due
$$;
REVOKE EXECUTE ON FUNCTION public.admin_uncontacted_ai_calls() FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.admin_uncontacted_ai_calls() TO authenticated;

-- NULL until handle_missed_calls judges the call.
ALTER TABLE public.asterisk_calls ADD COLUMN IF NOT EXISTS missed boolean;

CREATE OR REPLACE FUNCTION public.handle_missed_calls(p_now timestamptz DEFAULT now())
RETURNS integer
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  a public.asterisk_calls%ROWTYPE;
  v_key text;
  v_missed boolean;
  v_prospect uuid;
  v_owner text;
  v_name text;
  v_lead uuid;
  v_made integer := 0;
BEGIN
  -- The phone server names an agent on an incoming call only when that agent answered.
  -- Judged 5 minutes on, when the AI receptionist's report has arrived if she took the call.
  FOR a IN
    SELECT * FROM public.asterisk_calls c
    WHERE c.missed IS NULL AND c.received_at <= p_now - interval '5 minutes'
    ORDER BY c.started_at
    FOR UPDATE SKIP LOCKED
  LOOP
    v_key := public.phone_key(a.number);
    v_missed := a.direction = 'inbound' AND a.staff_id IS NULL AND NOT EXISTS (
      SELECT 1 FROM public.ai_call_requests r
      WHERE public.phone_key(r.caller_phone) = v_key
        AND r.call_started_at BETWEEN a.started_at - interval '2 minutes' AND a.started_at + interval '10 minutes'
    );
    UPDATE public.asterisk_calls SET missed = v_missed WHERE unique_id = a.unique_id;

    -- Older calls only get the verdict; their follow-up would be days late.
    CONTINUE WHEN NOT v_missed OR a.started_at <= p_now - interval '3 days' OR char_length(v_key) < 8;
    -- An agent already called the number back, or answered a later try.
    CONTINUE WHEN EXISTS (
      SELECT 1 FROM public.asterisk_calls x
      WHERE x.staff_id IS NOT NULL AND x.started_at > a.started_at AND public.phone_key(x.number) = v_key
    );

    -- ponytail: phone_key scans prospects and us_leads; index a normalized phone column if they grow.
    SELECT p.id, p.owner_id, p.business_name INTO v_prospect, v_owner, v_name
    FROM public.prospects p
    WHERE NOT p.is_test AND public.phone_key(p.phone) = v_key
    ORDER BY (p.owner_id IS NOT NULL) DESC, p.created_at DESC
    LIMIT 1;
    IF v_prospect IS NULL THEN
      SELECT l.id, c.staff_id INTO v_lead, v_owner
      FROM public.us_leads l
      JOIN public.us_calls c ON c.lead_id = l.id
      WHERE l.dest = 'us' AND public.phone_key(l.phone_e164) = v_key
        AND NOT c.is_test AND c.staff_id IS NOT NULL
      ORDER BY c.created_at DESC
      LIMIT 1;
      -- A stranger: the admin sees the call under Llamadas perdidas.
      CONTINUE WHEN v_lead IS NULL;
      v_prospect := public.us_lead_to_customer(v_lead, v_owner);
      SELECT p.owner_id, p.business_name INTO v_owner, v_name FROM public.prospects p WHERE p.id = v_prospect;
    END IF;
    -- A customer nobody owns yet is still in the assignment queue.
    CONTINUE WHEN v_owner IS NULL;

    -- One open item per customer, however many times they rang.
    IF NOT EXISTS (
      SELECT 1 FROM public.followups f
      WHERE f.prospect_id = v_prospect AND NOT f.completed AND f.title LIKE 'Devolver llamada perdida%'
    ) THEN
      INSERT INTO public.followups (prospect_id, agent_id, kind, title, due_at)
      VALUES (v_prospect, v_owner, 'callback', left('Devolver llamada perdida: ' || v_name, 200), a.started_at);
      v_made := v_made + 1;
    END IF;
  END LOOP;
  RETURN v_made;
END;
$$;
REVOKE EXECUTE ON FUNCTION public.handle_missed_calls(timestamptz) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.handle_missed_calls(timestamptz) TO service_role;

SELECT cron.schedule('plw-missed-calls', '* * * * *', 'SELECT public.handle_missed_calls()');
