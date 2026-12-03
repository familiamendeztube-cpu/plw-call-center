/*
# Panel lead counts RPC + leads read index (hot fix, dialer untouched)

1. Plain-English summary
   The admin panel's "ready / never called / total / excluded" counts and the
   priority breakdown were read by paging through ALL 8,000 leads row by row. The
   database's own row-per-row admin check (is_admin, a session lookup per row)
   made each page take ~3 s; eight pages together far exceeded the server's time
   budget, so the browser got an error and the panel showed zeros even while the
   dialer kept calling. One small counts function reads the same data in
   milliseconds; the panel now calls it instead of paging.

2. New function
   - `us_panel_lead_counts()`: returns ready, never_called, total, excluded and
     the ALTA/MEDIA/BAJA priority counts (same tiers as the panel: >=70, >=40,
     else lower) over the active US queue (excluded_reason = '').
   - SECURITY DEFINER so the count runs without touching the browser's session
     row-by-row; it still verifies is_admin() itself and returns NOTHING for a
     non-admin (no data leaves the database without the same admin check).

3. Index
   - `us_leads_created_at_idx` on `us_leads(created_at)` also created here
     idempotently for fresh installs (already added live between deploys).

4. Security
   - EXECUTE granted to `authenticated` only (the panel is admin-only); the
     function's own is_admin() gate protects the counts. No table grants change.
*/

CREATE OR REPLACE FUNCTION public.us_panel_lead_counts()
RETURNS TABLE (ready bigint, never_called bigint, total bigint, excluded bigint, alta bigint, media bigint, baja bigint)
LANGUAGE sql STABLE
SECURITY DEFINER
SET search_path TO 'public', 'pg_temp'
AS $function$
  SELECT
    (SELECT count(*) FROM public.us_leads l WHERE l.dest = 'us' AND l.excluded_reason = ''),
    (SELECT count(*) FROM public.us_leads l WHERE l.dest = 'us' AND l.excluded_reason = '' AND l.last_call_at IS NULL),
    (SELECT count(*) FROM public.us_leads l WHERE l.dest = 'us' AND l.excluded_reason = ''),
    (SELECT count(*) FROM public.us_leads l WHERE l.dest = 'us' AND l.excluded_reason <> ''),
    (SELECT count(*) FROM public.us_leads l WHERE l.dest = 'us' AND l.excluded_reason = '' AND l.priority_score >= 70),
    (SELECT count(*) FROM public.us_leads l WHERE l.dest = 'us' AND l.excluded_reason = '' AND l.priority_score >= 40 AND l.priority_score < 70),
    (SELECT count(*) FROM public.us_leads l WHERE l.dest = 'us' AND l.excluded_reason = '' AND l.priority_score < 40)
  WHERE public.is_admin();
$function$;

CREATE INDEX IF NOT EXISTS us_leads_created_at_idx ON public.us_leads USING btree (created_at);

REVOKE EXECUTE ON FUNCTION public.us_panel_lead_counts() FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.us_panel_lead_counts() TO authenticated;
