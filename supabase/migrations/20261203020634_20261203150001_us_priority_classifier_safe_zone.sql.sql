/*
# US lead priority: fix classifier (restore safe-zone pass) with priority rescore

1. Summary
   The previous attempt at `us_classify_lead_rows` in 20261203150000_us_lead_priority.sql
   accidentally dropped the safe-zone pass (Pacific/Honolulu and America/Anchorage suggestion
   from 20261202200844) — the queue for 808/907 leads would lose its zone and the dialer would
   misjudge their window. This restores the EXACT current function (safe zone included) and
   adds only the priority-rescore pass (owner request 2026-12-03).

2. Modified functions
   - `us_classify_lead_rows`: passes 1-3 exactly as in 20261202200844 (normalize, safe zone,
     DNC/dup/tz validation, bulk update) + new pass 4: rescore priority of every dest='us'
     lead of the campaign. Nothing is deleted or excluded; order-only.
   - No other object changes. `claim_us_call` and `us_lead_priority` are already correct
     from 20261203150000.

3. Security
   - No grant, RLS or policy change; the function keeps its is_admin() gate and definer rights.
*/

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
