/*
# Captura de correo en llamadas de EE. UU. (dueño 2026-12-03, tarde)

1. Summary
   - Anna now asks interested prospects for their email (presentation + free website
     proposal) and confirms it letter by letter. This migration gives that email a place to
     live and makes `us_call_to_customer` persist it end to end.
   - Ordering-only safety: nothing is deleted, no `dest` changes, no dialer rules change.
     Pure additive columns + persistence.

2. New columns
   - `us_leads.contact_email` (text, '' default): last confirmed email for the lead.
   - `us_callbacks.contact_email` (text, '' default): email captured on the call that booked
     the callback.
   - `ai_call_requests.contact_email` (text, '' default): email visible to the team.

3. Security
   - No RLS change: all three tables keep their existing policies; the new columns inherit
     the tables' existing access. Grants are re-asserted idempotently (same verbs already
     granted by earlier migrations for these tables).
   - The email is only trusted from the call sync (format re-checked in provider code) and
     stored via SECURITY DEFINER functions, never writable directly by agents.

4. Changed function: `public.us_call_to_customer(uuid)`
   - Reads `contact_email` from the call details (falling back to the lead's stored one),
     writes it into the prospect (only when the prospect email is empty — never overwrites),
     the `us_callbacks` row when a slot is booked, the `ai_call_requests` upsert, and the
     lead itself. Fully idempotent like before.

5. Backfill
   - Leads whose earlier interested calls already carried a valid `details->>'contact_email'`
     get it copied into `us_leads.contact_email` (latest call wins).
*/

ALTER TABLE public.us_leads ADD COLUMN IF NOT EXISTS contact_email text NOT NULL DEFAULT '' CHECK (char_length(contact_email) <= 254);
ALTER TABLE public.us_callbacks ADD COLUMN IF NOT EXISTS contact_email text NOT NULL DEFAULT '' CHECK (char_length(contact_email) <= 254);
ALTER TABLE public.ai_call_requests ADD COLUMN IF NOT EXISTS contact_email text NOT NULL DEFAULT '' CHECK (char_length(contact_email) <= 254);

-- Same column access the tables already had (idempotent; no new tables or roles).
GRANT SELECT, INSERT, UPDATE ON public.us_callbacks TO authenticated;
GRANT SELECT, INSERT, UPDATE ON public.ai_call_requests TO authenticated;
GRANT SELECT, UPDATE ON public.us_leads TO authenticated;
GRANT SELECT ON public.us_callbacks TO anon;
GRANT SELECT ON public.ai_call_requests TO anon;
GRANT SELECT, UPDATE ON public.us_leads TO service_role;
GRANT SELECT, INSERT, UPDATE ON public.us_callbacks TO service_role;
GRANT SELECT, INSERT, UPDATE ON public.ai_call_requests TO service_role;

