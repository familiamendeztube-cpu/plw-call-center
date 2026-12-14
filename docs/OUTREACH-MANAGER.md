# Outreach Manager

The admin screen at `/admin/outreach` (in English) covers the human steps of the email outreach engine. The engine itself is n8n
workflows 01–04, Outscraper, Claude and Instantly, all writing to the private `email_outreach` schema. From this screen an
administrator can:

- approve leads
- record or revoke email consent
- approve or reject the AI-written openings
- check imports, and reconcile a failed import against Instantly
- read the suppression list and the audit history

**It never sends email.** It does not launch, resume or retry a campaign, does not run or change an n8n workflow, and does
not write to Instantly.

## Architecture

```
browser (admin login)
  └─ POST /functions/v1/outreach-admin            Authorization: Bearer <admin JWT>
       └─ PostgREST RPC public.plw_outreach_admin_*  (as the admin, plus header x-plw-outreach-gateway)
            └─ email_outreach.admin_actor()   requires the gateway key AND public.is_admin(); the reviewer is current_staff_id()
                 └─ the existing email_outreach.approve_lead / record_email_consent / revoke_email_consent / review_content
       └─ Instantly API v2, GET only (campaign template for the preview, one lead for reconciliation)
```

The pieces:

| Piece | Where |
|---|---|
| Database | `supabase/migrations/20261214120100_outreach_manager_admin.sql` adds 13 `public.plw_outreach_admin_*` wrappers, the guard, the test-record helpers and the append-only `email_outreach.admin_events` audit table. |
| Schema mirror | `supabase/migrations/20261214120000_email_outreach_baseline.sql` is a copy of the live schema, so tests can replay it. **It is never run on live.** |
| Edge function | `supabase/functions/outreach-admin/`: `index.ts` (Deno shell), `handlers.js` (validation and the action table), `instantly.js` (read-only client, plain-text preview). |
| Screen | `src/features/outreach/` |

## Authorization design

Three designs were considered:

| Option | Who proves the caller is an admin | Who proves the call came through our server | Verdict |
|---|---|---|---|
| A. service-role key plus a session ID passed in by the caller | The edge function's word | The shared service key, held by about 20 functions | Rejected: neither proof is independent. |
| B. A dedicated Postgres login over a direct connection | Still the edge function's word | The dedicated role | Rejected: identity is still asserted by the caller. |
| **C. The admin's own JWT through PostgREST, plus a dedicated gateway key** | **PostgREST checks the JWT signature, then `public.is_admin()` checks the live session (12-hour sliding window) and the admin role.** | **`OUTREACH_ADMIN_GATEWAY_KEY`, held only by `outreach-admin`. The database checks it against a SHA-256 hash in Vault.** | **Chosen** |

How the wrappers are locked down:

- They are `SECURITY DEFINER`, owned by `postgres`, with `search_path = ''`.
- `EXECUTE` is granted to `authenticated` only. It is revoked from `PUBLIC`, `anon` and `service_role`. The internal helpers
  cannot be executed by any API role.
- No wrapper takes a reviewer, actor or session parameter. The reviewer is always the signed-in administrator.
- The edge function has **no service-role key**. Its environment is `SUPABASE_URL`, `SUPABASE_ANON_KEY`,
  `OUTREACH_ADMIN_GATEWAY_KEY` and `INSTANTLY_READ_API_KEY`.

What each kind of caller can do:

| Caller | Result |
|---|---|
| Admin through `outreach-admin` | Allowed. |
| Admin's browser calling the RPC directly (no gateway key) | 403 |
| Agent, or an expired or revoked session | 403 |
| Shared service-role key | Cannot execute the wrappers at all. |
| n8n `plw-outreach-api` token | Cannot reach any wrapper. |

### Remaining trust boundaries

- **Supabase Auth and PostgREST.** We rely on their JWT verification.
- **Platform superusers.** Anyone holding the `postgres` role, the service-role or secret key, or the Supabase dashboard can
  still get around these checks. They can mint sessions, read Vault, or set `request.*` values over a direct connection.
  That level of access is already a full compromise; rotating the keys is the remedy.
- **The `outreach-admin` runtime.** Whoever holds both the gateway key and a live admin JWT can call the wrappers. The
  database still re-checks every state rule and compares every verified field with the locked row. Instantly's answer is
  checked only in the edge function, because the database cannot call Instantly itself.
- **Instantly.** Reconciliation trusts what Instantly returns for the lead. That is why it takes a read-only key and requires
  every field to match.

## Safeguards

| Area | Rule |
|---|---|
| Lead approval | Needs notes and all 9 conditions on the server: pending review, score of 60 or more, exactly one primary contact, RECEIVING, verified, email on the business domain, active documented consent, not suppressed, not an internal test. Repeats return `already_approved`. |
| Consent | Recorded by hand for one contact at a time, with channel, statement, evidence reference and the date it was given. That date must be in the past. Nothing is pre-filled or inferred, and there is no bulk action. Revoking needs a reason. |
| AI openings | Approval needs three attestations and notes. The server recounts the words (at most 25), rejects any mention of PLW or "Professional Latino", requires evidence, and checks that the opening still matches the text that was shown (`content_changed`). |
| Preview | The template is turned into plain text **in the edge function**, and the browser shows it as text. No image, pixel, script, form, link, frame or style ever reaches the page. Variables we cannot fill show as `[unavailable: name]`. |
| Reconciliation | Allowed only for an approved opening with status `import_failed`. See the next section. |
| Errors | The browser gets fixed English messages. Logs get fixed codes only, such as `db_42501`, `instantly_http_404`, `instantly_timeout` or `unexpected`; never a database or Instantly message, a header, a key or a body. |
| Audit | Every write and every refused write is a row in `email_outreach.admin_events`. The table cannot be updated, deleted or truncated. The Audit tab merges these rows with the outreach records. **n8n execution logs are not available here.** |
| Test records | Records under business `PLW Internal Test`, source `manual_e2e_test`, any address at `plw-fixture.invalid`, and suppressions with source `manual_sync_test` are left out of metrics and queues. They are kept, flagged and visible in Suppressions and Audit. Nothing is deleted. |

