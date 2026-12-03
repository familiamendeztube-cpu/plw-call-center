/*
# Server-side staff auth password store (fixes login 500 "No se pudo conectar")

1. Plain-English summary
- The previous fix stopped rotating the staff auth-user password on every sign-in (rotating it
  revoked other devices' live sessions). But the login service still signed in with a freshly
  generated random password that no longer matched the stored one, so every sign-in of an
  EXISTING staff user failed with a server error — the owner could not log in at all.
- Fix: the login service now stores the auth password ONCE per staff member in a private table
  and reuses the SAME password for every later sign-in. Existing users get their password set
  exactly once more (the first login after this deploy) and never again.

2. New table
- `staff_auth_secrets`: staff_id (primary key, references staff_profiles), secret (the auth
  password), created_at, updated_at. Holds ONLY the internal auth-user password that the
  login service needs to open sessions. The PIN/passcode lives in staff_credentials as before
  and never enters this table.

3. Security
- RLS ENABLED with NO policies: no browser role (anon or authenticated) can read or write it.
- All privileges REVOKEd from PUBLIC, anon and authenticated; SELECT/INSERT/UPDATE/DELETE
  granted ONLY to service_role (the staff-auth edge function). It is invisible to the browser
  and to the Data API.
- The password is generated from 32 random bytes, never logged and never returned to the
  browser; only the session tokens from the sign-in go back.

4. Notes
- Setting the password once more for existing users revokes their current sessions a single
  time; every later sign-in keeps other devices' sessions alive.
- The 12-hour sliding window and staff_login credential verification are unchanged.
*/

CREATE TABLE IF NOT EXISTS public.staff_auth_secrets (
  staff_id text PRIMARY KEY REFERENCES public.staff_profiles(id) ON DELETE CASCADE,
  secret text NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);

ALTER TABLE public.staff_auth_secrets ENABLE ROW LEVEL SECURITY;

REVOKE ALL ON public.staff_auth_secrets FROM PUBLIC, anon, authenticated;
GRANT SELECT, INSERT, UPDATE, DELETE ON public.staff_auth_secrets TO service_role;
