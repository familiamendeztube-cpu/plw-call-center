/*
  US dialer: the line-refusal count is atomic (owner, 2026-12-01).

  The runner dispatches up to 5 calls at once. Each refusal (Telnyx SIP 403, ElevenLabs out of
  credits) read us_dialer_runtime.consecutive_403 and wrote back +1, so 5 refusals arriving
  together all read 0 and wrote 1: no pause, and the next tick burned 5 more leads (12-01 16:12,
  10 leads instead of 2). This function counts under the row lock: the second refusal in a row
  pauses the campaign, whatever arrives at the same moment.

  Returns true only for the call that paused the campaign, so the runner raises one alert.
  A call that rang (any non-refusal result) resets the count. Service role only (the runner).
*/

CREATE OR REPLACE FUNCTION public.record_us_line_result(p_refused boolean)
RETURNS boolean
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  v_was_paused boolean;
  v_streak integer;
BEGIN
  SELECT paused, CASE WHEN p_refused THEN consecutive_403 + 1 ELSE 0 END
  INTO v_was_paused, v_streak
  FROM public.us_dialer_runtime WHERE id = 1 FOR UPDATE;
  UPDATE public.us_dialer_runtime
  SET consecutive_403 = v_streak, paused = paused OR v_streak >= 2
  WHERE id = 1;
  RETURN v_streak >= 2 AND NOT v_was_paused;
END $$;

REVOKE ALL ON FUNCTION public.record_us_line_result(boolean) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.record_us_line_result(boolean) TO service_role;
