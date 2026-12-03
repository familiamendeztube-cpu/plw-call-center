/*
# Anna US: callbacks up to 45 days out, always saved in us_callbacks

1. Summary
   The owner's new script (2026-12-02) has Anna book a 10-minute PLW call on ANY future day the
   business names, up to 45 days out (the old rule capped agreed callbacks at 24 hours after the
   call). This migration widens `us_call_to_customer` accordingly and makes the agreed callback
   land in `us_callbacks` on EVERY confirmed booking, so the dialer never re-calls the lead while
   the callback is pending.

2. Changed function: `public.us_call_to_customer(uuid)`
   - The due-slot window moves from `finished_at + interval '24 hours'` to
     `finished_at + interval '45 days'`. Everything else that guards a booking is kept:
     explicit agreement (`callback_confirmed = 'true'`), a strict `YYYY-MM-DD` date, a strict
     `HH24:MI` clock, a slot strictly in the future, and the business's own time zone
     (Pacific when unknown) — plus the existing once-per-conversation idempotency
     (advisory lock on the conversation + `ai_call_requests.conversation_id`).
   - NEW: whenever a slot passes those checks, a row is ALSO inserted into
     `public.us_callbacks` (lead_id, call_id, phone, timezone, scheduled_for = the agreed moment,
     promised_at = the call's end, status 'pending'). The table's existing unique constraint
     `(lead_id, phone, scheduled_for)` makes the same slot impossible to register twice. When
     `lead_id` is NULL (no lead on the call), the insert re-checks inside the same statement that
     no pending callback already exists for this call — the row from a first run is preserved,
     never duplicated. No existing row is changed or removed.
   - The follow-up on Alejandro's Hoy list (`followups`) is kept exactly as it was.

3. Table change
   - `ALTER TABLE public.us_callbacks ALTER COLUMN lead_id DROP NOT NULL;` (additive only): a
     confirmed callback must be saved even if the call has no lead row to point at. The claim
     query filters `cb.lead_id = l.id`, which simply never matches NULL rows.

4. Security
   - No grant or RLS change: `us_call_to_customer` keeps its existing EXECUTE grants and both
     tables keep their current policies.
*/

ALTER TABLE public.us_callbacks ALTER COLUMN lead_id DROP NOT NULL;

CREATE OR REPLACE FUNCTION public.us_call_to_customer(p_call_id uuid)
 RETURNS uuid
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public', 'extensions', 'pg_temp'
AS $function$
DECLARE
  c public.us_calls%ROWTYPE;
  l public.us_leads%ROWTYPE;
  v_key text;
  v_type text;
  v_prospect uuid;
  v_request uuid;
  v_tz text;
  v_due timestamptz;
