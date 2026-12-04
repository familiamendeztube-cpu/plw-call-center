/*
# Guion c6 (dueño 2026-12-04): filtro de llamadas, menús sin persona y rescate de interesados

1. Resumen en palabras simples
   - Filtro de llamadas (SCREENED): cuando Anna habla con el filtro de llamadas de Google/iPhone
     y NUNCA contesta una persona, la llamada ahora marca SCREENED. Esas llamadas SÍ se
     reintentan otro día (antes VOICEMAIL ya lo era; SCREENED hereda la misma regla).
   - Menús sin persona: un negocio cuyo teléfono siempre cae en un menú automático sin persona
     se deja de marcar después de DOS llamadas completadas con resultado IVR_NO_HUMAN.
   - WRONG_NUMBER y DO_NOT_CALL siguen sin volver a marcarse (ya quedaban fuera del claim:
     WRONG_NUMBER cuenta como llamada "final" y DO_NOT_CALL vive en la lista de exclusión).
   - Rescate de interesados (punto 10): toda llamada con señal tibia ("está bien", "suena
     bien", "claro", "me interesa", "en la mañana/tarde", pregunta de precio, "doscientos")
     que hubiera quedado como HUNG_UP o NOT_INTERESTED pasa a INTERESTED_FOLLOW_UP, y su
     prospecto se crea/actualiza en etapa "Interesado", asignado POR TURNO a los agentes
     (Jose/Alejandro), con seguimiento humano el DÍA HÁBIL siguiente a las 9:00 hora del
     negocio cuando no hay hora acordada con Anna. Se ejecuta el backfill desde el 3-dic.

2. Funciones modificadas
   - `claim_us_call`: SCREENED entra en la lista de resultados que SÍ permiten reintento; los
     leads con 2 o más IVR_NO_HUMAN completados quedan excluidos. Todo lo demás intacto
     (candado, ventanas, franjas de reintento, prioridad, límite diario).
   - `us_call_to_customer`: al convertir una llamada interesada, el prospecto nuevo se asigna
     con `pick_round_robin_agent()` (respeta la carga de cada agente; si no hay cupo, cae al
     agente de la campaña como antes); el prospecto queda en etapa 'interested' (nunca baja a
     un ganado/perdido existente); y si la llamada NO tenía día y hora confirmados, se agenda un
     seguimiento humano 'callback' para el día hábil siguiente a las 9:00 en la zona del
     negocio. Idempotente: no duplica seguimientos ni re-agenda si ya hay uno futuro.

3. Backfill (datos)
   - Llamadas completadas desde 2026-12-03 con resultado HUNG_UP o NOT_INTERESTED cuyo
     transcript (turnos del CLIENTE, no de Anna) contiene una señal tibia pasan a
     INTERESTED_FOLLOW_UP y se les corre `us_call_to_customer` para crear el prospecto
     interesado con su seguimiento. Los negocios que el dueño nombró (MM Garage, Robinson
     Drywall, J & H Handyman) quedan cubiertos por esta pasada.

4. Seguridad
   - Sin tablas ni columnas nuevas. Las dos funciones siguen SECURITY DEFINER con search_path
     fijo y EXECUTE solo para service_role (se revoca de PUBLIC/anon/authenticated de nuevo,
     idempotente). RLS de las tablas tocadas no cambia.
*/

-- ---------------------------------------------------------------------------
-- 1) claim_us_call: SCREENED reintentable + IVR_NO_HUMAN x2 excluido
-- ---------------------------------------------------------------------------

