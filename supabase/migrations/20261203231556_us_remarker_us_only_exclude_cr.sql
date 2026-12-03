/*
# Remarcador y prospectos: solo EE. UU., Costa Rica excluido explícitamente

1. Qué cambia
- `claim_remarker_call`: además del requisito de teléfono de EE. UU. (10 dígitos, o 11 empezando en 1),
  ahora excluye explícitamente a los prospectos de Costa Rica: origen WhatsApp, teléfonos de 8 dígitos
  y teléfonos que empiezan con 506. El remarcador nunca llama nada de Costa Rica.
- `remarker_snapshot`: la cola usa las mismas exclusiones y añade el contador "excluded_cr"
  (prospectos de Costa Rica ocultos: origen WhatsApp o teléfono +506 / 8 dígitos).

2. Datos
- No se borra ni archiva ningún registro: Costa Rica solo queda excluido de la cola del remarcador
  (el dueño eligió excluir, conservando los datos).

3. Seguridad
- Sin cambios de permisos; las funciones siguen siendo solo para service_role/staff.
*/

CREATE OR REPLACE FUNCTION public.claim_remarker_call(p_now timestamptz DEFAULT now())
RETURNS jsonb
LANGUAGE plpgsql
SET search_path = public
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
-- Rule 5: the remarker only dials while the MAIN dialer is paused, stopped or unverified.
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
-- Owner 2026-12-03: US only — Costa Rica (WhatsApp source, +506 or 8-digit phones) never called.
WITH candidates AS (
SELECT p.id
FROM public.prospects p
WHERE NOT p.is_test
AND (
-- A valid US phone: 10 digits, or 11 starting with 1.
regexp_replace(COALESCE(p.phone, ''), '\D', '', 'g') ~ '^\d{10}$'
OR regexp_replace(COALESCE(p.phone, ''), '\D', '', 'g') ~ '^1\d{10}$'
)
AND p.source IS DISTINCT FROM 'whatsapp'
AND regexp_replace(COALESCE(p.phone, ''), '\D', '', 'g') !~ '^\d{8}$'
AND regexp_replace(COALESCE(p.phone, ''), '\D', '', 'g') !~ '^506'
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
-- 9-17 on the central clock (prospects carry no zone): 7:00-14:00 Pacific, 10:00-17:00 Eastern.
AND public.us_window_open('America/Chicago', p_now, '09:00'::time, '17:00'::time)
)
SELECT id INTO v_prospect_id
FROM candidates
ORDER BY created_at, id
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
END
$$;

CREATE OR REPLACE FUNCTION public.remarker_snapshot()
RETURNS jsonb
LANGUAGE plpgsql
SET search_path = public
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
AND p.source IS DISTINCT FROM 'whatsapp'
AND regexp_replace(COALESCE(p.phone, ''), '\D', '', 'g') !~ '^\d{8}$'
AND regexp_replace(COALESCE(p.phone, ''), '\D', '', 'g') !~ '^506'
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
'excluded_cr', (
SELECT count(*) FROM public.prospects p
WHERE NOT p.is_test AND (
p.source = 'whatsapp'
OR regexp_replace(COALESCE(p.phone, ''), '\D', '', 'g') ~ '^\d{8}$'
OR regexp_replace(COALESCE(p.phone, ''), '\D', '', 'g') ~ '^506')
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
END
$$;

REVOKE EXECUTE ON FUNCTION public.claim_remarker_call(timestamptz) FROM PUBLIC, anon, authenticated;
REVOKE EXECUTE ON FUNCTION public.remarker_snapshot() FROM PUBLIC, anon, authenticated;
