/*
# A call our own side refused gives the lead its attempt back

1. Summary
   - When Telnyx refuses a call before it rings because of PLW's own line (403 "channel limit"
     D2/D3, "Daily OB profile limit" D7, a frozen account's "403 Forbidden") or ElevenLabs has
     no credits, the business never heard a ring. The refused row still counted as one of the
     lead's 3 attempts and moved it from the fresh queue to the early/lunch/evening retry strips
     of a later day: 61 leads lost their first try that way on 12-03 alone.
   - New `us_give_back_refused_call(call_id)`: deletes that refused row, puts the lead's
     last_call_at back to its previous real call (or NULL) and gives the day's dial back.
     The runner calls it only for refusals by our side (usRefusalKind 'channel' / 'daily'); a
     404, a 603 block or a D24 (that number's price is above the profile's max rate) is the
     lead's own line and keeps counting.
   - Backfill: the same for every refused row already saved (11-27, 12-02, 12-03).
   - Nothing references a refused call (it never reached a conversation, callback or text).

2. Security
   - SECURITY DEFINER, search_path pinned; EXECUTE for service_role only (the runner).
*/

CREATE OR REPLACE FUNCTION public.us_give_back_refused_call(p_call_id uuid)
RETURNS boolean
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO 'public', 'pg_temp'
AS $$
DECLARE
  v_call public.us_calls%ROWTYPE;
BEGIN
  -- claim_us_call's lock: a claim never sees a lead half given back.
  PERFORM pg_advisory_xact_lock(72104104);
  -- Only a call refused at dial time (it never reached a conversation).
  DELETE FROM public.us_calls
  WHERE id = p_call_id AND state = 'failed' AND conversation_id IS NULL AND NOT is_test
  RETURNING * INTO v_call;
  IF NOT FOUND THEN
    RETURN false;
  END IF;
  UPDATE public.us_leads l
  SET last_call_at = (SELECT max(x.created_at) FROM public.us_calls x WHERE x.lead_id = l.id),
      updated_at = now()
  WHERE l.id = v_call.lead_id;
  UPDATE public.us_dialer_runtime
  SET dialed_today = greatest(0, dialed_today - 1)
  WHERE id = 1 AND checked_at = (v_call.created_at AT TIME ZONE 'America/Los_Angeles')::date;
  RETURN true;
END $$;

REVOKE EXECUTE ON FUNCTION public.us_give_back_refused_call(uuid) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.us_give_back_refused_call(uuid) TO service_role;

-- Backfill: the same rule as provider.js usRefusalKind ('channel' or 'daily', never D24).
DO $$
DECLARE
  r record;
BEGIN
  FOR r IN
    SELECT id FROM public.us_calls
    WHERE state = 'failed' AND conversation_id IS NULL AND NOT is_test
      AND error !~* 'destination rate limit'
      AND error ~* '(channel limit|Daily OB profile limit|403 Forbidden|agent you are trying to reach is not available)'
  LOOP
    PERFORM public.us_give_back_refused_call(r.id);
  END LOOP;
END $$;
