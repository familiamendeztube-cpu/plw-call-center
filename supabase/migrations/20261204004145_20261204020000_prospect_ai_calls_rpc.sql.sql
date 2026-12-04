/*
# All AI calls of one prospect — link by the prospect's origin lead (fix)

1. Purpose
- `us_lead_to_customer` stamps prospects that came from a US lead with the
  idempotency key 'us:<lead id>' (and matches by phone_key). That is the reliable
  link between a prospect and Anna's outbound `us_calls.lead_id` — the live table has
  no prospect_id column on us_leads. This revision matches by that key or by phone.

2. Modified function
- `prospect_ai_calls(uuid)`: same shape and security; only the lead linkage changes.
- Read-only, SECURITY DEFINER, fixed search_path, authenticated only.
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
  SELECT NULLIF(right(p.idempotency_key, -3), '')::uuid
  INTO v_lead_id
  FROM public.prospects pr2, LATERAL (
    SELECT CASE WHEN pr2.idempotency_key LIKE 'us:%'
                THEN substring(pr2.idempotency_key from 4)
                ELSE NULL END AS id
  ) p
  WHERE pr2.id = p_prospect_id;

  RETURN QUERY
  -- Anna's outbound US calls, by phone or by the lead the prospect came from.
  SELECT c.id, 'saliente'::text, c.created_at, c.outcome, c.summary,
         CASE WHEN c.transcript IS NULL OR c.transcript::text IN ('', '[]')
              THEN NULL
              ELSE left(c.transcript::text, 40000) END,
         c.conversation_id,
         NULL::integer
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

  ORDER BY started_at DESC;
END
$$;

REVOKE EXECUTE ON FUNCTION public.prospect_ai_calls(uuid) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.prospect_ai_calls(uuid) TO authenticated;
