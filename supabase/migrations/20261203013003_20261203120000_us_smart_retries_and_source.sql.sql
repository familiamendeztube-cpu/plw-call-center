/*
# US dialer conversion pass: smart retry strips, 3-attempt cap, real lead source

1. Summary
   Owner's 2026-12-03 analysis of the 731 calls: only ~181 reached a person and 108 hung up.
   Conversion changes for tomorrow's session, WITHOUT resuming or dialing anything now:

2. Changed function: `public.claim_us_call(timestamptz)`
   - SMART RETRIES (owner request 7): leads that gave voicemail or no answer get ONE more
     try on a LATER day, but now at the times owners actually pick up: 07:30-09:00,
     12:00-13:00 or 17:00-18:00 in the LEAD's own time zone (weekdays only). Fresh leads
     keep the normal window (allowed_from/allowed_to, 09:00-17:00 local).
   - AT MOST 3 ATTEMPTS per lead: the retry branch now admits leads with 1 or 2 prior
     attempts (it was exactly 1), as long as none of them reached a conversation.
   - The claim response's lead JSON now carries `source` and `source_note`
     (us_leads.consent_ref / consent_ref_note) so the runner tells Anna where the lead was
     really found: El Clasificado only when true (owner request 3).
   - Ordering unchanged: fresh first, east coast first.
3. Data backfill
   - Every non-test call whose outcome was DO_NOT_CALL now lands in
     `ai_outbound_do_not_call` ("Pidió no llamar en llamada (DO_NOT_CALL)") so those leads
     are NEVER dialed again, even if the real-time upsert failed (owner request 7). The
     unique index on phone makes re-runs harmless.
4. Security
   - No grant, RLS or policy change: the function keeps its EXECUTE grants (service_role
     runner only) and every table keeps its current policies.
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

-- Fresh leads first (normal window, 09:00-17:00 the lead's own zone), then smart retries:
-- a lead that reached no conversation gets another day, at most THREE attempts, and only in
-- the strips when owners pick up (07:30-09:00, 12:00-13:00, 17:00-18:00 local, weekdays).
-- Inside the fresh group the EAST coast goes first: its local clock is ahead, so its window
-- opens first. An agreed callback is Alejandro's (a follow-up on his Hoy list, made by
-- us_call_to_customer); Anna never redials it. Invalid numbers (404/604) carry an
-- excluded_reason and are skipped.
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
) AS final_calls,
max(x.created_at) AS last_at
FROM public.us_calls x
WHERE x.lead_id = l.id
) h
CROSS JOIN LATERAL (
SELECT
((p_now AT TIME ZONE COALESCE(NULLIF(l.timezone, ''), 'America/Los_Angeles'))::date) AS local_day,
((p_now AT TIME ZONE COALESCE(NULLIF(l.timezone, ''), 'America/Los_Angeles')))::time AS local_time,
extract(isodow FROM (p_now AT TIME ZONE COALESCE(NULLIF(l.timezone, ''), 'America/Los_Angeles')))::int AS local_dow
) t
WHERE c.name = 'EE. UU. · Negocios en español' AND l.dest = 'us'
AND COALESCE(l.excluded_reason, '') = ''
AND (
-- Fresh: the dialing window.
(h.calls = 0
 AND public.us_window_open(l.timezone, p_now, v_runtime.allowed_from, v_runtime.allowed_to))
-- Retry: a later day, at most 3 attempts, owner pickup strips only.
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
ORDER BY h.calls,
(p_now AT TIME ZONE COALESCE(NULLIF(l.timezone, ''), 'America/Los_Angeles'))::time DESC,
l.created_at, l.id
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
END $function$;

-- Owner request 7: DO_NOT_CALL outcomes must exclude the lead forever. The runner already
-- upserts these live; this backfill closes any gap from yesterday's batch.
INSERT INTO public.ai_outbound_do_not_call (phone, reason)
SELECT DISTINCT c.phone, 'Pidió no llamar en llamada (DO_NOT_CALL)'
FROM public.us_calls c
WHERE c.outcome = 'DO_NOT_CALL' AND c.is_test = false AND c.phone LIKE '+1%'
ON CONFLICT (phone) DO NOTHING;
