/*
# Los que dijeron "no, gracias" salen de Interesados (2026-12-04)

1. Resumen en palabras simples
   - Algunos negocios que le dijeron a Anna "no, gracias" quedaron en la etapa "Interesado".
     Dos causas: (a) el rescate de c6 (backfill en SQL) pasaba a interesado cualquier llamada
     con una palabra tibia ("está bien", "claro") sin revisar si el cliente había dicho que no
     ("No, está bien, gracias" es un no); (b) a veces el análisis de la llamada marcaba
     INTERESTED_FOLLOW_UP aunque el cliente terminó diciendo que no.
   - Regla (la misma que ahora aplica el marcador, us-dialer/provider.js): una llamada
     INTERESTED_FOLLOW_UP pasa a NOT_INTERESTED cuando lo ÚLTIMO claro que dijo el cliente fue un
     no ("no gracias", "no me interesa", "no, está bien", "no lo necesito", "ahorita no"...) y
     no aceptó nada concreto (ni correo, ni día y hora, ni el texto con el número de demo, ni
     información por correo). Un "no" seguido de interés real ("no gracias… ¿y cuánto cuesta?")
     se queda como interesado.

2. Funciones nuevas (sin acceso a datos, IMMUTABLE; EXECUTE solo service_role)
   - `us_turn_kind(text)`: 'decline' | 'warm' | 'weak' | NULL para una frase del cliente.
   - `us_client_said_no(jsonb)`: true si la última frase clara del cliente (no o interés) es un no.
   - `us_agreed_to_something(jsonb)`: true si los detalles de la llamada traen correo, hora
     confirmada, texto aceptado o información por correo pedida.

3. Corrección de datos (una vez)
   - Llamadas de EE. UU. completadas desde el 3-dic con INTERESTED_FOLLOW_UP que cumplen la regla
     pasan a NOT_INTERESTED; quedan marcadas con details.outcome_fix = 'said_no_20261204'.
   - Sus prospectos (origen 'ai_call_us') que siguen en "Interesado" y ya no tienen ninguna otra
     llamada con interés (ni del remarcador) pasan a "Perdido". Se cierran sus seguimientos
     automáticos de Anna ("Llamar (interesado de Anna)…", "Mandar texto con el número de demo…"),
     se cancela la solicitud pendiente de esa llamada y queda una nota en la actividad del
     agente. Un prospecto que el agente ya movió a otra etapa no se toca.

4. Seguridad
   - Sin tablas, columnas, RLS ni permisos nuevos para el navegador.
*/

CREATE OR REPLACE FUNCTION public.us_turn_kind(p_message text)
RETURNS text
LANGUAGE sql
IMMUTABLE
SET search_path = pg_catalog, pg_temp
AS $$
  -- Plain words: lowercase, no accents, no punctuation, padded with spaces (as provider.js).
  SELECT CASE
    WHEN s.said ~ ' (no (me|nos) interesa|no (estoy|estamos) interesad[oa]s?|no gracias|no muchas gracias|no esta bien|no por ahora|por ahora no|por el momento no|ahorita no|no (lo |la )?(necesito|necesitamos|ocupo|ocupamos)|no (me|nos) hace falta|no (me|nos) llamen?|no (vuelva|vuelvan) a llamar|quite(me|nos)? de (su|la) lista|not interested|no thank you|no thanks) '
      THEN 'decline'
    WHEN s.said ~ ' (me interesa|nos interesa|suena bien|me parece bien|cuanto cuesta|cuanto es|cuanto cobran?|el precio|a que hora|claro que si|si claro|mandeme|mandemelo|mandemela) '
      THEN 'warm'
    WHEN s.said ~ ' (esta bien|en la manana|en la tarde|doscientos|doscientas) '
      THEN 'weak'
  END
  FROM (
    SELECT ' ' || btrim(regexp_replace(
      translate(lower(COALESCE(p_message, '')),
                'áàâäéèêëíìîïóòôöúùûüñçÁÀÂÄÉÈÊËÍÌÎÏÓÒÔÖÚÙÛÜÑÇ',
                'aaaaeeeeiiiioooouuuuncaaaaeeeeiiiioooouuuunc'),
      '[^a-z0-9]+', ' ', 'g')) || ' ' AS said
  ) s
$$;

CREATE OR REPLACE FUNCTION public.us_client_said_no(p_transcript jsonb)
RETURNS boolean
LANGUAGE sql
IMMUTABLE
SET search_path = pg_catalog, pg_temp
AS $$
  SELECT COALESCE((
    SELECT k.kind = 'decline'
    FROM jsonb_array_elements(
           CASE WHEN jsonb_typeof(p_transcript) = 'array' THEN p_transcript ELSE '[]'::jsonb END
         ) WITH ORDINALITY AS t(turn, n)
    CROSS JOIN LATERAL (SELECT public.us_turn_kind(t.turn->>'message') AS kind) k
    WHERE t.turn->>'role' = 'user' AND k.kind IN ('decline', 'warm')
    ORDER BY t.n DESC
    LIMIT 1
  ), false)
$$;

