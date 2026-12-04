/*
# Voicemails: labeled VOICEMAIL again, and never redialed (2026-12-04)

1. Why
   - Bolt's c6 change (12-04 01:41 UTC) replaced VOICEMAIL with SCREENED in the list of codes Anna's
     analysis may pick. From 12-04 02h UTC voicemails were labeled NO_ANSWER or IVR_NO_HUMAN
     (ElevenLabs still reported call_result = 'voicemail'). The us-dialer function (c10-2) offers
     VOICEMAIL again and relabels such calls itself; this fixes the rows saved before it.
   - Owner, 2026-12-04: do not redial voicemails. Before, a voicemail was retried up to 3 attempts
     on later weekdays (7:30-9, 12-13, 17-18 local); credits are running out too fast.

2. What changes
   - us_calls: completed, non-test calls with details.call_result = 'voicemail' and outcome
     NO_ANSWER / IVR_NO_HUMAN / TECHNICAL_FAILURE become VOICEMAIL (ended_reason 'voicemail').
     The old label is kept in details.relabeled_from. SCREENED, WRONG_NUMBER, DO_NOT_CALL and real
     conversations are not touched.
   - claim_us_call: same as the live definition (20261204073000 c8), plus one rule: a lead with any
     completed voicemail call (outcome VOICEMAIL or call_result 'voicemail') is never dialed again.
     No-answer, hung-up, call-screener and technical-failure leads keep their retries.

3. Safety
   - Idempotent: the UPDATE only matches rows still carrying a machine mislabel; the function is a
     CREATE OR REPLACE with the same signature and grants. No dialer pause, no deletes.
*/

UPDATE public.us_calls
SET outcome = 'VOICEMAIL',
    ended_reason = 'voicemail',
    details = details || jsonb_build_object('relabeled_from', outcome)
WHERE NOT is_test
  AND state = 'completed'
  AND details->>'call_result' = 'voicemail'
  AND outcome IN ('NO_ANSWER', 'IVR_NO_HUMAN', 'TECHNICAL_FAILURE');

CREATE OR REPLACE FUNCTION public.claim_us_call(p_now timestamp with time zone DEFAULT now())
 RETURNS jsonb
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public', 'pg_temp'
AS $$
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

