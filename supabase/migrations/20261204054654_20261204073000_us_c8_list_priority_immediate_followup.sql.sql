/*
# Guion c8 (dueño 2026-12-04): lista, prioridad y seguimiento inmediato

1. Resumen en palabras simples
   - LISTA (punto 11): se dejan de marcar los negocios que contestaron con un MENÚ automático
     ("press 1", "marque 1") DESDE LA PRIMERA vez (antes se esperaba a la segunda llamada).
     También quedan fuera, desde siempre, los que contestaron en inglés y dijeron que no
     hablan español (ya existía) y los que contestaron con SU PROPIA asistente de IA o
     recepcionista automática de la empresa (resultado RECEPTIONIST_CONTACT de Anna).
     DECISION_MAKER_UNAVAILABLE (persona que puede decidir no estaba) sigue siendo
     reintentable: NO se excluye.
   - PRIORIDAD (punto 11): dentro del orden de marcado, ahora van primero los negocios cuya
     hora local es de 8:00 a 11:30 de la mañana (la franja donde más dueños contestan), sin
     cambiar la ventana de llamadas. Y los oficios que más contratan (Jardinería, Handyman,
     Mudanzas y Aire acondicionado) reciben +10 puntos extra en la puntuación de prioridad
     (us_lead_priority), así como -25 extra las cadenas grandes ya tenía su propio ajuste.
   - RAPIDEZ (punto 9): cuando Anna deja un interesado SIN hora acordada, el seguimiento
     humano ya NO espera al día hábil siguiente a las 9:00: vence DE INMEDIATO (a la hora en
     que terminó la llamada), para que el agente lo vea arriba de "Mis prospectos" ahora
     mismo. Si el interesado aceptó que le manden el TEXTO con el número de demo
     (plw_text_requested), el seguimiento lleva la tarea "Mandar texto con el número de
     demo" en el título.
   - ETIQUETAS (punto 10): el rescate tibio (usRescuedOutcome es código; este punto es de
     etiquetas en SQL) ya no toca a los resultados de máquina: eso ya lo aplica el código
     del runner; aquí solo se recalcula la puntuación con los nuevos bonos.

2. Funciones modificadas (CREATE OR REPLACE, nada de columnas ni tablas nuevas)
   - `us_lead_priority(...)` (misma firma): +10 extra cuando el nombre del negocio/contacto
     es de Jardinería, Handyman, Mudanzas o Aire acondicionado (los oficios del punto 11).
   - `claim_us_call(...)`: la lista "calls_by_lead" cuenta además las llamadas completadas
     con RECEPTIONIST_CONTACT (own-AI); en el WHERE se excluye cualquier lead con una sola
     IVR_NO_HUMAN completada (COALESCE(h.ivr_calls,0) < 1) o una RECEPTIONIST_CONTACT
     completada (= 0). El ORDER BY agrega el bono de franja: los leads cuya hora local cae
     entre 08:00 y 11:30 van primero dentro de su grupo (fresh/retry). Todo lo demás intacto:
     candado, ventana 9-17, franjas de reintento, límite diario, exclusiones DNC/callbacks/
     prospectos/404-604.
   - `us_call_to_customer(...)`: en la rama SIN hora confirmada, el seguimiento 'callback'
     se crea con due_at = finished_at (inmediato) y título "Mandar texto con el número de
     demo" cuando details->>'text_requested' = 'true', o "Llamar (interesado de Anna)" en
     otro caso. La condición de idempotencia (no duplicar seguimientos futuros) se mantiene.
     La rama CON hora confirmada sigue exactamente igual.

3. Backfill (datos)
   - Recalcula la puntuación de TODOS los leads dest='us' de todas las campañas con la
     función nueva (los bonos de oficio; order-only, nadie queda excluido por esto).

4. Seguridad
   - Sin tablas ni columnas nuevas. Las tres funciones siguen SECURITY DEFINER con
     search_path fijo; EXECUTE sigue solo para service_role (se revoca de PUBLIC/anon/
     authenticated otra vez, idempotente). RLS de las tablas tocadas no cambia. No hay
     grants nuevos: ya existen para service_role.
*/

