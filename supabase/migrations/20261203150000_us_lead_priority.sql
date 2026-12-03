/*
# US lead priority: score + dialing order (order-only; nobody excluded)

1. Summary
   Owner request (2026-12-03): dial the most promising leads first WITHOUT deleting or
   excluding anyone — only the ORDER changes. Inside the existing rules (per-zone calling
   window, never-called leads first, smart retries) the dialer now prefers higher priority.

2. New column
   - `us_leads.priority_score` (smallint, NOT NULL, default 0, clamped 0-100).
   Tiers: ALTA >= 70, MEDIA 40-69, BAJA < 40. Starts at 50 and adjusts:
     +30 the lead really comes from El Clasificado (consent_ref/consent_ref_note).
     +15 a contact name to ask for.
     +15 small owner-run business signals (handyman, plomero, techos, roof, "y hijos",
         "hermanos", reparacion, jardineria, pintura, taller, mudanzas, albanil...).
     +10 a Spanish first or last name (accent-tolerant match).
     +20 a previous call where the person answered in Spanish (us_calls.details.language='es').
     -40 chains/franchises (Mr. Rooter, Roto-Rooter, Benjamin Franklin, ARS, One Hour, Ace,
         Service Experts, Mr. Handyman, Molly Maid, Servpro, Terminix, Orkin, Rescue Rooter,
         Mister Sparky, Sears, Angi, HomeAdvisor).
     -25 previous calls that only ever reached a receptionist or an IVR menu.

3. New helper + changed functions
   - `us_lead_priority(...)`: the scoring in ONE place (SQL, STABLE), used by the backfill
     here and by `us_classify_lead_rows`. Accent-tolerant via character classes, no extension.
   - `us_classify_lead_rows` gains a 4th pass: it rescores EVERY dest='us' lead of the
     campaign on each import or "Reclasificar lista", so new imports get a score too.
   - `claim_us_call` ORDER BY is now: never-called first, then priority DESC, then the
     east-coast-first local time, then creation order. No WHERE change: nothing new is
     excluded; DO_NOT_CALL, dead numbers, duplicates and callbacks keep their exclusions.

4. Security
   - No grant, RLS or policy change. `us_leads` keeps its admin-only read policy (the new
     column flows through the existing grants); both functions keep their EXECUTE grants and
     their is_admin() / runtime gates. `us_lead_priority` is REVOKEd from PUBLIC/anon
     (least privilege; the definer functions call it).

5. Notes
   - Backfill: every existing dest='us' lead of every campaign is scored in this migration.
*/

ALTER TABLE public.us_leads
  ADD COLUMN IF NOT EXISTS priority_score smallint NOT NULL DEFAULT 0;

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
    + CASE WHEN contact ~ '\m(j[óo]se|juan|luis|carlos|jorge|miguel|[áa]ngel|mar[íi]a|ana|rosa|pedro|pablo|jes[úu]s|manuel|fernando|ra[úu]l|javier|alejandro|diego|arturo|ram[óo]n|hern[áa]ndez|g[óo]mez|mart[íi]nez|lopez|gonz[áa]lez|rodr[íi]guez|p[ée]rez|s[áa]nchez|ram[íi]rez|torres|flores|v[áa]squez|guti[ée]rrez|castillo|morales|ortega|cruz|ch[áa]vez|m[ée]ndez|vargas|castro|r[íi]os|mora|salazar|fuentes|guerrero|romero|herrera|medina|aguilar|v[áa]ldez|ben[íi]tez|c[óo]rdova|solano|quintero)\M'
      THEN 10 ELSE 0 END
    + CASE WHEN p_lang_es THEN 20 ELSE 0 END
    - CASE WHEN p_gatekeeper THEN 25 ELSE 0 END
    - CASE WHEN names ~ '(mr\.? ?rooter|roto.?rooter|benjamin franklin|\mars( |,|$)|rescue rooter|one hour|service experts|mister sparky|mr\.? ?handyman|molly maid|servpro|terminix|orkin|\bace\b|sears|angi|homeadvisor)'
      THEN 40 ELSE 0 END
)))::smallint
FROM flags;
$function$;

-- Backfill every existing US lead of every campaign (nobody is deleted or excluded).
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

-- Reclasificar/import rescoring: pass 4 inside the existing admin function (same 3 passes,
-- then the rescore; nothing else changed).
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

-- The dialer's pick: never-called leads first, then the priority, then east coast first.
-- Only the ORDER changed: the WHERE keeps every existing exclusion rule.
CREATE OR REPLACE FUNCTION public.claim_us_call(p_now timestamp with time zone DEFAULT now())
 RETURNS jsonb
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public', 'pg_temp'
AS $function$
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

-- Fresh leads first (normal window, 09:00-17:00 the lead's own zone), then smart retries:
-- a lead that reached no conversation gets another day, at most THREE attempts, and only in
-- the strips when owners pick up (07:30-09:00, 12:00-13:00, 17:00-18:00 local, weekdays).
-- Inside each group the HIGHEST PRIORITY goes first (owner 2026-12-03), then the east coast
-- (its local clock is ahead, so its window opens first), then creation order. An agreed
-- callback is Alejandro's (a follow-up on his Hoy list, made by us_call_to_customer); Anna
-- never redials it. Invalid numbers (404/604) carry an excluded_reason and are skipped.
SELECT l.id INTO v_lead_id
FROM public.us_leads l
JOIN public.us_campaigns c ON c.id = l.campaign_id
CROSS JOIN LATERAL (
SELECT count(*) AS calls,
count(*) FILTER (
WHERE NOT (
x.state IN ('failed', 'cancelled')
OR (x.state = 'completed'
AND (x.outcome IS NULL
OR x.outcome IN ('VOICEMAIL', 'NO_ANSWER', 'IVR_NO_HUMAN', 'TECHNICAL_FAILURE', 'HUNG_UP')))
)
) AS final_calls,
max(x.created_at) AS last_at
FROM public.us_calls x
WHERE x.lead_id = l.id
) h
CROSS JOIN LATERAL (
SELECT
((p_now AT TIME ZONE COALESCE(NULLIF(l.timezone, ''), 'America/Los_Angeles'))::date) AS local_day,
((p_now AT TIME ZONE COALESCE(NULLIF(l.timezone, ''), 'America/Los_Angeles')))::time AS local_time,
extract(isodow FROM (p_now AT TIME ZONE COALESCE(NULLIF(l.timezone, ''), 'America/Los_Angeles')))::int AS local_dow
) t
WHERE c.name = 'EE. UU. · Negocios en español' AND l.dest = 'us'
AND COALESCE(l.excluded_reason, '') = ''
AND (
-- Fresh: the dialing window.
(h.calls = 0
 AND public.us_window_open(l.timezone, p_now, v_runtime.allowed_from, v_runtime.allowed_to))
-- Retry: a later day, at most 3 attempts, owner pickup strips only.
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
ORDER BY h.calls,
l.priority_score DESC,
(p_now AT TIME ZONE COALESCE(NULLIF(l.timezone, ''), 'America/Los_Angeles'))::time DESC,
l.created_at, l.id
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
END $function$;

REVOKE EXECUTE ON FUNCTION public.us_lead_priority(text, text, text, text, boolean, boolean) FROM PUBLIC, anon;
