/*
# c8 fix: restore EXECUTE on us_classify_lead_rows for authenticated

1. Summary
   The corrective c8 migration (20261204055841) revoked EXECUTE on
   `us_classify_lead_rows(uuid)` from `authenticated`. Unlike the other two c8
   functions (`claim_us_call`, `us_call_to_customer`, both called only by the
   dialer runner with the service key), this classifier is invoked from the
   admin panel's list-import flow by the signed-in owner (the
   `authenticated` role), and the function itself is guarded by `is_admin()`,
   so the grant is safe and was in place since 20261203150000. Without it the
   admin import fails with "permission denied for function
   us_classify_lead_rows".

2. Changes
   - No function, table, column or policy change. Only the original privilege
     is restored: `GRANT EXECUTE ... TO authenticated`. PUBLIC/anon stay
     revoked (the function still refuses non-admins via is_admin()).

3. Security
   - Privilege matches the pre-c8 state; the is_admin() gate inside the
     SECURITY DEFINER body is the actual access control.
*/

GRANT EXECUTE ON FUNCTION public.us_classify_lead_rows(uuid) TO authenticated;
