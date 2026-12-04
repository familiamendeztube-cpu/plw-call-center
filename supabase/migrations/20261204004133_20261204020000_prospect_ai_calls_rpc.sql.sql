/*
# All AI calls of one prospect (audios and full transcripts panel)

1. Purpose
- The customer file (administrator and the assigned agent) must show EVERY AI call
  tied to that prospect, linked by phone or by lead:
  - Anna's outbound US dialer calls (`us_calls`, admin-only table).
  - Remarcador calls (`prospect_remarker_calls`, service-role only, no grants).
  - Inbound receptionist calls (`ai_call_requests`, already readable by the owner).
- One SECURITY DEFINER function is the single door: the browser needs no grants on
  the admin-only tables (same pattern as the remarcador panel).

2. New function
- `prospect_ai_calls(p_prospect_id uuid)` returns rows of:
  id, kind ('saliente' | 'remarcador' | 'entrante'), started_at, outcome, summary,
  transcript (text), conversation_id, call_duration_seconds.
- Matching for Anna's US calls: same phone (`us_normalize_phone` on both sides) OR the
  prospect's originating lead (`us_calls.lead_id` -> the lead the prospect came from).
  Remarcador rows match by prospect_id or phone. Receptionist rows by prospect_id or
  phone. Access check reuses `can_access_prospect` (admin or the assigned agent).
- Security: SECURITY DEFINER with a fixed search_path; EXECUTE granted to
  `authenticated` only (revoked from PUBLIC/anon); RLS still guards the underlying
  tables for anything else.

3. Notes
- Read-only. No data changes. No new tables.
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

  SELECT public.us_normalize_phone(phone), (p.lead_id)
  INTO v_phone, v_lead_id
  FROM (
    SELECT pr.phone, NULL::uuid AS lead_id
    FROM public.prospects pr WHERE pr.id = p_prospect_id
  ) p;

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
