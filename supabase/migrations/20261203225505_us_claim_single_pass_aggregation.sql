/*
# claim_us_call: one-pass call aggregation (owner urgent pass 2026-12-03, "always 10 lines")

1. Plain-English explanation
   - Each claim took ~13 s because, for EVERY candidate lead, the function re-scanned the whole
     us_calls table twice (per-lead counts and the NOT_SPANISH_SPEAKER exclusion). With 7,592
     candidate leads that is ~15,000 full scans per claim, and claims run serialized under an
     advisory lock — so the tick dispatched one call while 9 lines sat idle.
   - This rewrite aggregates ALL leads' call counts (calls, final_calls, last_at, and the
     not-spanish flag) in ONE scan of us_calls, then filters candidates with the identical
     business rules.
2. Business rules preserved EXACTLY (owner passes 2026-12-02/03)
   - Advisory lock 72104104, runtime row FOR UPDATE, paused/unverified gating, max_lines cap
     over ('reserved','started','uncertain'), Pacific-date daily reset, daily_cap.
   - Fresh leads in the dialing window (us_window_open with allowed_from/allowed_to) first;
     retries (1-2 calls, final_calls=0) the NEXT day, weekdays only, in the pickup strips
     07:30-09:00 / 12:00-13:00 / 17:00-18:00 local.
   - Exclusions: a completed NOT_SPANISH_SPEAKER call, pending callbacks, DNC, existing
     customers (phone_key match on prospects).
   - Ordering: fewest calls, highest priority_score, latest local time, created_at, id.
   - Inserts the reserved us_calls row, stamps the lead's last_call_at, bumps dialed_today,
     returns the same {call, lead} jsonb shape.
3. Security
   - Same SECURITY DEFINER function, same search_path, EXECUTE only for service_role.
*/

CREATE OR REPLACE FUNCTION public.claim_us_call(p_now timestamptz DEFAULT now())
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

-- Owner urgent pass 2026-12-03: every lead's call counts in ONE scan of us_calls (the old
-- per-candidate LATERAL scans made each claim take ~13 s under the lock, so a 10 s tick
-- filled one line while nine sat idle). Same numbers, same filters, ~100x faster.
WITH calls_by_lead AS (
SELECT x.lead_id,
count(*) AS calls,
count(*) FILTER (
WHERE NOT (
x.state IN ('failed', 'cancelled')
OR (x.state = 'completed'
AND (x.outcome IS NULL
OR x.outcome IN ('VOICEMAIL', 'NO_ANSWER', 'IVR_NO_HUMAN', 'TECHNICAL_FAILURE', 'HUNG_UP')))
)
) AS final_calls,
max(x.created_at) AS last_at,
count(*) FILTER (WHERE x.state = 'completed' AND x.outcome = 'NOT_SPANISH_SPEAKER') AS not_spanish
FROM public.us_calls x
GROUP BY x.lead_id
),
candidates AS (
SELECT l.id,
COALESCE(h.calls, 0) AS calls,
l.priority_score,
l.created_at,
t.local_time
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
AND (
-- Fresh: the dialing window.
(COALESCE(h.calls, 0) = 0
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
)
SELECT id INTO v_lead_id
FROM candidates
ORDER BY calls,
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