-- Backfill: leads whose past interested calls already carried a confirmed email.
UPDATE public.us_leads l
SET contact_email = left(sub.email, 254)
FROM (
  SELECT DISTINCT ON (c.lead_id) c.lead_id, lower(btrim(c.details->>'contact_email')) AS email
  FROM public.us_calls c
  WHERE c.lead_id IS NOT NULL AND c.is_test = false AND c.state = 'completed'
    AND lower(btrim(COALESCE(c.details->>'contact_email', ''))) ~* '^[^@[:space:]]+@[[:alnum:].-]+[.][[:alpha:]]{2,}$'
  ORDER BY c.lead_id, c.finished_at DESC NULLS LAST
) sub
WHERE l.contact_email = '' AND l.id = sub.lead_id;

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
  v_email text;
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

  SELECT * INTO l FROM public.us_leads WHERE id = c.lead_id;
  v_key := 'us:' || l.id::text;
  v_type := left(COALESCE(NULLIF(l.business_type, ''), 'Negocio EE. UU.'), 120);

  -- Anna's captured email (already format-checked by the sync) is stored for the team.
  v_email := left(btrim(COALESCE(c.details->>'contact_email', '')), 254);
  IF v_email = '' THEN
    v_email := left(btrim(COALESCE(l.contact_email, '')), 254);
  END IF;

  -- Matched on the full number, never on the last 8 digits.
  SELECT p.id INTO v_prospect FROM public.prospects p
  WHERE p.idempotency_key = v_key OR (NOT p.is_test AND p.phone = l.phone_e164)
  ORDER BY p.idempotency_key IS NOT DISTINCT FROM v_key DESC, p.created_at DESC
  LIMIT 1;

  IF v_prospect IS NULL THEN
    INSERT INTO public.prospects (
      business_name, contact_name, phone, email, business_category, service_interest,
      source, idempotency_key, owner_id
    )
    VALUES (
      left(COALESCE(NULLIF(l.business_name, ''), 'Negocio de EE. UU.'), 160),
      left(COALESCE(NULLIF(c.details->>'contact_name', ''), l.contact_name), 120),
      l.phone_e164,
      v_email,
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
  -- 2026-12-02 evening fix: this block runs on EVERY pass, not only the first — a first pass
  -- that ran before the callback details were synced (or created only the AI request) no
  -- longer swallows the booking. Every insert below is a no-op on a re-run.
  IF COALESCE(c.details->>'callback_confirmed', '') = 'true'
     AND COALESCE(c.details->>'callback_date', '') ~ '^[0-9]{4}-[0-9]{2}-[0-9]{2}$'
     AND COALESCE(c.details->>'callback_clock', '') ~ '^([01][0-9]|2[0-3]):[0-5][0-9]$' THEN
    v_tz := COALESCE(NULLIF(l.timezone, ''), 'America/Los_Angeles');
    v_due := ((c.details->>'callback_date') || ' ' || (c.details->>'callback_clock'))::timestamp AT TIME ZONE v_tz;
    IF v_due > c.finished_at AND v_due <= c.finished_at + interval '45 days' THEN
      IF NOT EXISTS (
        SELECT 1 FROM public.followups f
        WHERE f.prospect_id = v_prospect AND f.kind = 'callback' AND f.due_at = v_due
      ) THEN
        INSERT INTO public.followups (prospect_id, agent_id, kind, title, due_at)
        VALUES (v_prospect, c.staff_id, 'callback',
                left('Llamar (agendado por Anna): ' || COALESCE(NULLIF(l.business_name, ''), 'Negocio de EE. UU.')
                     || ' · ' || (c.details->>'callback_clock') || ' hora local (' || v_tz || ')', 200),
                v_due);
      END IF;
      -- Every agreed callback is recorded for the dialer: while it is pending, Anna never
      -- re-calls this lead. The table's unique (lead_id, phone, scheduled_for) makes the same
      -- slot impossible to register twice.
      INSERT INTO public.us_callbacks (
        lead_id, call_id, phone, timezone, scheduled_for, promised_at, status, contact_email
      )
      VALUES (
        c.lead_id, c.id, l.phone_e164, v_tz, v_due, c.finished_at, 'pending', v_email
      )
      ON CONFLICT (lead_id, phone, scheduled_for) DO NOTHING;
    END IF;
  END IF;

  INSERT INTO public.ai_call_requests (
    conversation_id, prospect_id, caller_phone, callback_phone, customer_name, business_name,
    business_type, reason, preferred_contact, preferred_time, contact_email, summary, call_started_at, status
  )
  VALUES (
    c.conversation_id, v_prospect, l.phone_e164,
    public.us_normalize_phone(c.details->>'callback_phone'),
    left(c.details->>'contact_name', 120), left(l.business_name, 160), v_type,
    left(NULLIF(concat_ws(' · ',
      c.details->>'interest', c.details->>'objections', c.summary), ''), 300),
    'phone', left(COALESCE(c.details->>'callback_date', ''), 40), v_email,
    left(c.summary, 600), c.created_at, 'pending'
  )
  ON CONFLICT (conversation_id) DO UPDATE SET summary = EXCLUDED.summary, contact_email = EXCLUDED.contact_email
  RETURNING id INTO v_request;

  -- Keep the captured email on the lead (and fill an empty prospect email, never overwrite).
  IF v_email <> '' AND l.contact_email IS DISTINCT FROM v_email THEN
    UPDATE public.us_leads SET contact_email = v_email WHERE id = l.id;
  END IF;
  IF v_email <> '' THEN
    UPDATE public.prospects p SET email = v_email
    WHERE p.id = v_prospect AND p.email = '' AND p.email IS DISTINCT FROM v_email;
  END IF;
  RETURN v_request;
END $function$;
