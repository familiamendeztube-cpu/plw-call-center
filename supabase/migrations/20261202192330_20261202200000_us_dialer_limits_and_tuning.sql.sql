/*
# Dialer limits to 2000/day and 10 lines; admin tuning action

1. Summary
   The owner wants the US AI dialer raised to 2,000 calls a day on 10 simultaneous lines and a
   way to tune both numbers from the admin card without a migration each time.

2. Data change (owner request, 2026-12-02)
   - `UPDATE public.us_dialer_runtime SET daily_cap = 2000, max_lines = 10 WHERE id = 1;`
     Concurrence limits of the provider were checked first (see the task notes): ElevenLabs
     allows 10 concurrent calls on this plan and the Telnyx SIP trunk is sized for the same
     number of channels, so 10 lines is safe. Schedule, history, pause state and counters are
     NOT touched.

3. New function: `public.tune_us_dialer(p_daily_cap integer, p_max_lines integer)`
   - Admin-only (same gate as control_us_dialer): raises `No autorizado.` for anyone else.
   - Clamps the values to sane ranges (cap 1–10000, lines 1–10) and updates only those two
     columns; `updated_at` is stamped. Returns the new values as jsonb.
   - SECURITY DEFINER, `search_path` pinned; EXECUTE revoked from PUBLIC/anon and granted to
     authenticated (the edge function forwards the caller's JWT, so RLS/permission checks run
     as the admin).

4. Security
   - No policy changes: every dialer table keeps its admin-only SELECT policy; the new function
     is admin-gated exactly like `control_us_dialer`.
*/

UPDATE public.us_dialer_runtime SET daily_cap = 2000, max_lines = 10 WHERE id = 1;

CREATE OR REPLACE FUNCTION public.tune_us_dialer(p_daily_cap integer, p_max_lines integer)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO 'public', 'pg_temp'
AS $$
DECLARE
  v_staff text := public.current_staff_id();
BEGIN
  IF v_staff IS NULL OR NOT public.is_admin() THEN
    RAISE EXCEPTION 'No autorizado.';
  END IF;
  IF p_daily_cap IS NULL OR p_daily_cap < 1 OR p_daily_cap > 10000
     OR p_max_lines IS NULL OR p_max_lines < 1 OR p_max_lines > 10 THEN
    RAISE EXCEPTION 'Límites no válidos: tope diario 1–10000, líneas 1–10.';
  END IF;
  UPDATE public.us_dialer_runtime
  SET daily_cap = p_daily_cap, max_lines = p_max_lines, updated_at = now()
  WHERE id = 1;
  RETURN jsonb_build_object('daily_cap', p_daily_cap, 'max_lines', p_max_lines);
END $$;
REVOKE ALL ON FUNCTION public.tune_us_dialer(integer, integer) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.tune_us_dialer(integer, integer) TO authenticated;
