/*
  US dialer: Iniciar after a 403 auto-pause really starts again (owner, 2026-12-01).

  On 12-01 the Telnyx account was frozen (unpaid bill): calls failed with SIP 403, the runner's
  guard paused the campaign and left us_dialer_runtime.consecutive_403 at 4. Iniciar only set
  paused = false, but runUsTick returns while consecutive_403 >= 2, and only a finished call
  resets it, so the dialer sat "running" and never dialed. Pressing Iniciar is the admin's
  "the line is fixed", so it now clears the counter too. Body = live function (checked
  2026-12-01) with that one column added.
*/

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
ELSIF p_action = 'start' THEN
IF v_runtime.provider_agent_id IS NULL OR v_runtime.caller_e164 IS NULL
OR v_runtime.config_verified_at IS NULL
OR NOT v_runtime.scheduler_ready THEN
RAISE EXCEPTION 'Configuración incompleta: falta el número de EE. UU. o la verificación de voz.';
END IF;
UPDATE public.us_dialer_runtime
SET paused = false, consecutive_403 = 0, started_at = now(), started_by = v_staff, updated_at = now()
WHERE id = 1;
RETURN true;
END IF;
RAISE EXCEPTION 'Acción no válida.';
END $function$;
