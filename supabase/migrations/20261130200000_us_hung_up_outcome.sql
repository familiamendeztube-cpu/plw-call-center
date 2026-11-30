/*
  US calls: every finished call gets an outcome (owner, 2026-11-30).

  68 of the first 314 US calls had no outcome: a person answered and the call ended before
  ElevenLabs' analysis picked a code. The dialer now writes HUNG_UP for those (us-dialer
  usFallbackOutcome) and keeps ElevenLabs' termination reason in us_calls.details.ended_by, so a
  hang-up can be told from a dropped line.

  1. claim_us_call: HUNG_UP counts as "no conversation", exactly like the NULL outcome it
     replaces, so those leads keep their one more try on a later day (20261127170000). The body
     is the live function (checked 2026-11-30) with 'HUNG_UP' added to that list; nothing else.
  2. Backfill: completed calls with no outcome get HUNG_UP when a person said something, else
     NO_ANSWER, with the matching ended_reason.
*/

CREATE OR REPLACE FUNCTION public.claim_us_call(p_now timestamp with time zone DEFAULT now())
 RETURNS jsonb
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public', 'pg_temp'
AS $function$
DECLARE
  v_runtime public.us_dialer_runtime%ROWTYPE;
  v_lead public.us_leads%ROWTYPE;
  v_lead_id uuid;
  v_call uuid;
  -- The campaign owner of record; Anna's agreed callbacks land on his Hoy list.
  v_staff text := 'agent-2';
BEGIN
  -- Same lock as claim_tourism_call and reserve_tourism_test: one claim at a time on the line.
  PERFORM pg_advisory_xact_lock(72104104);
  SELECT * INTO v_runtime FROM public.us_dialer_runtime WHERE id = 1 FOR UPDATE;
  IF v_runtime.paused OR NOT v_runtime.scheduler_ready OR v_runtime.provider_agent_id IS NULL
     OR v_runtime.caller_e164 IS NULL
     OR v_runtime.config_verified_at IS NULL THEN
    RETURN NULL;
  END IF;
  -- Up to max_lines US calls at once. The Costa Rica dialers are stopped (outbound is US-only).
  IF (SELECT count(*) FROM public.us_calls WHERE state IN ('reserved', 'started', 'uncertain'))
     >= v_runtime.max_lines THEN
    RETURN NULL;
  END IF;
  IF v_runtime.checked_at IS DISTINCT FROM (p_now AT TIME ZONE 'America/Los_Angeles')::date THEN
    UPDATE public.us_dialer_runtime
    SET checked_at = (p_now AT TIME ZONE 'America/Los_Angeles')::date, dialed_today = 0
    WHERE id = 1;
    v_runtime.dialed_today := 0;
  END IF;
  IF v_runtime.dialed_today >= v_runtime.daily_cap THEN
    RETURN NULL;
  END IF;

  -- Fresh leads first, then one more try on a later day for leads that reached no conversation;
  -- always inside each business's calling hours. An agreed callback is Alejandro's (a follow-up
  -- on his Hoy list, made by us_call_to_customer); Anna never redials it.
  SELECT l.id INTO v_lead_id
  FROM public.us_leads l
  JOIN public.us_campaigns c ON c.id = l.campaign_id
  CROSS JOIN LATERAL (
    SELECT count(*) AS calls,
           count(*) FILTER (
             WHERE NOT (
               x.state IN ('failed', 'cancelled')
               OR (x.state = 'completed'
                   AND (x.outcome IS NULL
                        OR x.outcome IN ('VOICEMAIL', 'NO_ANSWER', 'IVR_NO_HUMAN', 'TECHNICAL_FAILURE', 'HUNG_UP')))
             )
             OR COALESCE(x.error, '') LIKE '%(SIP 404)%'
           ) AS final_calls,
           max(x.created_at) AS last_at
    FROM public.us_calls x
    WHERE x.lead_id = l.id
  ) h
  WHERE c.name = 'EE. UU. · Negocios en español' AND l.dest = 'us'
    AND (
      h.calls = 0
      OR (h.calls = 1 AND h.final_calls = 0
          -- last_call_at is stamped by every claim with the claim's time.
          AND (p_now AT TIME ZONE COALESCE(NULLIF(l.timezone, ''), 'America/Los_Angeles'))::date
              > (COALESCE(l.last_call_at, h.last_at) AT TIME ZONE COALESCE(NULLIF(l.timezone, ''), 'America/Los_Angeles'))::date)
    )
    AND NOT EXISTS (SELECT 1 FROM public.us_callbacks cb WHERE cb.lead_id = l.id AND cb.status = 'pending')
    AND NOT EXISTS (SELECT 1 FROM public.ai_outbound_do_not_call d WHERE d.phone = l.phone_e164)
    -- Already a customer (it called back, texted, or an agent added it): an agent follows up.
    AND NOT EXISTS (
      SELECT 1 FROM public.prospects p
      WHERE NOT p.is_test AND public.phone_key(p.phone) = public.phone_key(l.phone_e164)
    )
    AND public.us_window_open(l.timezone, p_now, v_runtime.allowed_from, v_runtime.allowed_to)
  ORDER BY h.calls, l.created_at, l.id
  LIMIT 1;
  IF NOT FOUND THEN
    RETURN NULL;
  END IF;

  SELECT * INTO v_lead FROM public.us_leads WHERE id = v_lead_id;
  INSERT INTO public.us_calls (lead_id, campaign_id, staff_id, phone, provider_agent_id, is_test)
  VALUES (v_lead.id, v_lead.campaign_id, v_staff, v_lead.phone_e164, v_runtime.provider_agent_id, false)
  RETURNING id INTO v_call;
  UPDATE public.us_leads SET last_call_at = p_now, updated_at = now() WHERE id = v_lead.id;
  UPDATE public.us_dialer_runtime SET dialed_today = dialed_today + 1 WHERE id = 1;
  RETURN jsonb_build_object(
    'call', jsonb_build_object('id', v_call, 'phone', v_lead.phone_e164,
                               'provider_agent_id', v_runtime.provider_agent_id,
                               'is_test', false, 'staff_id', v_staff, 'lead_id', v_lead.id),
    'lead', jsonb_build_object('id', v_lead.id, 'business_name', v_lead.business_name,
                               'contact_name', v_lead.contact_name, 'business_type', v_lead.business_type,
                               'timezone', v_lead.timezone)
  );
END $function$;

UPDATE public.us_calls c
SET outcome = v.outcome,
    ended_reason = CASE v.outcome WHEN 'HUNG_UP' THEN 'human' ELSE 'technical' END
FROM (
  SELECT x.id,
         CASE WHEN EXISTS (
           SELECT 1 FROM jsonb_array_elements(CASE WHEN jsonb_typeof(x.transcript) = 'array' THEN x.transcript ELSE '[]'::jsonb END) t
           WHERE t->>'role' = 'user' AND btrim(coalesce(t->>'message', ''), E' .…\t\n') <> ''
         ) THEN 'HUNG_UP' ELSE 'NO_ANSWER' END AS outcome
  FROM public.us_calls x
  WHERE x.state = 'completed' AND x.outcome IS NULL AND NOT x.is_test
) v
WHERE c.id = v.id;
