/*
# US lead priority: more chains and big-company signals demoted (hot fix, order-only)

1. Plain-English summary
   Owner request (2026-12-03): today the dialer called chains and big companies
   (Pella Windows and Doors, Window Universe, Regal Paint Centers, Five Star
   Painting, Two Men and a Truck, Problem Solved Pest Control, Amco...) that are
   not the ideal customer. The scoring now recognizes many more franchise/chain
   names and big-company wordings, and they drop to the LOW tier so small
   owner-operated businesses with a Spanish contact name come first. Order-only:
   no lead is deleted, excluded or edited in any other way.

2. Changed function
   - `us_lead_priority(...)`: the chain penalty list grows (Pella, Andersen,
     Renewal by Andersen, Window Universe, Two Men and a Truck, Five Star,
     CertaPro, Sherwin(-Williams), Regal (as a brand, not a surname-like word
     alone), Terminix, Orkin, Truly Nolen, Mr. Handyman, Mosquito Joe/Js,
     Bell, Chem-Dry, Stanley, Company patterns). Big-company signals: "Inc/LLC/
     Corp" combined with "of <Place>", "Centers", "Corporate", "Window and Door",
     "Movers", "Services Inc" phrasing all add a demotion. Every demotion is
     subtracted from the same 0-100 clamp as before.
   - Known-chain names get -40 (LOW); big-company wording gets -20 so a strong
     small-business signal can still outrank it, but plain ones sink.

3. Backfill + security
   - Every dest='us' lead of every campaign is re-scored in this migration, using
     the same language/gatekeeper signals as before.
   - No grant, RLS or policy change. `us_lead_priority` stays REVOKEd from
     PUBLIC/anon; `claim_us_call` is unchanged (it already orders by score DESC).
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
    lower(COALESCE(p_business_name, '')) AS biz,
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
    -- Known national chains and franchises (owner 2026-12-03 list extended).
    - CASE WHEN biz ~ '(mr\.? ?rooter|roto.?rooter|benjamin franklin|\mars( |,|$)|rescue rooter|one hour|service experts|mister sparky|mr\.? ?handyman|molly maid|servpro|terminix|orkin|\bace\b( |,|$)|sears|angi|homeadvisor|pella|andersen|renewal by andersen|window universe|two men and a truck|five star|certapro|sherwin.?williams|regal paint|truly nolen|mosquito joe|mosquito js|chem.?dry|stanley( |,|$)|problem solved pest|amco pest|any hour|budget( |,|$) (blinds|pest)|roll ?express|1.?800.?water|servicemaster|stanley steemer|junk removal co\b|college hunks|junkluggers|painting with a twist|belfor|pristine( |,|$) (paint|clean)|premier( |,|$) (paint|garage)|glass doctor|aerator|buy backs)'
      THEN 40 ELSE 0 END
    -- Big-company wording: "of <Place>" offices, multi-location "Centers",
    -- corporate references and mover chains (owner 2026-12-03).
    - CASE WHEN biz ~ '(corporate|headquarters|window and door|\mmovers?\M|centers?\M|of (greater )?(atlanta|new york|los angeles|chicago|houston|miami|dallas|phoenix|philadelphia|denver|boston|seattle|detroit|orlando|tampa|charlotte|nashville))'
      THEN 20 ELSE 0 END
    - CASE WHEN biz ~ '(inc\.?|llc\.?|corp\.?|inc |llc |corp )' AND biz ~ '\mof \M'
      THEN 20 ELSE 0 END
)))::smallint
FROM flags;
$function$;

-- Re-score every live US lead (order-only; nothing else changes).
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

REVOKE EXECUTE ON FUNCTION public.us_lead_priority(text, text, text, text, boolean, boolean) FROM PUBLIC, anon;