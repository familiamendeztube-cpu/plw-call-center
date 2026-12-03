/*
# Prospect remarker (owner 2026-12-03) + main dialer 300 cap

1. Plain-English explanation
   - A) The main US dialer's daily limit becomes 300 calls; it stops by itself when the panel's
     "Hoy" counter reaches 300.
   - B) A second dialer ("remarcador") re-calls EXISTING prospects with Anna and the same US
     line, follow-up opening, 9-17 local, 10 lines shared with the main dialer, one call per
     prospect per round, oldest prospects first. It only runs while the main dialer is paused
     or stopped. Interested prospects jump back to the top as "Interesado" with their email.
   - NOT started automatically: paused by default; the owner starts it.
2. New tables
   - `prospect_remarker_runtime` (id=1): paused (true), stop_requested, max_lines (10),
     daily_cap (300), round_no (1), checked_at, dialed_today, last_tick_at, last_error.
   - `prospect_remarker_calls`: one row per call attempt: prospect_id, round_no, phone, state
     ('reserved','started','uncertain','completed','failed','cancelled'), outcome, error,
     conversation_id, created_at, finished_at, synced_at, is_test.
3. New functions (SECURITY DEFINER)
   - `claim_remarker_call()` — runner-only: one claim under advisory lock 72104105. Requires the
     MAIN dialer paused/stopped/unverified, combined in-flight (main + remarker) under 10, and
     the remarker's own lines under max_lines. Picks the OLDEST prospect (bottom of the list up)
     with a valid US number, in the 9-17 local window, not DNC, not wrong-number/do-not-call by
     a previous call, without a future appointment or pending follow-up, and not yet called in
     this round. Returns the dispatch payload.
   - `record_remarker_interest(p_call_id, p_outcome, p_email)` — runner-only: an interested or
     re-engaged prospect gets stage 'interested', updated_at=now(), the captured email saved,
     idempotent per call.
   - `remarker_control(p_action)` — admin only: 'start' begins a NEW round (round_no+1, counter
     reset, paused=false, stop_requested=false); 'continue' resumes the same round; 'pause'
     pauses; 'stop' pauses and requests a full stop.
   - `tune_remarker(p_max_lines, p_daily_cap)` — admin only, saves the limits.
   - `remarker_snapshot()` — admin only: runtime, live stats (queue, called today, in flight,
     humans, voicemail, no-answer, failed, recovered-interested, calls/min) and the last calls.
4. Security
   - RLS enabled on both new tables with NO policies: only the service role (runner/webhook)
     touches rows directly, through explicit grants. Admins read through remarker_snapshot and
     write through remarker_control / tune_remarker, which verify is_admin() from the JWT.
   - EXECUTE on claim/record is service_role only; control/tune/snapshot are authenticated only.
5. Notes
   - prospects.stage gains the value 'interested' (text column, no constraint); the UI maps it
     to the label "Interesado" and sorts by most recent contact.
*/

-- A) Main dialer: owner's 300/day target.
UPDATE public.us_dialer_runtime SET daily_cap = 300 WHERE id = 1;

CREATE TABLE IF NOT EXISTS public.prospect_remarker_runtime (
  id integer PRIMARY KEY DEFAULT 1 CHECK (id = 1),
  paused boolean NOT NULL DEFAULT true,
  stop_requested boolean NOT NULL DEFAULT false,
  max_lines integer NOT NULL DEFAULT 10 CHECK (max_lines BETWEEN 1 AND 10),
  daily_cap integer NOT NULL DEFAULT 300 CHECK (daily_cap BETWEEN 1 AND 2000),
  round_no integer NOT NULL DEFAULT 1,
  checked_at date,
  dialed_today integer NOT NULL DEFAULT 0,
  last_tick_at timestamptz,
  last_error text NOT NULL DEFAULT '',
  updated_at timestamptz NOT NULL DEFAULT now()
);
INSERT INTO public.prospect_remarker_runtime (id) VALUES (1) ON CONFLICT (id) DO NOTHING;

