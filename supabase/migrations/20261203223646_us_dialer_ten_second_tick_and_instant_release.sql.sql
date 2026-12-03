/*
# US dialer: 10-second tick + instant line release on provider close

1. Purpose (owner, urgent 2026-12-03 evening)
   The dialer must keep 10 lines busy whenever there are leads in window. Measurements over the
   last 30 minutes showed 101 calls (3.4/min, ~91 s of line occupancy each) = only ~5 lines busy
   on average. This migration fixes two of the three causes; the third (the "courtesy" line and
   the immediate re-claim pass) is fixed in the dispatcher code.

2. Changes
   - The pg_cron job `plw-us-dialer` now fires every 10 SECONDS (was 30 s). With the runner's
     claim pass + refill pass, a freed line is re-filled within seconds. Job cadence only; no
     billing or Telnyx limits are touched.
   - New SECURITY DEFINER function `public.us_release_line(p_conversation_id text)` for the
     post-call webhook: when ElevenLabs reports a US outbound conversation closed, the call row
     is closed at once (state 'completed' + finished_at) so `claim_us_call`'s in-flight count
     frees the line the same second. Rows already in a final state are left untouched
     (idempotent): the full transcript/analysis still arrives through the normal sync or
     webhook save paths, which own outcomes and transcripts.
   - No schema or column changes; no data-loss paths.

3. Security
   - `us_release_line` runs as definer with a fixed search_path; EXECUTE is revoked from
     PUBLIC/anon/authenticated and granted to `service_role` only (the webhook's role).
*/

CREATE OR REPLACE FUNCTION public.us_release_line(p_conversation_id text)
RETURNS boolean
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO 'public', 'pg_temp'
AS $$
DECLARE
  v_updated integer;
BEGIN
  IF p_conversation_id IS NULL OR p_conversation_id = '' THEN
    RETURN false;
  END IF;
  UPDATE public.us_calls
  SET state = 'completed', finished_at = COALESCE(finished_at, now())
  WHERE conversation_id = p_conversation_id
    AND state IN ('reserved', 'started', 'uncertain')
    AND finished_at IS NULL;
  GET DIAGNOSTICS v_updated = ROW_COUNT;
  RETURN v_updated > 0;
END;
$$;

REVOKE EXECUTE ON FUNCTION public.us_release_line(text) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.us_release_line(text) TO service_role;

SELECT cron.schedule('plw-us-dialer', '10 seconds', $job$
SELECT net.http_post(
url := 'https://meagbbmittuhdgwnhvxa.supabase.co/functions/v1/us-dialer',
headers := jsonb_build_object('Content-Type', 'application/json', 'X-PLW-Runner',
(SELECT decrypted_secret FROM vault.decrypted_secrets WHERE name = 'plw_dental_runner_key')),
body := '{"action":"tick"}'::jsonb,
timeout_milliseconds := 25000
)
$job$);