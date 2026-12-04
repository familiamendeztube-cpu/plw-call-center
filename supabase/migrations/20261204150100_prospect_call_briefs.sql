/*
# Lo que pasó en la llamada con Anna, para el agente (2026-12-04)

1. Resumen
   - Los interesados que deja Anna le llegaban al agente como un chat vacío. Ahora la ficha y
     "Mis prospectos" muestran lo que pasó en la llamada (resumen, qué le interesó, objeciones,
     correo, hora acordada, si aceptó el texto con el número de demo) y el siguiente paso.
   - Nueva función `prospect_call_briefs(p_prospect_id)`: por cada prospecto, la llamada de Anna
     (EE. UU.) que más dice de él: la última con interés (o con hora acordada) y, si no hay,
     la última en que habló una persona. Sin p_prospect_id devuelve las de los prospectos del
     agente que la llama (una sola consulta para toda la lista "Mis prospectos").
   - `prospect_ai_calls`: cada llamada de Anna salía dos veces en la ficha, una como saliente y
     otra como "Llamada entrante a Anna", porque `us_call_to_customer` guarda la misma llamada
     también como solicitud. La solicitud con la misma conversación que una llamada de Anna ya
     no se repite.

2. Seguridad
   - Ambas funciones son de solo lectura, SECURITY DEFINER con search_path fijo, y revisan el
     acceso: con p_prospect_id, `can_access_prospect` (dueño o administrador); sin él, solo los
     prospectos cuyo dueño es quien llama. EXECUTE solo para authenticated.
*/

CREATE OR REPLACE FUNCTION public.prospect_call_briefs(p_prospect_id uuid DEFAULT NULL)
RETURNS TABLE (
  prospect_id uuid,
  call_id uuid,
  called_at timestamptz,
  outcome text,
  summary text,
  details jsonb,
  timezone text
)
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
#variable_conflict use_column
DECLARE
  v_staff text := public.current_staff_id();
BEGIN
  IF v_staff IS NULL
     OR (p_prospect_id IS NOT NULL AND NOT public.can_access_prospect(p_prospect_id)) THEN
    RAISE EXCEPTION 'No autorizado.' USING ERRCODE = '42501';
  END IF;

  RETURN QUERY
  SELECT p.id, best.id, best.created_at, best.outcome, best.summary, best.details, best.timezone
  FROM public.prospects p
  CROSS JOIN LATERAL (
    SELECT c.id, c.created_at, c.outcome, c.summary, c.details,
           COALESCE(NULLIF(l.timezone, ''), 'America/Los_Angeles') AS timezone
    FROM public.us_calls c
    LEFT JOIN public.us_leads l ON l.id = c.lead_id
    WHERE NOT c.is_test
      AND c.state = 'completed'
      AND c.ended_reason = 'human'
      AND c.conversation_id IS NOT NULL
      -- The lead the prospect came from ('us:<lead id>'), or the same number.
      AND ((p.idempotency_key LIKE 'us:%' AND c.lead_id::text = substring(p.idempotency_key FROM 4))
           OR c.phone = public.us_normalize_phone(p.phone))
    ORDER BY (COALESCE(c.outcome IN (
                'APPOINTMENT_CONFIRMED', 'INTERESTED_FOLLOW_UP', 'EMAIL_INFO_REQUESTED',
                'CALLBACK_REQUESTED', 'DEMO_SCHEDULED'), false)
              OR COALESCE(c.details->>'callback_confirmed', '') = 'true') DESC,
             c.created_at DESC
    LIMIT 1
  ) best
  WHERE CASE WHEN p_prospect_id IS NULL THEN p.owner_id = v_staff ELSE p.id = p_prospect_id END;
END
$$;

REVOKE EXECUTE ON FUNCTION public.prospect_call_briefs(uuid) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.prospect_call_briefs(uuid) TO authenticated;

-- Same function as 20261204020000 (fix 4), except that a request saved from one of Anna's
-- outbound calls (same conversation) is no longer listed a second time as an inbound call.
CREATE OR REPLACE FUNCTION public.prospect_ai_calls(p_prospect_id uuid)
RETURNS TABLE (
  id uuid,
  kind text,
  started_at timestamptz,
  outcome text,
  summary text,
  transcript text,
  conversation_id text,
  call_duration_seconds integer
)
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  v_phone text;
  v_lead_id uuid;
BEGIN
  IF NOT public.can_access_prospect(p_prospect_id) THEN
    RAISE EXCEPTION 'No autorizado.';
  END IF;

  SELECT public.us_normalize_phone(pr.phone)
  INTO v_phone
  FROM public.prospects pr WHERE pr.id = p_prospect_id;

  -- Prospects born from a US lead carry 'us:<lead id>'; that is the lead link.
  SELECT substring(pr.idempotency_key from 4)::uuid
  INTO v_lead_id
  FROM public.prospects pr
  WHERE pr.id = p_prospect_id AND pr.idempotency_key LIKE 'us:%';

  RETURN QUERY
  WITH every_call AS (
    -- Anna's outbound US calls, by phone or by the lead the prospect came from.
    SELECT c.id, 'saliente'::text AS call_kind, c.created_at AS call_at, c.outcome, c.summary,
           CASE WHEN c.transcript IS NULL OR c.transcript::text IN ('', '[]')
                THEN NULL
                ELSE left(c.transcript::text, 40000) END AS call_transcript,
           c.conversation_id,
           NULL::integer AS duration
    FROM public.us_calls c
    WHERE c.conversation_id IS NOT NULL
      AND (c.phone = v_phone OR (v_lead_id IS NOT NULL AND c.lead_id = v_lead_id))

    UNION ALL

    -- Remarcador calls, by prospect or phone.
    SELECT r.id, 'remarcador'::text, r.created_at, r.outcome, NULL,
           NULL, r.conversation_id, NULL::integer
    FROM public.prospect_remarker_calls r
    WHERE r.conversation_id IS NOT NULL
      AND (r.prospect_id = p_prospect_id OR r.phone = v_phone)

    UNION ALL

    -- Inbound receptionist calls, by prospect or phone. A request that us_call_to_customer
    -- saved from one of Anna's outbound calls is that same call: it is listed above already.
    SELECT a.id, 'entrante'::text, a.call_started_at, a.call_outcome, a.summary,
           a.transcript, a.conversation_id, a.call_duration_seconds
    FROM public.ai_call_requests a
    WHERE a.conversation_id IS NOT NULL
      AND (a.prospect_id = p_prospect_id
           OR public.us_normalize_phone(a.caller_phone) = v_phone
           OR public.us_normalize_phone(a.callback_phone) = v_phone)
      AND NOT EXISTS (SELECT 1 FROM public.us_calls u WHERE u.conversation_id = a.conversation_id)
  )
  SELECT every_call.id, every_call.call_kind, every_call.call_at, every_call.outcome,
         every_call.summary, every_call.call_transcript, every_call.conversation_id,
         every_call.duration
  FROM every_call
  ORDER BY every_call.call_at DESC;
END
$$;

REVOKE EXECUTE ON FUNCTION public.prospect_ai_calls(uuid) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.prospect_ai_calls(uuid) TO authenticated;