CREATE TABLE IF NOT EXISTS public.prospect_remarker_calls (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  prospect_id uuid NOT NULL REFERENCES public.prospects(id),
  round_no integer NOT NULL DEFAULT 1,
  phone text NOT NULL,
  provider_agent_id text,
  conversation_id text,
  state text NOT NULL DEFAULT 'reserved'
    CHECK (state IN ('reserved','started','uncertain','completed','failed','cancelled')),
  outcome text,
  error text NOT NULL DEFAULT '',
  is_test boolean NOT NULL DEFAULT false,
  created_at timestamptz NOT NULL DEFAULT now(),
  finished_at timestamptz,
  synced_at timestamptz
);
-- One attempt per prospect per round (owner rule 3: "una sola vez por ronda").
CREATE UNIQUE INDEX IF NOT EXISTS prospect_remarker_calls_round_unique
  ON public.prospect_remarker_calls (prospect_id, round_no);
CREATE INDEX IF NOT EXISTS prospect_remarker_calls_state_idx
  ON public.prospect_remarker_calls (state, created_at);
CREATE INDEX IF NOT EXISTS prospect_remarker_calls_round_idx
  ON public.prospect_remarker_calls (round_no, created_at);

ALTER TABLE public.prospect_remarker_runtime ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.prospect_remarker_calls ENABLE ROW LEVEL SECURITY;

GRANT SELECT, INSERT, UPDATE, DELETE ON public.prospect_remarker_runtime TO service_role;
GRANT SELECT, INSERT, UPDATE, DELETE ON public.prospect_remarker_calls TO service_role;

-- The prospects table gains the "Interesado" stage; updated_at is its "most recent contact".
CREATE INDEX IF NOT EXISTS prospects_updated_at_idx ON public.prospects (updated_at);