### How reconciliation is verified

1. The edge function reads the lead from Instantly with `GET /api/v2/leads/{id}`. It requires all of these to match the
   locked review exactly; anything missing or different means nothing is written:
   - the lead ID returned by Instantly equals the ID that was requested
   - `campaign`
   - `email`
   - `payload.plw_review_id`
   - `payload.personalizedOpening`
2. The wrapper repeats every comparison against the locked row. A direct RPC without the gateway key is refused. A
   duplicate Instantly ID returns `duplicate_instantly_lead`.
3. On success the review's `import_error` is cleared. The audit row keeps the original error, status, reservation ID and
   reservation time.
4. An `importing` row whose reservation is more than 10 minutes old is shown but cannot be corrected here. Check the
   Workflow 03 execution in n8n instead.

## Suppression sync timing

Revoking consent inserts the suppression row **immediately**. Instantly is updated by Workflow 04's **scheduled** sync, which
normally takes **up to 15 minutes**. Until that sync runs, Instantly may not block the address yet. Revoking does not
guarantee immediate suppression in Instantly. The database does not record whether a row has reached Instantly, so the
screen shows no sync status.

## Tests

| Command | What it covers |
|---|---|
| `node --test --test-concurrency=1 scripts/lib/outreachAdminDb.test.mjs` | Database rules on PGlite (25 tests). PGlite has one connection, so its repeat-submission tests run **one after another**. They are not concurrency tests. |
| `node --test scripts/lib/outreachAdminHandlers.test.mjs` | Edge function with a fake PostgREST and a fake Instantly (18 tests). Covers validation, status mapping, every Instantly mismatch, GET-only requests, inert previews, sanitized logs, and a check that no secret name appears in `src/`. |
| `npx vitest run src/features/outreach` | The screen (10 tests). Covers the gating, the confirmations, the 15-minute note, the inert preview and safe links. |
| `npm run test:concurrency` | **Real concurrency** on PostgreSQL 17 in a throwaway Docker container. See below. |
| `node scripts/outreach-drift-check.mjs --through baseline` | Read-only comparison of the live schema with the repo. Use `--through admin` after deploy. |

**Concurrency test.** It needs Docker Desktop running and the official `postgres:17-alpine` image. The container is capped at
512 MB, publishes no port, and is removed afterwards. Six sessions per scenario are released together by an advisory-lock
barrier. The scenarios are consent, lead approval, approve against reject, reconciliation, and a held row lock. If Docker is
not running, the script says so and exits 1: concurrency is then **not** tested.

**Drift check.** It fingerprints the following and lists every difference:
- tables and columns
- constraints and indexes
- function definitions (MD5 of the full definition)
- grants, including column grants
- owners
- RLS settings and policies
- the `plw_n8n_outreach` role

## Deploy (only with explicit approval; not done)

Never use `supabase db push`. Remote migration history is missing the outreach schema and six local-only migrations, one
of which, `20261203210000`, must never be pushed.

1. Run `node scripts/outreach-drift-check.mjs --through baseline`. It must report no drift.
2. Record the mirror without running it:
   ```
   npx supabase migration repair --status applied 20261214120000
   ```
3. Apply the admin migration, then record it:
   ```
   npx supabase db query --linked -f supabase/migrations/20261214120100_outreach_manager_admin.sql
   npx supabase migration repair --status applied 20261214120100
   ```
4. Run `node scripts/outreach-drift-check.mjs --through admin`. It must report no drift.
5. Create the gateway key. Do this on your own machine; never paste the key into chat, code or a log.
   ```
   node -e "console.log(require('crypto').randomBytes(32).toString('base64url'))"            # the key
   node -e "console.log(require('crypto').createHash('sha256').update(process.argv[1]).digest('hex'))" "<key>"   # its hash
   npx supabase secrets set OUTREACH_ADMIN_GATEWAY_KEY=<key>
   ```
   Then run this in the SQL editor:
   ```sql
   SELECT vault.create_secret('<hash>', 'outreach_admin_gateway_sha256', 'Outreach Manager gateway key (SHA-256)');
   ```
6. Optional: create an Instantly API key with only the **campaigns:read** and **leads:read** scopes, then run
   `npx supabase secrets set INSTANTLY_READ_API_KEY=<key>`. Without this key, previews show no template and reconciliation is
   refused with "Nothing was changed".
7. Deploy the function with `npx supabase functions deploy outreach-admin`. Its `verify_jwt = false` setting is in
   `supabase/config.toml`; PostgREST and the database check the login instead.
8. Publish the site through Bolt.
9. Smoke test. The Overview should load for the admin. An agent login, and a direct `rpc('plw_outreach_admin_overview')`
   from the browser console, should both get 403.

### Rotating the keys

- **Gateway key.** Generate a new key and hash. Run `supabase secrets set OUTREACH_ADMIN_GATEWAY_KEY=<new>`, then run this
  in the SQL editor:
  ```sql
  SELECT vault.update_secret(
    (SELECT id FROM vault.secrets WHERE name = 'outreach_admin_gateway_sha256'),
    '<new hash>'
  );
  ```
  Requests fail with 403 for the few seconds between the two steps.
- **Instantly key.** Create a new read-only key, run `supabase secrets set INSTANTLY_READ_API_KEY=<new>`, then delete the old
  key in Instantly.
