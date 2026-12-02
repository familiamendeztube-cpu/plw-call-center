/*
# Sliding 12-hour staff session window

1. Plain-English summary
- Staff sessions now expire after 12 hours of inactivity. While a device is actively used, the platform refreshes its login token (about every hour), which touches the session row and slides the 12-hour window forward, so an active administrator is never logged out mid-shift.
- A device left unattended stops renewing, and its access ends 12 hours after the last activity. Several devices can be signed in at once; each keeps its own independent window.
- Previously sessions had no expiration of their own and remained valid indefinitely until explicitly revoked.

2. Modified objects
- jwt_session_is_current: in addition to the existing checks, the session must have been active (updated_at) within the last 12 hours.
- resolve_staff_session: same 12-hour activity requirement for server-side resolution.

3. Security
- No privilege changes. Both functions keep their existing EXECUTE revocations; browser roles still cannot call them directly.
- Row Level Security predicates (current_staff_id, is_admin) inherit the new expiry automatically through jwt_session_is_current.
*/

CREATE OR REPLACE FUNCTION public.jwt_session_is_current(p_revoked_at timestamptz)
RETURNS boolean
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = ''
AS $$
  SELECT EXISTS (
    SELECT 1
    FROM auth.sessions ss
    WHERE ss.id = (auth.jwt() ->> 'session_id')::uuid
      AND ss.user_id = auth.uid()
      AND ss.updated_at > now() - interval '12 hours'
      AND (ss.not_after IS NULL OR ss.not_after > now())
      AND (p_revoked_at IS NULL OR ss.created_at > p_revoked_at)
  )
$$;

CREATE OR REPLACE FUNCTION public.resolve_staff_session(p_session_id uuid, p_auth_user_id uuid)
RETURNS TABLE (staff_id text, staff_role text)
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = ''
AS $$
  SELECT s.id, s.role
  FROM public.staff_profiles s
  JOIN auth.sessions ss ON ss.user_id = s.auth_user_id
  WHERE ss.id = p_session_id
    AND s.auth_user_id = p_auth_user_id
    AND s.is_enabled
    AND ss.updated_at > now() - interval '12 hours'
    AND (ss.not_after IS NULL OR ss.not_after > now())
    AND (s.sessions_revoked_at IS NULL OR ss.created_at > s.sessions_revoked_at)
$$;