-- Owner urgent pass 2026-12-03: every lead's call counts in ONE scan of us_calls.
-- Owner c6 (2026-12-04): SCREENED (call screener, nobody came on) is retryable like VOICEMAIL.
-- Owner c8 (2026-12-04, punto 11): NOT_SPANISH_SPEAKER y RECEPTIONIST_CONTACT (el negocio
-- contestó con su propia IA/recepcionista automática) cuentan también.
WITH calls_by_lead AS (
SELECT x.lead_id,
count(*) AS calls,
count(*) FILTER (
WHERE NOT (
x.state IN ('failed', 'cancelled')
OR (x.state = 'completed'
AND (x.outcome IS NULL
OR x.outcome IN ('VOICEMAIL', 'SCREENED', 'NO_ANSWER', 'IVR_NO_HUMAN', 'TECHNICAL_FAILURE', 'HUNG_UP')))
)
) AS final_calls,
max(x.created_at) AS last_at,
count(*) FILTER (WHERE x.state = 'completed' AND x.outcome = 'NOT_SPANISH_SPEAKER') AS not_spanish,
count(*) FILTER (WHERE x.state = 'completed' AND x.outcome = 'IVR_NO_HUMAN') AS ivr_calls,
count(*) FILTER (WHERE x.state = 'completed' AND x.outcome = 'RECEPTIONIST_CONTACT') AS own_ai,
-- 2026-12-04 (owner): a voicemail is never redialed. ElevenLabs' own line result counts too, so a
-- voicemail the model labeled NO_ANSWER / IVR_NO_HUMAN (12-04 c6 bug) is caught as well.
count(*) FILTER (WHERE x.state = 'completed' AND (x.outcome = 'VOICEMAIL' OR x.details->>'call_result' = 'voicemail')) AS voicemail_calls
FROM public.us_calls x
GROUP BY x.lead_id
),
candidates AS (
SELECT l.id,
COALESCE(h.calls, 0) AS calls,
l.priority_score,
l.created_at,
t.local_time,
-- Owner c8 (punto 11): la franja donde más dueños contestan va primero dentro de su grupo.
CASE WHEN t.local_time BETWEEN '08:00'::time AND '11:30'::time THEN 1 ELSE 0 END AS morning_bonus
FROM public.us_leads l
JOIN public.us_campaigns c ON c.id = l.campaign_id
LEFT JOIN calls_by_lead h ON h.lead_id = l.id
CROSS JOIN LATERAL (
SELECT
((p_now AT TIME ZONE COALESCE(NULLIF(l.timezone, ''), 'America/Los_Angeles')))::time AS local_time,
((p_now AT TIME ZONE COALESCE(NULLIF(l.timezone, ''), 'America/Los_Angeles')))::date AS local_day,
extract(isodow FROM (p_now AT TIME ZONE COALESCE(NULLIF(l.timezone, ''), 'America/Los_Angeles')))::int AS local_dow
) t
WHERE c.name = 'EE. UU. · Negocios en español' AND l.dest = 'us'
AND COALESCE(l.excluded_reason, '') = ''
-- A lead whose latest finished call was answered in English (no Spanish) is never dialed.
AND COALESCE(h.not_spanish, 0) = 0
-- Owner c8 (punto 11): UN menú automático con nadie ("press 1") y ya no se marca. La IA
-- propia del negocio (RECEPTIONIST_CONTACT) tampoco. DECISION_MAKER_UNAVAILABLE sigue
-- siendo reintentable (final_calls la cuenta como conversación, como antes).
AND COALESCE(h.ivr_calls, 0) < 1
AND COALESCE(h.own_ai, 0) = 0
-- Owner 2026-12-04: one voicemail and the lead is done (no later-day retry).
AND COALESCE(h.voicemail_calls, 0) = 0
AND (
-- Fresh: the dialing window.
(COALESCE(h.calls, 0) = 0
AND public.us_window_open(l.timezone, p_now, v_runtime.allowed_from, v_runtime.allowed_to))
-- Retry: a later day, at most 3 attempts, owner pickup strips only.
-- WRONG_NUMBER and DO_NOT_CALL never get here (final outcome / exclusion list).
OR (h.calls BETWEEN 1 AND 2 AND h.final_calls = 0
AND t.local_day > (COALESCE(l.last_call_at, h.last_at)
AT TIME ZONE COALESCE(NULLIF(l.timezone, ''), 'America/Los_Angeles'))::date
AND t.local_dow <= 5
AND ((t.local_time >= '07:30'::time AND t.local_time < '09:00'::time)
OR (t.local_time >= '12:00'::time AND t.local_time < '13:00'::time)
OR (t.local_time >= '17:00'::time AND t.local_time < '18:00'::time)))
)
AND NOT EXISTS (SELECT 1 FROM public.us_callbacks cb WHERE cb.lead_id = l.id AND cb.status = 'pending')
AND NOT EXISTS (SELECT 1 FROM public.ai_outbound_do_not_call d WHERE d.phone = l.phone_e164)
-- Already a customer (it called back, texted, or an agent added it): an agent follows up.
AND NOT EXISTS (
SELECT 1 FROM public.prospects p
WHERE NOT p.is_test AND public.phone_key(p.phone) = public.phone_key(l.phone_e164)
)
)
SELECT id INTO v_lead_id
FROM candidates
ORDER BY calls,
morning_bonus DESC,
priority_score DESC,
local_time DESC,
created_at, id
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
'timezone', v_lead.timezone,
'source', v_lead.consent_ref, 'source_note', v_lead.consent_ref_note)
);
END $$;

REVOKE EXECUTE ON FUNCTION public.claim_us_call(timestamptz) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.claim_us_call(timestamptz) TO service_role;