CREATE OR REPLACE FUNCTION public.claim_us_call(p_now timestamptz DEFAULT now())
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO 'public', 'pg_temp'
AS $$
DECLARE
v_runtime public.us_dialer_runtime%ROWTYPE;
v_lead public.us_leads%ROWTYPE;
v_lead_id uuid;
v_call uuid;
-- The campaign owner of record; Anna's agreed callbacks land on his Hoy list.
v_staff text := 'agent-2';
BEGIN
-- Same lock as claim_tourism_call and reserve_tourism_test: one claim at a time on the line.
PERFORM pg_advisory_xact_lock(72104104);
SELECT * INTO v_runtime FROM public.us_dialer_runtime WHERE id = 1 FOR UPDATE;
IF v_runtime.paused OR NOT v_runtime.scheduler_ready OR v_runtime.provider_agent_id IS NULL
OR v_runtime.caller_e164 IS NULL
OR v_runtime.config_verified_at IS NULL THEN
RETURN NULL;
END IF;
-- Up to max_lines US calls at once. The Costa Rica dialers are stopped (outbound is US-only).
IF (SELECT count(*) FROM public.us_calls WHERE state IN ('reserved', 'started', 'uncertain'))
>= v_runtime.max_lines THEN
RETURN NULL;
END IF;
IF v_runtime.checked_at IS DISTINCT FROM (p_now AT TIME ZONE 'America/Los_Angeles')::date THEN
UPDATE public.us_dialer_runtime
SET checked_at = (p_now AT TIME ZONE 'America/Los_Angeles')::date, dialed_today = 0
WHERE id = 1;
v_runtime.dialed_today := 0;
END IF;
IF v_runtime.dialed_today >= v_runtime.daily_cap THEN
RETURN NULL;
END IF;

-- Owner urgent pass 2026-12-03: every lead's call counts in ONE scan of us_calls.
-- Owner c6 (2026-12-04): SCREENED (call screener, nobody came on) is retryable like VOICEMAIL.
WITH calls_by_lead AS (
SELECT x.lead_id,
count(*) AS calls,
count(*) FILTER (
WHERE NOT (
x.state IN ('failed', 'cancelled')
OR (x.state = 'completed'
AND (x.outcome IS NULL
OR x.outcome IN ('VOICEMAIL', 'SCREENED', 'NO_ANSWER', 'IVR_NO_HUMAN', 'TECHNICAL_FAILURE', 'HUNG_UP')))
)
) AS final_calls,
max(x.created_at) AS last_at,
count(*) FILTER (WHERE x.state = 'completed' AND x.outcome = 'NOT_SPANISH_SPEAKER') AS not_spanish,
count(*) FILTER (WHERE x.state = 'completed' AND x.outcome = 'IVR_NO_HUMAN') AS ivr_calls
FROM public.us_calls x
GROUP BY x.lead_id
),
candidates AS (
SELECT l.id,
COALESCE(h.calls, 0) AS calls,
l.priority_score,
l.created_at,
t.local_time
FROM public.us_leads l
JOIN public.us_campaigns c ON c.id = l.campaign_id
LEFT JOIN calls_by_lead h ON h.lead_id = l.id
CROSS JOIN LATERAL (
SELECT
((p_now AT TIME ZONE COALESCE(NULLIF(l.timezone, ''), 'America/Los_Angeles')))::time AS local_time,
((p_now AT TIME ZONE COALESCE(NULLIF(l.timezone, ''), 'America/Los_Angeles')))::date AS local_day,
extract(isodow FROM (p_now AT TIME ZONE COALESCE(NULLIF(l.timezone, ''), 'America/Los_Angeles')))::int AS local_dow
) t
WHERE c.name = 'EE. UU. · Negocios en español' AND l.dest = 'us'
AND COALESCE(l.excluded_reason, '') = ''
-- A lead whose latest finished call was answered in English (no Spanish) is never dialed.
AND COALESCE(h.not_spanish, 0) = 0
-- Owner c6 (2026-12-04): twice inside a department menu with no human = stop dialing it.
AND COALESCE(h.ivr_calls, 0) < 2
AND (
-- Fresh: the dialing window.
(COALESCE(h.calls, 0) = 0
AND public.us_window_open(l.timezone, p_now, v_runtime.allowed_from, v_runtime.allowed_to))
-- Retry: a later day, at most 3 attempts, owner pickup strips only.
-- WRONG_NUMBER and DO_NOT_CALL never get here (final outcome / exclusion list).
OR (h.calls BETWEEN 1 AND 2 AND h.final_calls = 0
AND t.local_day > (COALESCE(l.last_call_at, h.last_at)
AT TIME ZONE COALESCE(NULLIF(l.timezone, ''), 'America/Los_Angeles'))::date
AND t.local_dow <= 5
AND ((t.local_time >= '07:30'::time AND t.local_time < '09:00'::time)
OR (t.local_time >= '12:00'::time AND t.local_time < '13:00'::time)
OR (t.local_time >= '17:00'::time AND t.local_time < '18:00'::time)))
)
AND NOT EXISTS (SELECT 1 FROM public.us_callbacks cb WHERE cb.lead_id = l.id AND cb.status = 'pending')
AND NOT EXISTS (SELECT 1 FROM public.ai_outbound_do_not_call d WHERE d.phone = l.phone_e164)
-- Already a customer (it called back, texted, or an agent added it): an agent follows up.
AND NOT EXISTS (
SELECT 1 FROM public.prospects p
WHERE NOT p.is_test AND public.phone_key(p.phone) = public.phone_key(l.phone_e164)
)
)
SELECT id INTO v_lead_id
FROM candidates
ORDER BY calls,
priority_score DESC,
local_time DESC,
created_at, id
LIMIT 1;
IF NOT FOUND THEN
RETURN NULL;
END IF;

