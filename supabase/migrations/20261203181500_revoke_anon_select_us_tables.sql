/*
# El navegador anónimo no lee las tablas de EE. UU. ni de solicitudes de llamada

1. Summary
   - The email-capture migration re-asserted `GRANT SELECT ... TO anon` on `us_callbacks`
     and `ai_call_requests`. Anonymous (not signed-in) browsers must read NO table in this
     project; signed-in staff read through RLS-scoped policies. The new grants made these
     tables readable without sign-in, which the isolation suite correctly flags.
   - This migration revokes the anon SELECT grants so the "someone not signed in can read
     no table" invariant holds again. No data, column or function change.

2. Security changes
   - REVOKE SELECT on `us_callbacks` from anon (authenticated keeps its SELECT via RLS).
   - REVOKE SELECT on `ai_call_requests` from anon.
*/

REVOKE SELECT ON public.us_callbacks FROM anon;
REVOKE SELECT ON public.ai_call_requests FROM anon;
