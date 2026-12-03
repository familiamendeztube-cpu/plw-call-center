/*
# Reverso de los grants de escritura del correo (solo el toco de seguridad)

1. Summary
   - The previous email-capture migration re-granted INSERT/UPDATE to `authenticated` on
     `us_callbacks` and `ai_call_requests` (and UPDATE on `us_leads`). Those verbs were never
     part of the browser access model: browsers only SELECT these tables; writes go through
     service_role / SECURITY DEFINER functions.
   - This migration revokes exactly those newly added table-level verbs so the
     "browser writes are limited" invariant holds again. No data, column or function change.

2. Security changes
   - REVOKE INSERT, UPDATE on `us_callbacks` from authenticated (SELECT kept).
   - REVOKE INSERT, UPDATE on `ai_call_requests` from authenticated (SELECT kept).
   - REVOKE UPDATE on `us_leads` from authenticated (SELECT kept; the direct UPDATE grant on
     the whole table was too broad for the intake model — admins import through the existing
     guarded RPCs).
   - anon keeps SELECT only, as before.
*/

REVOKE INSERT, UPDATE ON public.us_callbacks FROM authenticated;
REVOKE INSERT, UPDATE ON public.ai_call_requests FROM authenticated;
REVOKE UPDATE ON public.us_leads FROM authenticated;
