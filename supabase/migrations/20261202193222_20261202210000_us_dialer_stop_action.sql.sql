/*
# US dialer: Detener (stop) is a pause that never auto-resumes

1. Summary
   The owner's new live panel distinguishes "EN PAUSA" (Pausar: the scheduler heartbeat may
   resume nothing on its own, but Iniciar is the normal way back) from "DETENIDO": a pause the
   owner pressed as a hard stop. The dialer needs a flag to tell them apart.

2. Schema change
   - `us_dialer_runtime.stop_requested` (boolean, NOT NULL, default false): set by the new
     'stop' action, cleared by 'start'. The panel shows DETENIDO when paused AND
     stop_requested. Nothing else reads or resets it; the heartbeat never clears it.

3. Function change: `public.control_us_dialer(p_action text)`
   - New accepted action 'stop': same as 'pause' but also sets stop_requested = true.
   - 'start' now also clears stop_requested (Iniciar is the explicit way back from Detener).
   - Still admin-only, SECURITY DEFINER, pinned search_path. pause/start behavior otherwise
     unchanged: same config checks, same consecutive_403 reset on start.
   - Grants: EXECUTE revoked from PUBLIC/anon, granted to authenticated (unchanged pattern).

4. Security
   - No policy or grant changes to tables. No schedule, history, cap or pause state is touched
     by this migration itself; no call is placed.
*/

ALTER TABLE public.us_dialer_runtime
  ADD COLUMN IF NOT EXISTS stop_requested boolean NOT NULL DEFAULT false;

CREATE OR REPLACE FUNCTION public.control_us_dialer(p_action text)
 RETURNS boolean
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public', 'pg_temp'
AS $function$
DECLARE
v_runtime public.us_dialer_runtime%ROWTYPE;
v_staff text := public.current_staff_id();
BEGIN
IF v_staff IS NULL OR NOT public.is_admin() THEN
RAISE EXCEPTION 'No autorizado.';
END IF;
SELECT * INTO v_runtime FROM public.us_dialer_runtime WHERE id = 1 FOR UPDATE;
IF p_action = 'pause' THEN
UPDATE public.us_dialer_runtime SET paused = true, updated_at = now() WHERE id = 1;
RETURN false;
ELSIF p_action = 'stop' THEN
UPDATE public.us_dialer_runtime SET paused = true, stop_requested = true, updated_at = now() WHERE id = 1;
RETURN false;
ELSIF p_action = 'start' THEN
IF v_runtime.provider_agent_id IS NULL OR v_runtime.caller_e164 IS NULL
OR v_runtime.config_verified_at IS NULL
OR NOT v_runtime.scheduler_ready THEN
RAISE EXCEPTION 'Configuración incompleta: falta el número de EE. UU. o la verificación de voz.';
END IF;
UPDATE public.us_dialer_runtime
SET paused = false, stop_requested = false, consecutive_403 = 0, started_at = now(), started_by = v_staff, updated_at = now()
WHERE id = 1;
RETURN true;
END IF;
RAISE EXCEPTION 'Acción no válida.';
END $function$;

REVOKE ALL ON FUNCTION public.control_us_dialer(text) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.control_us_dialer(text) TO authenticated;