/*
# Stable staff auth passwords (fixes admin sessions dying mid-shift)

1. Plain-English summary
- The browser login service (staff-auth) generated a NEW random password for the staff auth
  user on EVERY sign-in and wrote it with the admin API. Supabase Auth ends a user's existing
  sessions when their password changes, so every new sign-in killed the sessions of any other
  open device (and any panel tab): the administrator's panel died mid-shift (~15 min after a
  parallel sign-in) while the dialer kept calling.
- Fix: the password is set ONCE at user creation and never rotated again. Sign-ins verify the
  credential against staff_credentials (PIN/passcode) exactly as before; the auth-user password
  is an internal secret that never changes, so sessions of other devices are never disturbed.

2. Modified objects
- No tables, columns, functions or policies change. The fix lives entirely in the staff-auth
  edge function (remove the updateUserById password rotation).

3. Security
- The stable random password is generated once from 32 random bytes (never logged, never sent
  to the browser). No grant or RLS change; this migration is a no-op placeholder documenting
  the invariant so it is not reintroduced.
- The 12-hour sliding window (jwt_session_is_current / resolve_staff_session) is unchanged.

4. Notes
- Existing sessions are NOT revoked by this change. Devices sign in again only when their own
  window expires or the user signs out.
- No-op statement kept so the migration records the invariant in history.
*/

DO $$
BEGIN
  -- Invariant: staff auth-user passwords are created once and NEVER rotated by staff-auth.
  -- Rotating them (admin.updateUserById with password) revokes the user's live sessions.
  PERFORM 1;
END $$;