-- ---------------------------------------------------------------------------
-- 1) us_lead_priority: +10 oficios del punto 11 (Jardinería, Handyman, Mudanzas, A/C)
-- ---------------------------------------------------------------------------

CREATE OR REPLACE FUNCTION public.us_lead_priority(
  p_business_name text, p_contact_name text, p_ref text, p_ref_note text,
  p_lang_es boolean, p_gatekeeper boolean
) RETURNS smallint
LANGUAGE sql STABLE
SET search_path TO 'public', 'pg_temp'
AS $function$
WITH flags AS (
  SELECT
    lower(COALESCE(p_business_name, '') || ' ' || COALESCE(p_contact_name, '')) AS names,
    lower(COALESCE(p_ref, '') || ' ' || COALESCE(p_ref_note, '')) AS refs,
    lower(COALESCE(p_contact_name, '')) AS contact
)
SELECT greatest(0, least(100, (
  SELECT 50
    + CASE WHEN refs LIKE '%elclasificado%' THEN 30 ELSE 0 END
    + CASE WHEN btrim(contact) <> '' THEN 15 ELSE 0 END
    + CASE WHEN names ~ '(handyman|plom[ae]r[oa]s?|plomer[ií]a|techos?|roof(ing)?|y hijos|hermanos|reparaci[óo]n|jardiner[íi]a|jard[íi]n|pintur[ao]|pintor|taller|mec[áa]nic[oa]|llantas|mudanzas|alba[ñn]il|cerrajer[íi]a|herrer[íi]a|carpinter[íi]a|aire acondicionado|fumigaci[óo]n|[áa]rboles|drenaje|drywall|azulejos|limpieza|construction|remodel)'
      THEN 15 ELSE 0 END
    -- Owner c8 (punto 11): estos cuatro oficios cierran más: un poco más de prioridad.
    + CASE WHEN names ~ '(handyman|jardiner[íi]a|jard[íi]n|landscap|mudanzas|moving|aire acondicionado|air cond|hvac)'
      THEN 10 ELSE 0 END
    + CASE WHEN contact ~ '\m(j[óo]se|juan|luis|carlos|jorge|miguel|[áa]ngel|mar[íi]a|ana|rosa|pedro|pablo|jes[úu]s|manuel|fernando|ra[úu]l|javier|alejandro|diego|arturo|ram[óo]n|hern[áa]ndez|g[óo]mez|mart[íi]nez|lopez|gonz[áa]lez|rodr[íi]guez|p[ée]rez|s[áa]nchez|ram[íi]rez|torres|flores|v[áa]squez|guti[ée]rrez|castillo|morales|ortega|cruz|ch[áa]vez|m[ée]ndez|vargas|castro|r[íi]os|mora|salazar|fuentes|guerrero|romero|herrera|medina|aguilar|v[áa]ldez|ben[íi]tez|c[óo]rdova|solano|quintero)\M'
      THEN 10 ELSE 0 END
    + CASE WHEN p_lang_es THEN 20 ELSE 0 END
    - CASE WHEN p_gatekeeper THEN 25 ELSE 0 END
    - CASE WHEN names ~ '(mr\.? ?rooter|roto.?rooter|benjamin franklin|\mars( |,|$)|rescue rooter|one hour|service experts|mister sparky|mr\.? ?handyman|molly maid|servpro|terminix|orkin|\bace\b|sears|angi|homeadvisor)'
      THEN 40 ELSE 0 END
)))::smallint
FROM flags;
$function$;

-- Backfill: rescoring de todos los leads vivos de EE. UU. (order-only; igual que en c6).
UPDATE public.us_leads l
SET priority_score = public.us_lead_priority(
  l.business_name, l.contact_name, l.consent_ref, l.consent_ref_note,
  EXISTS (SELECT 1 FROM public.us_calls c WHERE c.lead_id = l.id AND c.details->>'language' = 'es'),
  EXISTS (
    SELECT 1 FROM public.us_calls c
    WHERE c.lead_id = l.id AND c.outcome IN ('RECEPTIONIST_CONTACT', 'IVR_NO_HUMAN')
      AND NOT EXISTS (
        SELECT 1 FROM public.us_calls c2
        WHERE c2.lead_id = l.id AND c2.details->>'language' = 'es'
      )
  )
)
WHERE l.dest = 'us';

