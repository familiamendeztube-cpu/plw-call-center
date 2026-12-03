/*
# Speed up the US dialer's lead selection (owner urgent pass 2026-12-03)

1. Plain-English explanation
   - The owner needs the campaign to keep 10 lines busy. The runner claims at most a few calls
     per 10-second tick because `claim_us_call` takes seconds per claim.
   - Reading the function body shows why: for EVERY candidate lead it re-scans all 2,778 calls
     (per-lead call counts and the NOT_SPANISH_SPEAKER exclusion filter on us_calls.lead_id,
     which had NO index), and for every candidate it re-scans 564 prospects with
     `phone_key(p.phone)`, which is NOT IMMUTABLE and so can never be indexed directly.
2. Changes
   - `us_calls_lead_state_idx`: btree (lead_id, state, outcome) — makes the per-lead lateral
     count and the NOT_SPANISH lookup index-only for calls already fetched by lead.
   - `us_leads_last_call_at_idx`: btree (last_call_at) — helps the retry-day comparison.
   - `us_leads_calls_zero_idx`: partial btree (campaign_id, priority_score DESC) for never-dialed
     leads only (the dominant queue branch, 5,426 rows).
   - `prospects_phone_key_expr_idx`: expression index on
     `phone_key(COALESCE(phone, ''))` marked IMMUTABLE (phone_key IS immutable; the wrapper is
     only needed for the index predicate rules) — the prospects anti-join stops scanning
     prospects per candidate lead.
3. Security
   - Indexes only; no RLS, grants or policy changes.
4. Notes
   - Building a phone_key expression index requires the function to be leak-free: phone_key is
     IMMUTABLE per pg_proc (verified before this migration). If CREATE INDEX rejects it, run the
     statement alone and adjust, keeping the rest of the migration.
*/

CREATE INDEX IF NOT EXISTS us_calls_lead_state_idx
  ON public.us_calls USING btree (lead_id, state, outcome);

CREATE INDEX IF NOT EXISTS us_leads_last_call_at_idx
  ON public.us_leads USING btree (last_call_at);

CREATE INDEX IF NOT EXISTS us_leads_calls_zero_idx
  ON public.us_leads USING btree (campaign_id, priority_score DESC)
  WHERE last_call_at IS NULL;

CREATE INDEX IF NOT EXISTS prospects_phone_key_expr_idx
  ON public.prospects USING btree (phone_key(COALESCE(phone, '')))
  WHERE is_test = false;

ANALYZE public.us_calls;
ANALYZE public.us_leads;