SELECT * INTO v_lead FROM public.us_leads WHERE id = v_lead_id;
INSERT INTO public.us_calls (lead_id, campaign_id, staff_id, phone, provider_agent_id, is_test)
VALUES (v_lead.id, v_lead.campaign_id, v_staff, v_lead.phone_e164, v_runtime.provider_agent_id, false)
RETURNING id INTO v_call;
UPDATE public.us_leads SET last_call_at = p_now, updated_at = now() WHERE id = v_lead.id;
UPDATE public.us_dialer_runtime SET dialed_today = dialed_today + 1 WHERE id = 1;
RETURN jsonb_build_object(
'call', jsonb_build_object('id', v_call, 'phone', v_lead.phone_e164,
'provider_agent_id', v_runtime.provider_agent_id,
'is_test', false, 'staff_id', v_staff, 'lead_id', v_lead.id),
'lead', jsonb_build_object('id', v_lead.id, 'business_name', v_lead.business_name,
'contact_name', v_lead.contact_name, 'business_type', v_lead.business_type,
'timezone', v_lead.timezone,
'source', v_lead.consent_ref, 'source_note', v_lead.consent_ref_note)
);
END $$;

REVOKE EXECUTE ON FUNCTION public.claim_us_call(timestamptz) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.claim_us_call(timestamptz) TO service_role;

