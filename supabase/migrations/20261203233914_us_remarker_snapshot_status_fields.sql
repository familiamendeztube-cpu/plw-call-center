/*
# El snapshot del remarcador incluye el estado claro para el panel

1. Qué cambia
- `remarker_snapshot()` añade al runtime dos campos nuevos: `main_dialer_active` (el marcador
  principal está marcando ahora) y `window_open` (la ventana 9-17 hora Central está abierta).
  El panel los usa para mostrar el estado claro: "Marcando ahora (x de 10)",
  "En espera: el marcador principal está activo", "Fuera de horario", "Pausado" o "Detenido".

2. Datos y seguridad
- Sin cambios de datos ni permisos.
*/

CREATE OR REPLACE FUNCTION public.remarker_snapshot()
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
v_runtime public.prospect_remarker_runtime%ROWTYPE;
v_stats jsonb;
v_calls jsonb;
v_main_active boolean;
v_window_open boolean;
BEGIN
IF public.current_staff_id() IS NULL OR NOT public.is_admin() THEN
RAISE EXCEPTION 'No autorizado.';
END IF;
SELECT * INTO v_runtime FROM public.prospect_remarker_runtime WHERE id = 1;
SELECT EXISTS (
SELECT 1 FROM public.us_dialer_runtime m
WHERE m.id = 1 AND NOT m.paused AND NOT m.stop_requested AND m.scheduler_ready
AND m.config_verified_at IS NOT NULL AND m.dialed_today < m.daily_cap
) INTO v_main_active;
v_window_open := public.us_window_open('America/Chicago', now(), '09:00'::time, '17:00'::time);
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
'last_tick_at', v_runtime.last_tick_at, 'last_error', v_runtime.last_error,
'main_dialer_active', v_main_active, 'window_open', v_window_open
),
'stats', v_stats, 'calls', v_calls
);
END
$$;

REVOKE EXECUTE ON FUNCTION public.remarker_snapshot() FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.remarker_snapshot() TO authenticated, service_role;