-- Reclasificar/import rescoring (pass 4): misma función nueva, sin cambios de flujo.
CREATE OR REPLACE FUNCTION public.us_classify_lead_rows(p_campaign_id uuid)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO 'public', 'pg_temp'
AS $function$
DECLARE
  v_marked int := 0;
BEGIN
  IF NOT public.is_admin() THEN
    RAISE EXCEPTION 'No autorizado.';
  END IF;

  TRUNCATE public.us_classify_work;

  INSERT INTO public.us_classify_work (id, norm, dest, tz)
  SELECT l.id,
    CASE WHEN regexp_replace(l.raw_phone, '\D', '', 'g') ~ '^(506)?[2-8][0-9]{7}$'
      THEN '+506' || right(regexp_replace(l.raw_phone, '\D', '', 'g'), 8)
      ELSE public.us_normalize_phone(l.raw_phone) END,
    CASE WHEN regexp_replace(l.raw_phone, '\D', '', 'g') ~ '^(506)?[2-8][0-9]{7}$'
      THEN 'cr'
      ELSE public.classify_us_phone(public.us_normalize_phone(l.raw_phone)) END,
    l.timezone
  FROM public.us_leads l
  WHERE l.campaign_id = p_campaign_id AND l.dest = 'invalid' AND l.raw_phone <> '';

  UPDATE public.us_classify_work m SET dest = r.dest
  FROM (
    SELECT m2.id,
      CASE
        WHEN m2.dest = 'us' AND m2.norm IS NULL THEN 'invalid'
        WHEN m2.dest = 'us' AND EXISTS (
          SELECT 1 FROM public.ai_outbound_do_not_call d WHERE d.phone = m2.norm) THEN 'dnc'
        WHEN m2.dest = 'us' AND EXISTS (
          SELECT 1 FROM public.us_leads x
          WHERE x.campaign_id = p_campaign_id AND x.id <> m2.id
            AND x.dest IN ('us', 'dnc') AND x.phone_e164 = m2.norm) THEN 'dup'
        WHEN m2.dest = 'us' AND EXISTS (
          SELECT 1 FROM public.us_leads x
          JOIN public.us_leads me ON me.id = m2.id
          WHERE x.campaign_id = p_campaign_id AND x.id <> m2.id
            AND x.dest = 'invalid' AND x.raw_phone <> ''
            AND public.us_normalize_phone(x.raw_phone) = m2.norm
            AND (x.created_at < me.created_at
                 OR (x.created_at = me.created_at AND x.id < me.id))
        ) THEN 'dup'
        WHEN m2.dest = 'us' AND m2.tz <> '' AND NOT EXISTS (
          SELECT 1 FROM pg_catalog.pg_timezone_names z WHERE z.name = m2.tz) THEN 'invalid'
        ELSE m2.dest
      END AS dest
    FROM public.us_classify_work m2
  ) r
  WHERE m.id = r.id AND r.dest IS DISTINCT FROM m.dest;

  SELECT count(*) INTO v_marked FROM public.us_classify_work;

  UPDATE public.us_leads l SET
    phone_e164 = m.norm,
    dest = m.dest,
    timezone = m.tz,
    excluded_reason = CASE m.dest
      WHEN 'us' THEN ''
      WHEN 'dup' THEN 'Duplicado por número completo.'
      WHEN 'dnc' THEN 'En la lista de no llamar.'
      WHEN 'cr' THEN 'Número de Costa Rica: pertenece a las campañas CR, no aquí.'
      WHEN 'ca' THEN 'Número de Canadá: fuera del mercado de esta campaña.'
      WHEN 'other' THEN 'Número +1 fuera de EE. UU. continental o de tarifa especial.'
      ELSE 'Teléfono ilegible.'
    END,
    updated_at = now()
  FROM public.us_classify_work m
  WHERE l.id = m.id;

  TRUNCATE public.us_classify_work;

  UPDATE public.us_leads l
  SET priority_score = public.us_lead_priority(
    l.business_name, l.contact_name, l.consent_ref, l.consent_ref_note,
    EXISTS (SELECT 1 FROM public.us_calls c WHERE c.lead_id = l.id AND c.details->>'language' = 'es'),
    EXISTS (
      SELECT 1 FROM public.us_calls c
      WHERE c.lead_id = l.id AND c.outcome IN ('RECEPTIONIST_CONTACT', 'IVR_NO_HUMAN')
        AND NOT EXISTS (
          SELECT 1 FROM public.us_calls c2
          WHERE c2.lead_id = l.id AND c2.details->>'language' = 'es'
        )
    )
  )
  WHERE l.campaign_id = p_campaign_id AND l.dest = 'us';

  RETURN jsonb_build_object('classified', v_marked);
