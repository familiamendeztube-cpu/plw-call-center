/*
# Create us_classify_work helper table

1. Plain-English summary
- Creates the temporary-style helper table used by the US lead classifier while sorting imported phone numbers. It holds only lead ids, normalized phone numbers, classification results and timezones during a single classification run, and is emptied at the start and end of every run.

2. New Tables
- `us_classify_work`
  - `id` (uuid, primary key; matches a lead row)
  - `norm` (text, normalized phone number, nullable)
  - `dest` (text, classification result)
  - `tz` (text, requested timezone)

3. Security
- RLS enabled. No grants for anon or authenticated: only the server-side definer function touches this table, so browsers have no access at all.
*/

CREATE TABLE IF NOT EXISTS public.us_classify_work (
  id uuid PRIMARY KEY,
  norm text,
  dest text NOT NULL DEFAULT 'us',
  tz text NOT NULL DEFAULT ''
);

ALTER TABLE public.us_classify_work ENABLE ROW LEVEL SECURITY;
