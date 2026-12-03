/*
# Lead priority: chain names matched as words, as intended

1. Summary (order-only: nobody is excluded or deleted)
   - In Postgres regular expressions `\b` is a backspace, not a word boundary, so `\bace\b` and
     `junk removal co\b` never matched. The 7 "Ace" leads are independent businesses (Ace Pools,
     Ace Kustoms, Ace Home Interiors...), so the chain rule now names the real franchises:
     "Ace Handyman" / "Ace Hardware".
   - `angi` (the Angi lead site) matched inside "Angie's Cleaning": now the word only, so 3 small
     cleaning businesses are no longer pushed down.
   - `junk removal co\b` → `junk removal co\M`.
   - Removed the "Inc/LLC/Corp + of <Place>" -20 rule: `\mof \M` can never match (`\M` needs a
     word right before it), so it never fired. Repaired it would mostly hit small Florida
     businesses ("H Electric Of Miami Inc", "Art of Construction Llc."), not big companies.
     Removing it changes no score.
   - Re-scores only the leads whose score changes.

2. Security
   - Same function signature, grants and search_path as before.
*/

CREATE OR REPLACE FUNCTION public.us_lead_priority(p_business_name text, p_contact_name text, p_ref text, p_ref_note text, p_lang_es boolean, p_gatekeeper boolean)
 RETURNS smallint
 LANGUAGE sql
 STABLE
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
-- Known national chains and franchises (owner 2026-12-03 list extended). Postgres word
-- boundaries are \m (start) and \M (end); \b would be a backspace.
- CASE WHEN biz ~ '(mr\.? ?rooter|roto.?rooter|benjamin franklin|\mars( |,|$)|rescue rooter|one hour|service experts|mister sparky|mr\.? ?handyman|molly maid|servpro|terminix|orkin|\mace (handyman|hardware)\M|sears|\mangi\M|homeadvisor|pella|andersen|renewal by andersen|window universe|two men and a truck|five star|certapro|sherwin.?williams|regal paint|truly nolen|mosquito joe|mosquito js|chem.?dry|stanley( |,|$)|problem solved pest|amco pest|any hour|budget( |,|$) (blinds|pest)|roll ?express|1.?800.?water|servicemaster|stanley steemer|junk removal co\M|college hunks|junkluggers|painting with a twist|belfor|pristine( |,|$) (paint|clean)|premier( |,|$) (paint|garage)|glass doctor|aerator|buy backs)'
THEN 40 ELSE 0 END
-- Big-company wording: multi-location "Centers", corporate references, mover chains and
-- big-city branch offices (owner 2026-12-03).
- CASE WHEN biz ~ '(corporate|headquarters|window and door|\mmovers?\M|centers?\M|of (greater )?(atlanta|new york|los angeles|chicago|houston|miami|dallas|phoenix|philadelphia|denver|boston|seattle|detroit|orlando|tampa|charlotte|nashville))'
THEN 20 ELSE 0 END
)))::smallint
FROM flags;
$function$;

REVOKE EXECUTE ON FUNCTION public.us_lead_priority(text, text, text, text, boolean, boolean) FROM PUBLIC, anon;

-- Re-score the leads whose score changes (same inputs as us_classify_lead_rows).
UPDATE public.us_leads l
SET priority_score = n.score, updated_at = now()
FROM (
  SELECT l2.id, public.us_lead_priority(
    l2.business_name, l2.contact_name, l2.consent_ref, l2.consent_ref_note,
    EXISTS (SELECT 1 FROM public.us_calls c WHERE c.lead_id = l2.id AND c.details->>'language' = 'es'),
    EXISTS (
      SELECT 1 FROM public.us_calls c
      WHERE c.lead_id = l2.id AND c.outcome IN ('RECEPTIONIST_CONTACT', 'IVR_NO_HUMAN')
        AND NOT EXISTS (
          SELECT 1 FROM public.us_calls c2
          WHERE c2.lead_id = l2.id AND c2.details->>'language' = 'es'
        )
    )
  ) AS score
  FROM public.us_leads l2
  WHERE l2.dest = 'us'
) n
WHERE l.id = n.id AND l.priority_score IS DISTINCT FROM n.score;