END $function$;

-- ---------------------------------------------------------------------------
-- 2) claim_us_call: menú desde la 1ª vez, IA propia excluida, bono 08:00-11:30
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
-- Owner c8 (2026-12-04, punto 11): NOT_SPANISH_SPEAKER y RECEPTIONIST_CONTACT (el negocio
-- contestó con su propia IA/recepcionista automática) cuentan también.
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
count(*) FILTER (WHERE x.state = 'completed' AND x.outcome = 'IVR_NO_HUMAN') AS ivr_calls,
count(*) FILTER (WHERE x.state = 'completed' AND x.outcome = 'RECEPTIONIST_CONTACT') AS own_ai
FROM public.us_calls x
GROUP BY x.lead_id
),
candidates AS (
SELECT l.id,
COALESCE(h.calls, 0) AS calls,
l.priority_score,
l.created_at,
t.local_time,
-- Owner c8 (punto 11): la franja donde más dueños contestan va primero dentro de su grupo.
CASE WHEN t.local_time BETWEEN '08:00'::time AND '11:30'::time THEN 1 ELSE 0 END AS morning_bonus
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
-- Owner c8 (punto 11): UN menú automático con nadie ("press 1") y ya no se marca. La IA
-- propia del negocio (RECEPTIONIST_CONTACT) tampoco. DECISION_MAKER_UNAVAILABLE sigue
-- siendo reintentable (final_calls la cuenta como conversación, como antes).
AND COALESCE(h.ivr_calls, 0) < 1
AND COALESCE(h.own_ai, 0) = 0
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
morning_bonus DESC,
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
-- 3) us_call_to_customer: seguimiento inmediato + tarea de texto (puntos 8 y 9)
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
  v_text boolean;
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
  -- Owner c8 (punto 8): cuando el interesado aceptó el TEXTO con el número de demo, la
  -- tarea del seguimiento es mandar ese texto (el número ya contesta la recepcionista).
  v_text := COALESCE(c.details->>'text_requested', '') = 'true';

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
    -- Owner c8 (punto 9): sin hora acordada, el seguimiento humano vence DE INMEDIATO (a la
    -- hora en que terminó la llamada), no al día hábil siguiente: el interesado se ve arriba
    -- de "Mis prospectos" ahora mismo. La tarea es mandar el texto con el número de demo
    -- cuando Anna lo acordó (punto 8), o llamar de seguimiento en otro caso. Idempotente.
    v_due := c.finished_at;
    IF NOT EXISTS (
      SELECT 1 FROM public.followups f
      WHERE f.prospect_id = v_prospect AND f.kind = 'callback' AND f.due_at >= c.finished_at
    ) THEN
      INSERT INTO public.followups (prospect_id, agent_id, kind, title, due_at)
      VALUES (v_prospect, v_agent, 'callback',
              left(CASE WHEN v_text
                        THEN 'Mandar texto con el número de demo: ' || COALESCE(NULLIF(l.business_name, ''), 'Negocio de EE. UU.')
                        ELSE 'Llamar (interesado de Anna): ' || COALESCE(NULLIF(l.business_name, ''), 'Negocio de EE. UU.')
                   END, 200),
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