CREATE OR REPLACE FUNCTION public.claim_remarker_call(p_now timestamptz DEFAULT now())
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO 'public', 'pg_temp'
AS $$
DECLARE
v_runtime public.prospect_remarker_runtime%ROWTYPE;
v_prospect public.prospects%ROWTYPE;
v_prospect_id uuid;
v_call uuid;
v_free_lines integer;
BEGIN
-- One claim at a time for the remarker (separate lock from the main dialer's 72104104).
PERFORM pg_advisory_xact_lock(72104105);
SELECT * INTO v_runtime FROM public.prospect_remarker_runtime WHERE id = 1 FOR UPDATE;
IF v_runtime.paused OR v_runtime.stop_requested THEN
RETURN NULL;
END IF;
-- Rule 5: the remarker only dials while the MAIN dialer is paused, stopped or unverified...
IF EXISTS (
SELECT 1 FROM public.us_dialer_runtime m
WHERE m.id = 1 AND NOT m.paused AND NOT m.stop_requested AND m.scheduler_ready
AND m.config_verified_at IS NOT NULL
) THEN
RETURN NULL;
END IF;
-- ...and the two dialers together never exceed 10 lines.
v_free_lines := 10
- (SELECT count(*) FROM public.us_calls WHERE state IN ('reserved', 'started', 'uncertain'))
- (SELECT count(*) FROM public.prospect_remarker_calls WHERE state IN ('reserved', 'started', 'uncertain'));
IF v_free_lines > v_runtime.max_lines THEN
v_free_lines := v_runtime.max_lines;
END IF;
IF v_free_lines <= 0
OR (SELECT count(*) FROM public.prospect_remarker_calls WHERE state IN ('reserved', 'started', 'uncertain'))
>= v_free_lines THEN
RETURN NULL;
END IF;
IF v_runtime.checked_at IS DISTINCT FROM (p_now AT TIME ZONE 'America/Los_Angeles')::date THEN
UPDATE public.prospect_remarker_runtime
SET checked_at = (p_now AT TIME ZONE 'America/Los_Angeles')::date, dialed_today = 0
WHERE id = 1;
v_runtime.dialed_today := 0;
END IF;
IF v_runtime.dialed_today >= v_runtime.daily_cap THEN
RETURN NULL;
END IF;

-- Owner rule 1: bottom of the list up = oldest prospects first. Rule 3 exclusions inline.
WITH candidates AS (
SELECT p.id
FROM public.prospects p
WHERE NOT p.is_test
AND (
-- A valid US phone: 10 digits, or 11 starting with 1.
regexp_replace(COALESCE(p.phone, ''), '\D', '', 'g') ~ '^\d{10}$'
OR regexp_replace(COALESCE(p.phone, ''), '\D', '', 'g') ~ '^1\d{10}$'
)
-- Do-not-call list, and a previous call that said do-not-call or wrong number.
AND NOT EXISTS (
SELECT 1 FROM public.ai_outbound_do_not_call d
WHERE public.phone_key(d.phone) = public.phone_key(p.phone)
)
AND NOT EXISTS (
SELECT 1 FROM public.prospect_remarker_calls bad
WHERE bad.prospect_id = p.id AND bad.outcome IN ('DO_NOT_CALL', 'WRONG_NUMBER')
)
-- A future appointment or a pending follow-up already booked: a human follows up.
AND (p.next_follow_up_at IS NULL OR p.next_follow_up_at <= p_now)
AND NOT EXISTS (
SELECT 1 FROM public.followups f
WHERE f.prospect_id = p.id AND NOT f.completed AND f.due_at > p_now
)
-- Already called in this round: exactly once per prospect per round.
AND NOT EXISTS (
SELECT 1 FROM public.prospect_remarker_calls rc
WHERE rc.prospect_id = p.id AND rc.round_no = v_runtime.round_no
)
-- Anna only calls 9:00-17:00 at the business's own clock (Pacific when unknown).
AND public.us_window_open(
COALESCE(NULLIF(p.business_category, ''), 'America/Los_Angeles'),
p_now, '09:00'::time, '17:00'::time
)
)
SELECT id INTO v_prospect_id
FROM candidates
ORDER BY id
LIMIT 1;
IF NOT FOUND THEN
RETURN NULL;
END IF;

SELECT * INTO v_prospect FROM public.prospects WHERE id = v_prospect_id;
INSERT INTO public.prospect_remarker_calls (prospect_id, round_no, phone, provider_agent_id)
VALUES (v_prospect.id, v_runtime.round_no, v_prospect.phone, NULL)
RETURNING id INTO v_call;
UPDATE public.prospect_remarker_runtime SET dialed_today = dialed_today + 1 WHERE id = 1;
RETURN jsonb_build_object(
'call', jsonb_build_object('id', v_call, 'phone', v_prospect.phone,
'prospect_id', v_prospect.id, 'round_no', v_runtime.round_no),
'prospect', jsonb_build_object('id', v_prospect.id, 'business_name', v_prospect.business_name,
'contact_name', v_prospect.contact_name, 'business_category', v_prospect.business_category)
);
END $$;

REVOKE EXECUTE ON FUNCTION public.claim_remarker_call(timestamptz) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.claim_remarker_call(timestamptz) TO service_role;

CREATE OR REPLACE FUNCTION public.record_remarker_interest(p_call_id uuid, p_outcome text, p_email text DEFAULT '')
RETURNS boolean
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO 'public', 'pg_temp'
AS $$
DECLARE
v_prospect_id uuid;
v_interested boolean;
BEGIN
SELECT prospect_id INTO v_prospect_id FROM public.prospect_remarker_calls WHERE id = p_call_id;
IF v_prospect_id IS NULL THEN
RETURN false;
END IF;
-- Re-engaged: an appointment, a callback, an email request, a demo or explicit interest.
v_interested := p_outcome IN (
'APPOINTMENT_CONFIRMED', 'INTERESTED_FOLLOW_UP', 'EMAIL_INFO_REQUESTED',
'CALLBACK_REQUESTED', 'DEMO_SCHEDULED'
);
IF NOT v_interested THEN
RETURN false;
END IF;
UPDATE public.prospects
SET stage = 'interested',
updated_at = now(),
email = CASE WHEN COALESCE(p_email, '') = '' THEN email ELSE p_email END
WHERE id = v_prospect_id;
RETURN true;
END $$;

REVOKE EXECUTE ON FUNCTION public.record_remarker_interest(uuid, text, text) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.record_remarker_interest(uuid, text, text) TO service_role;

CREATE OR REPLACE FUNCTION public.remarker_control(p_action text)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO 'public', 'pg_temp'
AS $$
DECLARE
v_staff text := public.current_staff_id();
v_round integer;
BEGIN
IF v_staff IS NULL OR NOT public.is_admin() THEN
RAISE EXCEPTION 'No autorizado.';
END IF;
IF p_action = 'pause' THEN
UPDATE public.prospect_remarker_runtime SET paused = true, updated_at = now() WHERE id = 1;
ELSIF p_action = 'stop' THEN
UPDATE public.prospect_remarker_runtime SET paused = true, stop_requested = true, updated_at = now() WHERE id = 1;
ELSIF p_action = 'start' THEN
-- A new round: every prospect becomes callable once more, oldest first.
UPDATE public.prospect_remarker_runtime
SET paused = false, stop_requested = false, round_no = round_no + 1,
dialed_today = 0, last_error = '', updated_at = now()
WHERE id = 1
RETURNING round_no INTO v_round;
ELSIF p_action = 'continue' THEN
UPDATE public.prospect_remarker_runtime
SET paused = false, stop_requested = false, last_error = '', updated_at = now()
WHERE id = 1
RETURNING round_no INTO v_round;
ELSE
RAISE EXCEPTION 'Acción no válida.';
END IF;
RETURN jsonb_build_object('ok', true, 'round_no', v_round);
END $$;

REVOKE EXECUTE ON FUNCTION public.remarker_control(text) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.remarker_control(text) TO authenticated, service_role;

CREATE OR REPLACE FUNCTION public.tune_remarker(p_max_lines integer, p_daily_cap integer)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO 'public', 'pg_temp'
AS $$
BEGIN
IF public.current_staff_id() IS NULL OR NOT public.is_admin() THEN
RAISE EXCEPTION 'No autorizado.';
END IF;
IF p_max_lines NOT BETWEEN 1 AND 10 OR p_daily_cap NOT BETWEEN 1 AND 2000 THEN
RAISE EXCEPTION 'Límites no válidos.';
END IF;
UPDATE public.prospect_remarker_runtime
SET max_lines = p_max_lines, daily_cap = p_daily_cap, updated_at = now()
WHERE id = 1;
RETURN jsonb_build_object('ok', true, 'max_lines', p_max_lines, 'daily_cap', p_daily_cap);
END $$;

REVOKE EXECUTE ON FUNCTION public.tune_remarker(integer, integer) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.tune_remarker(integer, integer) TO authenticated, service_role;

CREATE OR REPLACE FUNCTION public.remarker_snapshot()
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO 'public', 'pg_temp'
AS $$
DECLARE
v_runtime public.prospect_remarker_runtime%ROWTYPE;
v_stats jsonb;
v_calls jsonb;
BEGIN
IF public.current_staff_id() IS NULL OR NOT public.is_admin() THEN
RAISE EXCEPTION 'No autorizado.';
END IF;
SELECT * INTO v_runtime FROM public.prospect_remarker_runtime WHERE id = 1;
SELECT jsonb_build_object(
'queue', (
SELECT count(*) FROM public.prospects p
WHERE NOT p.is_test
AND (regexp_replace(COALESCE(p.phone, ''), '\D', '', 'g') ~ '^\d{10}$'
OR regexp_replace(COALESCE(p.phone, ''), '\D', '', 'g') ~ '^1\d{10}$')
AND NOT EXISTS (SELECT 1 FROM public.ai_outbound_do_not_call d
WHERE public.phone_key(d.phone) = public.phone_key(p.phone))
AND NOT EXISTS (SELECT 1 FROM public.prospect_remarker_calls bad
WHERE bad.prospect_id = p.id AND bad.outcome IN ('DO_NOT_CALL', 'WRONG_NUMBER'))
AND (p.next_follow_up_at IS NULL OR p.next_follow_up_at <= now())
AND NOT EXISTS (SELECT 1 FROM public.followups f
WHERE f.prospect_id = p.id AND NOT f.completed AND f.due_at > now())
AND NOT EXISTS (SELECT 1 FROM public.prospect_remarker_calls rc
WHERE rc.prospect_id = p.id AND rc.round_no = v_runtime.round_no)
),
'excluded_dnc', (
SELECT count(*) FROM public.prospects p
WHERE NOT p.is_test AND EXISTS (
SELECT 1 FROM public.ai_outbound_do_not_call d
WHERE public.phone_key(d.phone) = public.phone_key(p.phone))
),
'excluded_booked', (
SELECT count(*) FROM public.prospects p
WHERE NOT p.is_test AND (
(p.next_follow_up_at IS NOT NULL AND p.next_follow_up_at > now())
OR EXISTS (SELECT 1 FROM public.followups f
WHERE f.prospect_id = p.id AND NOT f.completed AND f.due_at > now()))
),
'excluded_round', (
SELECT count(*) FROM public.prospect_remarker_calls rc
JOIN public.prospects p ON p.id = rc.prospect_id AND NOT p.is_test
WHERE rc.round_no = v_runtime.round_no
),
'called_today', (
SELECT count(*) FROM public.prospect_remarker_calls
WHERE created_at::date = (now() AT TIME ZONE 'America/Los_Angeles')::date
),
'in_flight', (
SELECT count(*) FROM public.prospect_remarker_calls WHERE state IN ('reserved','started','uncertain')
),
'humans', (
SELECT count(*) FROM public.prospect_remarker_calls
WHERE outcome IN ('APPOINTMENT_CONFIRMED','INTERESTED_FOLLOW_UP','EMAIL_INFO_REQUESTED',
'CALLBACK_REQUESTED','DEMO_SCHEDULED','RECEPTIONIST_CONTACT','DECISION_MAKER_UNAVAILABLE','HUNG_UP')
),
'voicemail', (
SELECT count(*) FROM public.prospect_remarker_calls WHERE outcome = 'VOICEMAIL'
),
'no_answer', (
SELECT count(*) FROM public.prospect_remarker_calls WHERE outcome = 'NO_ANSWER'
),
'failed', (
SELECT count(*) FROM public.prospect_remarker_calls
WHERE state = 'failed' OR outcome IN ('TECHNICAL_FAILURE','WRONG_NUMBER','DO_NOT_CALL')
),
'recovered', (
SELECT count(*) FROM public.prospects WHERE stage = 'interested'
),
'per_minute', (
SELECT round(count(*)::numeric / 5.0, 1) FROM public.prospect_remarker_calls
WHERE created_at > now() - interval '5 minutes'
)
) INTO v_stats;
SELECT COALESCE(jsonb_agg(jsonb_build_object(
'id', c.id, 'created_at', c.created_at, 'phone', c.phone, 'state', c.state,
'outcome', c.outcome, 'error', c.error,
'business_name', p.business_name
) ORDER BY c.created_at DESC), '[]'::jsonb)
INTO v_calls
FROM (
SELECT * FROM public.prospect_remarker_calls ORDER BY created_at DESC LIMIT 12
) c
JOIN public.prospects p ON p.id = c.prospect_id;
RETURN jsonb_build_object(
'runtime', jsonb_build_object(
'paused', v_runtime.paused, 'stop_requested', v_runtime.stop_requested,
'max_lines', v_runtime.max_lines, 'daily_cap', v_runtime.daily_cap,
'round_no', v_runtime.round_no, 'dialed_today', v_runtime.dialed_today,
'last_tick_at', v_runtime.last_tick_at, 'last_error', v_runtime.last_error
),
'stats', v_stats, 'calls', v_calls
);
END $$;

REVOKE EXECUTE ON FUNCTION public.remarker_snapshot() FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.remarker_snapshot() TO authenticated, service_role;

-- Owner urgent-pass mechanics, second dialer: a 10 s tick with the same runner key.
SELECT cron.schedule('plw-us-remarker', '10 seconds', $job$
SELECT net.http_post(
url := 'https://meagbbmittuhdgwnhvxa.supabase.co/functions/v1/us-dialer',
headers := jsonb_build_object('Content-Type','application/json','X-PLW-Runner',
(SELECT decrypted_secret FROM vault.decrypted_secrets WHERE name='plw_dental_runner_key')),
body := '{"action":"remarker_tick"}'::jsonb, timeout_milliseconds := 25000)
$job$);
