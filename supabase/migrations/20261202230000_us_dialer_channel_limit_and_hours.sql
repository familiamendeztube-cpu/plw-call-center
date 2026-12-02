/*
# US dialer: 9-17 per lead's zone, east coast first, invalid numbers out, 403 channel vs daily

1. Summary
   Evening fixes (owner, 2026-12-02) after the afternoon run: 465 calls 12:00-16:17 CR with
   71 SIP 603 rejections, 28 nonexistent numbers (404/604), 35 lines stuck 15 minutes, and an
   automatic pause at 22:17 UTC caused by "403 Connection channel limit exceeded D3" — a
   CHANNEL limit, not money. The campaign must never auto-pause for a channel 403: it waits
   30 s and retries with fewer lines. Only daily-profile/credit 403s pause, and the alert says
   which one. Calling hours move to 09:00-17:00 in EACH lead's own zone, east coast first,
   never-called leads first (6,816 left). NOTE: already applied to the live database with the
   Supabase migration tool; this file mirrors it for the local test harness and rebuilds.

2. Data changes
   - `us_dialer_runtime`: `allowed_from='09:00'`, `allowed_to='17:00'` (evaluated per lead's
     zone by us_window_open). `consecutive_403=0` clears the afternoon refusal streak. The
     campaign stays PAUSED (owner stops it for today; tomorrow's Iniciar clears the pause).
   - `us_leads.excluded_reason` set for every lead whose call failed with Telnyx SIP 404 or
     604 (number does not exist anywhere): never dialed again. claim_us_call then filters on
     the column instead of re-reading the old error text.

3. Schema changes
   - `us_dialer_runtime.channel_backoff_until timestamptz NULL`: when a channel-limit 403
     arrives, the runner stamps now()+30 s and claims nothing until it passes (fewer lines,
     no pause, no alert).

4. Function changes
   - `record_us_line_result(p_refusal text) RETURNS text` replaces the boolean version:
     'daily' (Telnyx "Daily OB profile limit" or out-of-credit agent) still counts the streak
     and pauses at 2 in a row (returns 'paused' exactly when it newly paused); 'channel'
     (SIP 403 "channel limit exceeded") never counts and returns 'wait'; anything else resets
     the streak and returns 'ok'.
   - `claim_us_call`: skips leads with an excluded_reason, orders east-first (the lead's own
     local clock time DESC inside the never-called/fresh group), and drops the old
     "(SIP 404)" error-text special case (replaced by excluded_reason).
   - New `us_blocked_rate_1h() RETURNS jsonb`: SIP 603 "Network Blocked" count, total calls,
     and rate over the trailing hour — the panel warns above 10% (possible spam flag).

5. Security
   - All three functions keep their previous grants: EXECUTE only for service_role (the
     runner) — except us_blocked_rate_1h, which the admin panel reads with the owner's
     authenticated JWT, so it is granted to authenticated as well. RLS unchanged.
*/

UPDATE public.us_dialer_runtime
SET allowed_from = '09:00', allowed_to = '17:00', consecutive_403 = 0
WHERE id = 1;

ALTER TABLE public.us_dialer_runtime ADD COLUMN IF NOT EXISTS channel_backoff_until timestamptz;

UPDATE public.us_leads l
SET excluded_reason = 'Telnyx 404/604: número inexistente', updated_at = now()
WHERE l.dest = 'us' AND COALESCE(l.excluded_reason, '') = ''
  AND EXISTS (
    SELECT 1 FROM public.us_calls x
    WHERE x.lead_id = l.id
      AND (x.error LIKE '%(SIP 404)%' OR x.error LIKE '%(SIP 604)%')
  );

CREATE OR REPLACE FUNCTION public.record_us_line_result(p_refusal text DEFAULT '')
RETURNS text
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO 'public', 'pg_temp'
AS $$
DECLARE
  v_was_paused boolean;
  v_streak integer;
BEGIN
  SELECT paused, CASE WHEN p_refusal = 'daily' THEN consecutive_403 + 1 ELSE 0 END
  INTO v_was_paused, v_streak
  FROM public.us_dialer_runtime WHERE id = 1 FOR UPDATE;
  UPDATE public.us_dialer_runtime
  SET consecutive_403 = v_streak, paused = paused OR v_streak >= 2
  WHERE id = 1;
  IF v_streak >= 2 AND NOT v_was_paused THEN RETURN 'paused'; END IF;
  IF p_refusal = 'channel' THEN RETURN 'wait'; END IF;
  RETURN 'ok';
END $$;
REVOKE ALL ON FUNCTION public.record_us_line_result(text) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.record_us_line_result(text) TO service_role;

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
  -- always inside each business's calling hours (09:00-17:00 the lead's own zone). Inside the
  -- fresh group the EAST coast goes first: its local clock is ahead, so its window opens first.
  -- An agreed callback is Alejandro's (a follow-up on his Hoy list, made by us_call_to_customer);
  -- Anna never redials it. Invalid numbers (404/604) carry an excluded_reason and are skipped.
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
  WHERE c.name = 'EE. UU. · Negocios en español' AND l.dest = 'us'
    AND COALESCE(l.excluded_reason, '') = ''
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
                               'timezone', v_lead.timezone)
  );
END $function$;
REVOKE ALL ON FUNCTION public.claim_us_call(timestamptz) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.claim_us_call(timestamptz) TO service_role;

CREATE OR REPLACE FUNCTION public.us_blocked_rate_1h()
RETURNS jsonb
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path TO 'public'
AS $$
  SELECT jsonb_build_object(
    'blocked', count(*) FILTER (WHERE COALESCE(error, '') LIKE '%Network Blocked%'),
    'total', count(*),
    'rate', CASE WHEN count(*) > 0
                 THEN round(count(*) FILTER (WHERE COALESCE(error, '') LIKE '%Network Blocked%')::numeric
                            / count(*) * 100, 1)
                 ELSE 0 END
  )
  FROM public.us_calls
  WHERE created_at >= now() - interval '1 hour'
$$;
REVOKE ALL ON FUNCTION public.us_blocked_rate_1h() FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.us_blocked_rate_1h() TO authenticated, service_role;
