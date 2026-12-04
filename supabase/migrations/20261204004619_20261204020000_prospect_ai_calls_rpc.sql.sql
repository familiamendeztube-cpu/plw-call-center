/*
# All AI calls of one prospect — column order fix (fix 4)

1. Purpose
- Same function; the final SELECT now lists columns in the function's declared
  order (id, kind, started_at, ...), which RETURN QUERY requires.
- Returns every AI call of a prospect (Anna's outbound by phone or origin lead,
  remarcador by prospect or phone, inbound receptionist by prospect or phone),
  newest first, access-checked with can_access_prospect.
- Read-only, SECURITY DEFINER, fixed search_path, EXECUTE for authenticated only.
*/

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

    -- Inbound receptionist calls, by prospect or phone.
    SELECT a.id, 'entrante'::text, a.call_started_at, a.call_outcome, a.summary,
           a.transcript, a.conversation_id, a.call_duration_seconds
    FROM public.ai_call_requests a
    WHERE a.conversation_id IS NOT NULL
      AND (a.prospect_id = p_prospect_id
           OR public.us_normalize_phone(a.caller_phone) = v_phone
           OR public.us_normalize_phone(a.callback_phone) = v_phone)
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
