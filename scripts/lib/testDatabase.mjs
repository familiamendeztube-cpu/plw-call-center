import { readdirSync, readFileSync } from 'node:fs';
import { PGlite } from '@electric-sql/pglite';
import { pgcrypto } from '@electric-sql/pglite/contrib/pgcrypto';

const MIGRATIONS = new URL('../../supabase/migrations/', import.meta.url);
export const UNAVAILABLE_EXTENSIONS = /CREATE EXTENSION IF NOT EXISTS pg_(net|cron)[^;]*;/gi;

// Only what Supabase provides around the migrations (also used by scripts/outreach-concurrency.mjs
// on a real PostgreSQL). The tables, policies and
// functions under test are the real ones.
export const SUPABASE_PLATFORM = `
  CREATE ROLE anon NOLOGIN;
  CREATE ROLE authenticated NOLOGIN;
  CREATE ROLE service_role NOLOGIN BYPASSRLS;

  CREATE SCHEMA extensions;
  CREATE SCHEMA auth;
  CREATE SCHEMA vault;
  CREATE SCHEMA cron;
  CREATE SCHEMA net;
  GRANT USAGE ON SCHEMA extensions, auth TO anon, authenticated, service_role;

  CREATE TABLE auth.users (id uuid PRIMARY KEY);
  CREATE TABLE auth.sessions (
    id uuid PRIMARY KEY,
    user_id uuid NOT NULL REFERENCES auth.users(id) ON DELETE CASCADE,
    not_after timestamptz,
    created_at timestamptz NOT NULL DEFAULT now(),
    updated_at timestamptz NOT NULL DEFAULT now()
  );
  CREATE FUNCTION auth.jwt() RETURNS jsonb LANGUAGE sql STABLE AS $$
    SELECT COALESCE(NULLIF(current_setting('request.jwt.claims', true), ''), '{}')::jsonb
  $$;
  CREATE FUNCTION auth.uid() RETURNS uuid LANGUAGE sql STABLE AS $$
    SELECT (auth.jwt() ->> 'sub')::uuid
  $$;

  CREATE TABLE vault.secrets (name text PRIMARY KEY, secret text);
  CREATE VIEW vault.decrypted_secrets AS SELECT name, secret AS decrypted_secret FROM vault.secrets;
  CREATE FUNCTION vault.create_secret(p_secret text, p_name text, p_description text DEFAULT '')
  RETURNS void LANGUAGE sql AS $$ INSERT INTO vault.secrets VALUES (p_name, p_secret) $$;

  CREATE FUNCTION cron.schedule(text, text, text) RETURNS bigint LANGUAGE sql AS 'SELECT 1::bigint';
  CREATE FUNCTION cron.unschedule(text) RETURNS boolean LANGUAGE sql AS 'SELECT true';
  CREATE TABLE cron.job (jobid bigserial PRIMARY KEY, jobname text);
  CREATE FUNCTION net.http_post(url text, headers jsonb, body jsonb, timeout_milliseconds integer)
  RETURNS bigint LANGUAGE sql AS 'SELECT 1::bigint';

  -- Just enough of Supabase Storage for bucket and policy migrations to replay, so the
  -- functions and tables those migrations also create are tested instead of skipped.
  CREATE SCHEMA storage;
  CREATE TABLE storage.buckets (id text PRIMARY KEY, name text NOT NULL, public boolean DEFAULT false);
  CREATE TABLE storage.objects (id uuid PRIMARY KEY DEFAULT gen_random_uuid(), bucket_id text, name text);
  ALTER TABLE storage.objects ENABLE ROW LEVEL SECURITY;
  CREATE FUNCTION storage.foldername(name text) RETURNS text[] LANGUAGE sql IMMUTABLE AS $$
    SELECT (string_to_array(name, '/'))[1:array_length(string_to_array(name, '/'), 1) - 1]
  $$;
`;

async function applyMigration(db, file, { stripCr = false } = {}) {
  const raw = readFileSync(new URL(file, MIGRATIONS), 'utf8');
  const sql = stripCr ? raw.replace(/\r/g, '') : raw;
  try {
    await db.exec(sql.replace(UNAVAILABLE_EXTENSIONS, ''));
  } catch (error) {
    throw new Error(`${file}: ${error.message}`, { cause: error });
  }
}

/**
 * Every migration, or with `before` only those that sort before that name: a data-fixing
 * migration can then be tested on rows seeded first, with applyMigrationsFrom. `stripCr` replays
 * the files with LF line endings only (a Windows checkout has CRLF, and function bodies keep it).
 */
export async function createTestDatabase({ before, stripCr = false } = {}) {
  const db = new PGlite({ extensions: { pgcrypto } });
  await db.exec(SUPABASE_PLATFORM);
  for (const file of readdirSync(MIGRATIONS).sort()) {
    if (before && file >= before) break;
    await applyMigration(db, file, { stripCr });
  }
  return db;
}

/** The migrations from `first` on, in order (the rest of a createTestDatabase({ before })). */
export async function applyMigrationsFrom(db, first) {
  for (const file of readdirSync(MIGRATIONS).sort()) {
    if (file >= first) await applyMigration(db, file);
  }
}