-- ---------------------------------------------------------------------------
-- 2) us_call_to_customer: etapa Interesado + turno + día hábil siguiente
-- ---------------------------------------------------------------------------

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
  v_agent text;
  v_next_day date;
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

  -- Owner c6 (2026-12-04, punto 10): los interesados se reparten POR TURNO entre los agentes
  -- habilitados; el agente de la campaña es el fallback cuando nadie tiene cupo.
  v_agent := COALESCE(public.pick_round_robin_agent(), c.staff_id);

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
      v_agent
    )
    RETURNING id INTO v_prospect;

    INSERT INTO public.conversations (prospect_id, subject)
    VALUES (v_prospect, left(COALESCE(NULLIF(l.business_name, ''), 'Negocio de EE. UU.'), 200));
    INSERT INTO public.assignment_queue (prospect_id, status, assigned_at, assigned_to)
    VALUES (v_prospect, 'assigned', now(), v_agent);
    INSERT INTO public.assignment_history (prospect_id, from_owner_id, to_owner_id, mechanism, reason)
    VALUES (v_prospect, NULL, v_agent, 'manual', 'Negocio de EE. UU. que habló con Anna');
    INSERT INTO public.notifications (staff_id, prospect_id, kind, body)
    VALUES (v_agent, v_prospect, 'assignment',
            left('Anna dejó un negocio de EE. UU. para usted: ' || l.business_name, 300));
    INSERT INTO public.activity_events (agent_id, prospect_id, kind, summary)
    VALUES (v_agent, v_prospect, 'assignment', left('Cliente de Anna (EE. UU.): ' || l.business_name, 300));
  END IF;

  -- Owner c6 (2026-12-04, punto 10): el interesado queda en etapa "Interesado" (arriba en
  -- "Mis prospectos"). Nunca se degrada un ganado/perdido existente.
  UPDATE public.prospects p
  SET stage = 'interested', updated_at = now()
  WHERE p.id = v_prospect AND p.stage NOT IN ('won', 'lost', 'interested');

  -- A day and time the business confirmed with Anna becomes a follow-up, due at that
  -- moment in the business's own time zone (Pacific when unknown). Once per conversation.
  -- Owner rule (2026-12-02): explicit agreement (callback_confirmed), the slot must be in the
  -- future and no later than 45 DAYS after the call ended; anything else is never booked.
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
        VALUES (v_prospect, v_agent, 'callback',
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
  ELSE
    -- Owner c6 (2026-12-04, punto 10): sin hora acordada, el seguimiento humano es el DÍA
    -- HÁBIL siguiente a las 9:00 hora del negocio (salta fin de semana). Idempotente: no se
    -- crea si el prospecto ya tiene un seguimiento futuro de este tipo.
    v_tz := COALESCE(NULLIF(l.timezone, ''), 'America/Los_Angeles');
    v_next_day := ((c.finished_at AT TIME ZONE v_tz)::date + 1);
    WHILE extract(isodow FROM v_next_day) > 5 LOOP
      v_next_day := v_next_day + 1;
    END LOOP;
    v_due := (v_next_day::text || ' 09:00')::timestamp AT TIME ZONE v_tz;
    IF NOT EXISTS (
      SELECT 1 FROM public.followups f
      WHERE f.prospect_id = v_prospect AND f.kind = 'callback' AND f.due_at >= c.finished_at
    ) THEN
      INSERT INTO public.followups (prospect_id, agent_id, kind, title, due_at)
      VALUES (v_prospect, v_agent, 'callback',
              left('Llamar (interesado de Anna): ' || COALESCE(NULLIF(l.business_name, ''), 'Negocio de EE. UU.')
                   || ' · seguimiento día hábil siguiente', 200),
              v_due);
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

REVOKE EXECUTE ON FUNCTION public.us_call_to_customer(uuid) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.us_call_to_customer(uuid) TO service_role;

-- ---------------------------------------------------------------------------
-- 3) Backfill del rescate desde el 3-dic (dueño, punto 10)
-- ---------------------------------------------------------------------------

-- Warm signals in the CLIENT's own words (accents and accent-less spellings, like the prompt).
DO $$
DECLARE
  v_call uuid;
  v_count integer := 0;
BEGIN
  FOR v_call IN
    SELECT DISTINCT c.id
    FROM public.us_calls c,
         jsonb_array_elements(CASE WHEN jsonb_typeof(c.transcript) = 'array' THEN c.transcript ELSE '[]'::jsonb END) t
    WHERE c.is_test = false
      AND c.state = 'completed'
      AND c.outcome IN ('HUNG_UP', 'NOT_INTERESTED')
      AND c.created_at >= '2026-12-03T00:00:00+00:00'
      AND t->>'role' = 'user'
      AND lower(t->>'message') ~ '(est[áa] bien|suena bien|me interesa|me parece bien|en la ma[ñn]ana|en la tarde|a qu[ée] hora|cu[áa]nto cuesta|cu[áa]nto es|el precio|doscientos|doscientas|claro que s[íi])'
  LOOP
    UPDATE public.us_calls
    SET outcome = 'INTERESTED_FOLLOW_UP', ended_reason = 'human'
    WHERE id = v_call AND outcome IN ('HUNG_UP', 'NOT_INTERESTED');
    IF FOUND THEN
      v_count := v_count + 1;
      PERFORM public.us_call_to_customer(v_call);
    END IF;
  END LOOP;
  RAISE NOTICE 'us c6 backfill: % llamadas rescatadas como INTERESTED_FOLLOW_UP', v_count;
END $$;