BEGIN
  SELECT * INTO c FROM public.us_calls WHERE id = p_call_id;
  IF NOT FOUND OR c.is_test OR c.lead_id IS NULL OR c.conversation_id IS NULL
     OR c.finished_at IS NULL OR c.ended_reason IS DISTINCT FROM 'human'
     OR NOT (COALESCE(c.outcome IN (
           'APPOINTMENT_CONFIRMED', 'INTERESTED_FOLLOW_UP', 'EMAIL_INFO_REQUESTED',
           'CALLBACK_REQUESTED', 'DEMO_SCHEDULED'
         ), false) OR COALESCE(c.details->>'callback_confirmed', '') = 'true') THEN
    RETURN NULL;
  END IF;

  PERFORM pg_advisory_xact_lock(1110, hashtext(c.conversation_id));
  SELECT r.id INTO v_request FROM public.ai_call_requests r WHERE r.conversation_id = c.conversation_id;
  IF FOUND THEN
    RETURN v_request;
  END IF;

  SELECT * INTO l FROM public.us_leads WHERE id = c.lead_id;
  v_key := 'us:' || l.id::text;
  v_type := left(COALESCE(NULLIF(l.business_type, ''), 'Negocio EE. UU.'), 120);

  -- Matched on the full number, never on the last 8 digits.
  SELECT p.id INTO v_prospect FROM public.prospects p
  WHERE p.idempotency_key = v_key OR (NOT p.is_test AND p.phone = l.phone_e164)
  ORDER BY p.idempotency_key IS NOT DISTINCT FROM v_key DESC, p.created_at DESC
  LIMIT 1;

  IF v_prospect IS NULL THEN
    INSERT INTO public.prospects (
      business_name, contact_name, phone, business_category, service_interest,
      source, idempotency_key, owner_id
    )
    VALUES (
      left(COALESCE(NULLIF(l.business_name, ''), 'Negocio de EE. UU.'), 160),
      left(COALESCE(NULLIF(c.details->>'contact_name', ''), l.contact_name), 120),
      l.phone_e164,
      v_type,
      left(COALESCE(c.details->>'interest', ''), 160),
      'ai_call_us',
      v_key,
      c.staff_id
    )
    RETURNING id INTO v_prospect;

    INSERT INTO public.conversations (prospect_id, subject)
    VALUES (v_prospect, left(COALESCE(NULLIF(l.business_name, ''), 'Negocio de EE. UU.'), 200));
    INSERT INTO public.assignment_queue (prospect_id, status, assigned_at, assigned_to)
    VALUES (v_prospect, 'assigned', now(), c.staff_id);
    INSERT INTO public.assignment_history (prospect_id, from_owner_id, to_owner_id, mechanism, reason)
    VALUES (v_prospect, NULL, c.staff_id, 'manual', 'Negocio de EE. UU. que habló con Anna');
    INSERT INTO public.notifications (staff_id, prospect_id, kind, body)
    VALUES (c.staff_id, v_prospect, 'assignment',
            left('Anna dejó un negocio de EE. UU. para usted: ' || l.business_name, 300));
    INSERT INTO public.activity_events (agent_id, prospect_id, kind, summary)
    VALUES (c.staff_id, v_prospect, 'assignment', left('Cliente de Anna (EE. UU.): ' || l.business_name, 300));
  END IF;

  -- A day and time the business confirmed with Anna becomes Alejandro's follow-up, due at that
  -- moment in the business's own time zone (Pacific when unknown). Once per conversation.
  -- Owner rule (2026-12-02): explicit agreement (callback_confirmed), the slot must be in the
  -- future and no later than 45 DAYS after the call ended; anything else is never booked.
  IF COALESCE(c.details->>'callback_confirmed', '') = 'true'
     AND COALESCE(c.details->>'callback_date', '') ~ '^[0-9]{4}-[0-9]{2}-[0-9]{2}$'
     AND COALESCE(c.details->>'callback_clock', '') ~ '^([01][0-9]|2[0-3]):[0-5][0-9]$' THEN
    v_tz := COALESCE(NULLIF(l.timezone, ''), 'America/Los_Angeles');
    v_due := ((c.details->>'callback_date') || ' ' || (c.details->>'callback_clock'))::timestamp AT TIME ZONE v_tz;
    IF v_due > c.finished_at AND v_due <= c.finished_at + interval '45 days' THEN
      INSERT INTO public.followups (prospect_id, agent_id, kind, title, due_at)
      VALUES (v_prospect, c.staff_id, 'callback',
              left('Llamar (agendado por Anna): ' || COALESCE(NULLIF(l.business_name, ''), 'Negocio de EE. UU.')
                   || ' · ' || (c.details->>'callback_clock') || ' hora local (' || v_tz || ')', 200),
              v_due);
      -- Every agreed callback is recorded for the dialer: while it is pending, Anna never
      -- re-calls this lead. The table's unique (lead_id, phone, scheduled_for) makes the same
      -- slot impossible to register twice.
      INSERT INTO public.us_callbacks (
        lead_id, call_id, phone, timezone, scheduled_for, promised_at, status
      )
      VALUES (
        c.lead_id, c.id, l.phone_e164, v_tz, v_due, c.finished_at, 'pending'
      )
      ON CONFLICT (lead_id, phone, scheduled_for) DO NOTHING;
    END IF;
  END IF;

  INSERT INTO public.ai_call_requests (
    conversation_id, prospect_id, caller_phone, callback_phone, customer_name, business_name,
    business_type, reason, preferred_contact, preferred_time, summary, call_started_at, status
  )
  VALUES (
    c.conversation_id, v_prospect, l.phone_e164,
    public.us_normalize_phone(c.details->>'callback_phone'),
    left(c.details->>'contact_name', 120), left(l.business_name, 160), v_type,
    left(NULLIF(concat_ws(' · ',
      c.details->>'interest', c.details->>'objections', c.summary), ''), 300),
    'phone', left(COALESCE(c.details->>'callback_date', ''), 40),
    left(c.summary, 600), c.created_at, 'pending'
  )
  ON CONFLICT (conversation_id) DO UPDATE SET summary = EXCLUDED.summary
  RETURNING id INTO v_request;
  RETURN v_request;
END $function$;
