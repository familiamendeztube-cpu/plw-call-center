/*
# Grant authenticated read access to us_sms_messages

1. Plain-English explanation
   - The AI dialer admin panel reads five tables in one batch: the dialer runtime row,
     the call history, the leads, the callbacks and the SMS messages. Four of them had
     an authenticated SELECT grant; `us_sms_messages` did not. Because the batch is one
     query round, the permission error on `us_sms_messages` aborted the whole batch in
     the browser, leaving the live panel stuck on "CARGANDO…" even though the admin
     session was valid and the other tables were readable.

2. Tables / columns changed
   - None. Privileges only.

3. Security changes
   - GRANT SELECT ON public.us_sms_messages TO authenticated.
   - RLS on us_sms_messages stays enabled; add the same admin-only SELECT policy the
     other US campaign tables use (is_admin()), so only administrators can read SMS.

4. Important notes
   - Idempotent: repeated GRANT is a no-op; the policy is dropped first.
   - Follows the existing pattern from the US campaign tables (Admin read US …).
*/

GRANT SELECT ON public.us_sms_messages TO authenticated;

DROP POLICY IF EXISTS "Admin read US sms messages" ON public.us_sms_messages;

CREATE POLICY "Admin read US sms messages"
ON public.us_sms_messages
FOR SELECT
TO authenticated
USING (is_admin());