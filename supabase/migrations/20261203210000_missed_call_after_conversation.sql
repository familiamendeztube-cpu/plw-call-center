-- Owner, 2026-12-03: Alejandro had already reached the people the first missed-call sweep put
-- on his Hoy list. Two of them (Plomero al instante, Carlos El Plomero) he had just talked to:
-- their next try a minute after the conversation rang out. A ring-out within 30 minutes of an
-- agent's conversation with the number is now judged missed but makes no follow-up.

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
    -- An agent talked with the number just before, called it back, or answered a later try.
    CONTINUE WHEN EXISTS (
      SELECT 1 FROM public.asterisk_calls x
      WHERE x.staff_id IS NOT NULL AND x.started_at > a.started_at - interval '30 minutes' AND public.phone_key(x.number) = v_key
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
