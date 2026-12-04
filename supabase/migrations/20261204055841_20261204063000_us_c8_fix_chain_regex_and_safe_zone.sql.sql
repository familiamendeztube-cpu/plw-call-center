/*
# Guion c8, corrección: límites de palabra en cadenas y zona segura al reclasificar

1. Resumen en palabras simples
   - Corrige dos descuidos de la pasada c8 anterior (mismo día):
     a) La lista de cadenas grandes en us_lead_priority volvía a usar \b (que en Postgres es
        un retroceso, no un límite de palabra), así que "Ace Handyman" dejaba de reconocerse
        como cadena. Se usan \m ... \M como en la versión anterior, y "angi" vuelve a llevar
        límites de palabra.
     b) us_classify_lead_rows había perdido la zona segura para números de EE. UU. sin zona
        horaria (808 → Pacific/Honolulu, 907 → America/Anchorage). Se restaura exactamente
        como estaba.
   - Nada cambia para el dueño: mismas puntuaciones que antes de c8 (más los bonos de oficio
     nuevos), y la importación vuelve a sugerir la zona horaria de Hawái y Alaska.

2. Funciones modificadas (CREATE OR REPLACE)
   - `us_lead_priority(...)`: misma firma; solo cambia el término de cadenas.
   - `us_classify_lead_rows(...)`: misma firma; se restaura el UPDATE de zona segura (paso 1½)
     entre la pasada de normalizado y la pasada de exclusiones.

3. Seguridad
   - Igual que antes: SECURITY DEFINER, search_path fijo, EXECUTE solo para service_role.
*/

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
    + CASE WHEN names ~ '(handyman|jardiner[íi]a|jard[íi]n|landscap|mudanzas|moving|aire acondicionado|air cond|hvac)'
      THEN 10 ELSE 0 END
    + CASE WHEN contact ~ '\m(j[óo]se|juan|luis|carlos|jorge|miguel|[áa]ngel|mar[íi]a|ana|rosa|pedro|pablo|jes[úu]s|manuel|fernando|ra[úu]l|javier|alejandro|diego|arturo|ram[óo]n|hern[áa]ndez|g[óo]mez|mart[íi]nez|lopez|gonz[áa]lez|rodr[íi]guez|p[ée]rez|s[áa]nchez|ram[íi]rez|torres|flores|v[áa]squez|guti[ée]rrez|castillo|morales|ortega|cruz|ch[áa]vez|m[ée]ndez|vargas|castro|r[íi]os|mora|salazar|fuentes|guerrero|romero|herrera|medina|aguilar|v[áa]ldez|ben[íi]tez|c[óo]rdova|solano|quintero)\M'
      THEN 10 ELSE 0 END
    + CASE WHEN p_lang_es THEN 20 ELSE 0 END
    - CASE WHEN p_gatekeeper THEN 25 ELSE 0 END
    - CASE WHEN names ~ '(mr\.? ?rooter|roto.?rooter|benjamin franklin|\mars( |,|$)|rescue rooter|one hour|service experts|mister sparky|mr\.? ?handyman|molly maid|servpro|terminix|orkin|\mace (handyman|hardware)\M|sears|\mangi\M|homeadvisor)'
      THEN 40 ELSE 0 END
)))::smallint
FROM flags;
$function$;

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

  -- Pass 1: normalize + classify every pending row in one scan.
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

  -- Suggested zone for areas outside continental time (original rule): only for US rows
  -- imported without a timezone.
  UPDATE public.us_classify_work m SET tz = CASE substring(m.norm, 3, 3)
    WHEN '808' THEN 'Pacific/Honolulu' WHEN '907' THEN 'America/Anchorage' ELSE m.tz END
  WHERE m.dest = 'us' AND m.tz = '';

  -- Pass 2: DNC, duplicates (existing queue rows or an earlier row of this same batch) and
  -- unknown-timezone validation, all set-based.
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

  -- Pass 3: one bulk UPDATE with the same excluded_reason texts as before.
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

  -- Pass 4 (owner 2026-12-03): rescore the dialing priority of every live US lead. Order-only:
  -- no lead changes dest, nothing is deleted or excluded.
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

REVOKE EXECUTE ON FUNCTION public.us_lead_priority(text, text, text, text, boolean, boolean) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.us_lead_priority(text, text, text, text, boolean, boolean) TO service_role;
REVOKE EXECUTE ON FUNCTION public.us_classify_lead_rows(uuid) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.us_classify_lead_rows(uuid) TO service_role;