CREATE OR REPLACE FUNCTION public.us_agreed_to_something(p_details jsonb)
RETURNS boolean
LANGUAGE sql
IMMUTABLE
SET search_path = pg_catalog, pg_temp
AS $$
  SELECT btrim(COALESCE(p_details->>'contact_email', '')) <> ''
      OR COALESCE(p_details->>'callback_confirmed', '') = 'true'
      OR COALESCE(p_details->>'text_requested', '') = 'true'
      OR COALESCE(p_details->>'email_requested', '') = 'true'
$$;

REVOKE EXECUTE ON FUNCTION public.us_turn_kind(text) FROM PUBLIC, anon, authenticated;
REVOKE EXECUTE ON FUNCTION public.us_client_said_no(jsonb) FROM PUBLIC, anon, authenticated;
REVOKE EXECUTE ON FUNCTION public.us_agreed_to_something(jsonb) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.us_turn_kind(text) TO service_role;
GRANT EXECUTE ON FUNCTION public.us_client_said_no(jsonb) TO service_role;
GRANT EXECUTE ON FUNCTION public.us_agreed_to_something(jsonb) TO service_role;

DO $$
DECLARE
  v_calls integer;
  v_moved uuid[];
BEGIN
  -- 1) Calls: a soft "interested" that ended on a clear "no", with nothing agreed.
  UPDATE public.us_calls c
  SET outcome = 'NOT_INTERESTED',
      details = c.details || jsonb_build_object('outcome_fix', 'said_no_20261204')
  WHERE NOT c.is_test
    AND c.state = 'completed'
    AND c.outcome = 'INTERESTED_FOLLOW_UP'
    AND c.created_at >= '2026-12-03T00:00:00+00:00'
    AND NOT public.us_agreed_to_something(c.details)
    AND public.us_client_said_no(c.transcript);
  GET DIAGNOSTICS v_calls = ROW_COUNT;

  -- 2) Their prospects, still in "Interesado" and with no other sign of interest: Perdido.
  WITH lead_calls AS (
    SELECT p.id AS prospect_id, c.outcome, c.details
    FROM public.prospects p
    JOIN public.us_calls c
      ON (p.idempotency_key LIKE 'us:%' AND c.lead_id::text = substring(p.idempotency_key FROM 4))
      OR c.phone = p.phone
    WHERE p.stage = 'interested' AND NOT p.is_test AND p.source = 'ai_call_us' AND NOT c.is_test
  )
  SELECT array_agg(DISTINCT lc.prospect_id) INTO v_moved
  FROM lead_calls lc
  WHERE lc.details->>'outcome_fix' = 'said_no_20261204'
    AND NOT EXISTS (
      SELECT 1 FROM lead_calls other
      WHERE other.prospect_id = lc.prospect_id
        AND (COALESCE(other.outcome IN ('APPOINTMENT_CONFIRMED', 'INTERESTED_FOLLOW_UP', 'EMAIL_INFO_REQUESTED',
                                        'CALLBACK_REQUESTED', 'DEMO_SCHEDULED'), false)
             OR COALESCE(other.details->>'callback_confirmed', '') = 'true')
    )
    AND NOT EXISTS (
      SELECT 1 FROM public.prospect_remarker_calls r
      WHERE r.prospect_id = lc.prospect_id
        AND r.outcome IN ('APPOINTMENT_CONFIRMED', 'INTERESTED_FOLLOW_UP', 'EMAIL_INFO_REQUESTED',
                          'CALLBACK_REQUESTED', 'DEMO_SCHEDULED')
    );

  IF v_moved IS NOT NULL THEN
    UPDATE public.prospects p
    SET stage = 'lost', updated_at = now()
    WHERE p.id = ANY (v_moved);

    -- Anna's automatic follow-ups for these interesados are no longer due.
    UPDATE public.followups f
    SET completed = true
    WHERE f.prospect_id = ANY (v_moved)
      AND NOT f.completed
      AND f.kind = 'callback'
      AND (f.title LIKE 'Llamar (interesado de Anna):%'
           OR f.title LIKE 'Mandar texto con el número de demo:%');

    -- The request saved from the corrected call leaves "pendientes" (one taken by an agent stays).
    UPDATE public.ai_call_requests a
    SET status = 'canceled', status_at = now()
    WHERE a.prospect_id = ANY (v_moved)
      AND a.status = 'pending'
      AND EXISTS (
        SELECT 1 FROM public.us_calls c
        WHERE c.conversation_id = a.conversation_id
          AND c.details->>'outcome_fix' = 'said_no_20261204'
      );

    INSERT INTO public.activity_events (agent_id, prospect_id, kind, summary)
    SELECT p.owner_id, p.id, 'stage_change',
           'Movido a Perdido: el cliente le dijo que no a Anna (corrección del 4 de diciembre)'
    FROM public.prospects p
    WHERE p.id = ANY (v_moved) AND p.owner_id IS NOT NULL;

    -- Lost prospects free agent capacity, as set_prospect_stage does.
    PERFORM public.process_waiting_queue();
  END IF;

  RAISE NOTICE 'us said-no fix: % llamadas a NOT_INTERESTED, % prospectos a Perdido',
    v_calls, COALESCE(array_length(v_moved, 1), 0);
END $$;
