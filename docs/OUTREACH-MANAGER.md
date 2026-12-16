# Outreach Manager

The admin screen at `/admin/outreach` (in English) covers the human steps of the email outreach engine. The engine itself is n8n
workflows 01–04, Outscraper, Claude and Instantly, all writing to the private `email_outreach` schema. From this screen an
administrator can:

- approve leads
- record or revoke email consent
- approve or reject the AI-written openings
- check imports, and reconcile a failed import against Instantly
- read the suppression list and the audit history

Since `20261216120000`, outreach is US B2B with fail-closed policy checks, automatic qualification and content
validation, and batch import authorization: see [OUTREACH-B2B-ELIGIBILITY.md](OUTREACH-B2B-ELIGIBILITY.md).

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
| **C. The admin's own JWT through PostgREST, plus a dedicated gateway key** | **PostgREST checks the JWT signature, then `public.is_admin()` checks the live session (12-hour sliding window) and the admin role.** | **`OUTREACH_ADMIN_GATEWAY_KEY`, used only by `outreach-admin`. It is a project-level secret (see the trust boundaries). The database checks it against a SHA-256 hash in Vault.** | **Chosen** |

How the wrappers are locked down:

- They are `SECURITY DEFINER`, owned by `postgres`, with `search_path = ''`.
- `EXECUTE` is granted to `authenticated` only. It is revoked from `PUBLIC`, `anon` and `service_role`. The internal helpers
  cannot be executed by any API role.
- No wrapper takes a reviewer, actor or session parameter. The reviewer is always the signed-in administrator.
- The edge function **does not use the service-role credentials**. It reads only `SUPABASE_URL`, `SUPABASE_ANON_KEY`,
  `OUTREACH_ADMIN_GATEWAY_KEY` and `INSTANTLY_READ_API_KEY`, and it calls the database as the signed-in admin. A test fails
  if its code names the service-role key. Like every function, its environment still holds the platform's default secrets
  (see "Project secrets" below); its code never reads them.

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
- **Project secrets.** Supabase sets secrets per project, not per function.
  - Every Edge Function in this project gets `OUTREACH_ADMIN_GATEWAY_KEY` in its environment, and
    `INSTANTLY_READ_API_KEY` once that is set.
  - Every function also gets the platform defaults: `SUPABASE_URL`, `SUPABASE_ANON_KEY`, `SUPABASE_PUBLISHABLE_KEYS`,
    `SUPABASE_SERVICE_ROLE_KEY`, `SUPABASE_SECRET_KEYS`, `SUPABASE_DB_URL` and `SUPABASE_JWKS`.
  - So the gateway key is only as private as the code of all 26 functions and the right to deploy them. Any function, or
    anyone who can deploy one, could read it. Together with a live admin JWT, that is enough to call the wrappers. On its own
    it does nothing, because the database also requires `is_admin()`.
  - Setting or changing a secret restarts every function with the new environment. On 2026-12-15, setting the gateway key
    moved all 25 existing functions up one version number; their code did not change.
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
| `node --test --test-concurrency=1 scripts/lib/outreachAdminDb.test.mjs` | Database rules on PGlite (31 tests), including a fail-closed matrix: all 14 wrappers against 17 missing, empty, malformed or wrong gateway keys, 7 broken Vault hashes, and 10 ended or forged admin sessions, with nothing written. PGlite has one connection, so its repeat-submission tests run **one after another**. They are not concurrency tests. |
| `node --test scripts/lib/outreachAdminHandlers.test.mjs` | Edge function with a fake PostgREST and a fake Instantly (22 tests), plus self-checks of the live smoke test and its sign-in. Covers validation, status mapping, every Instantly mismatch, GET-only requests, inert previews, sanitized logs, and a check that no secret name appears in `src/`. |
| `npx vitest run src/features/outreach` | The screen (11 tests). Covers the gating, a consent form that always opens empty, the confirmations, the 15-minute note, the inert preview and safe links. |
| `npm run test:concurrency` | **Real concurrency** on PostgreSQL 17 in a throwaway Docker container. See below. |
| `node --test scripts/lib/outreachRollback.test.mjs` | The rollback removes only the additions, keeps every record, and the optional second step returns the schema exactly to the baseline. |
| `node scripts/outreach-drift-check.mjs --through baseline` | Read-only comparison of the live schema with the repo. Use `--through admin` after deploy, and `--through recovery` once 20261215120000 is applied. |

**Concurrency test.** It needs Docker Desktop running and the official `postgres:17-alpine` image. The container is capped at
512 MB, publishes no port, and is removed afterwards. Six sessions per scenario are released together by an advisory-lock
barrier. The scenarios are consent, lead approval, approve against reject, reconciliation, a held row lock, simultaneous
reservation recoveries, and a recovery racing a late Workflow 03 result and a reconciliation. If Docker is
not running, the script says so and exits 1: concurrency is then **not** tested.

**Drift check.** It fingerprints the following and lists every difference:
- tables and columns
- constraints and indexes
- function definitions (MD5 of the full definition)
- grants, including column grants
- owners
- RLS settings and policies
- the `plw_n8n_outreach` role

## Deploy

**Status on 2026-12-15:** steps 1–9 are done on `meagbbmittuhdgwnhvxa` from commit `be83cf1`, with the owner's approval.
All nine smoke checks passed.
- Step 7 was skipped because no Instantly read-only key exists yet. Until one is set, the preview and reconciliation answer
  "not configured", and nothing calls Instantly.
- Step 10, the merge and the Bolt publish, has not been done.

Run everything from the repo root, on the reviewed commit of `feat/outreach-manager`. Every step changes only what it names.
**Never** use `supabase db push`, and **never run** the baseline migration on live. Remote migration history is missing
the outreach schema and six local-only migrations, one of which, `20261203210000`, must never be pushed.

| # | Step | Command | Changes |
|---|---|---|---|
| 1 | Check that live still matches the mirror. It must report "No drift". | `node scripts/outreach-drift-check.mjs --through baseline` | nothing (read-only) |
| 2 | Record the mirror in history without running it. | `npx supabase migration repair --linked --status applied 20261214120000` | one history row |
| 3 | Apply the admin migration in one transaction. | see below | outreach objects only |
| 4 | Record it in history. | `npx supabase migration repair --linked --status applied 20261214120100` | one history row |
| 5 | Check the result. It must report "No drift". | `node scripts/outreach-drift-check.mjs --through admin` | nothing (read-only) |
| 6 | Create the gateway key. The key is never printed. | `node scripts/outreach-gateway-key.mjs`, then the two commands it prints (`secrets set --env-file …` and `db query --linked -f …/vault.sql`). Delete the folder afterwards. | one function secret, one Vault row |
| 7 | Optional: Instantly read-only key. In Instantly, create a key with only **campaigns:read** and **leads:read**, put it in a temporary env file as `INSTANTLY_READ_API_KEY=…`, then delete the file. | `npx supabase secrets set --env-file <file>` | one function secret |
| 8 | Deploy the function. `verify_jwt = false` comes from `supabase/config.toml`. | `npx supabase functions deploy outreach-admin --use-api` (bundled by Supabase, no Docker) | one function |
| 9 | Live smoke test (read-only, see below). | `--login`, run, `--logout` | two short-lived sessions, ended afterwards |
| 10 | Screen: merge to `main` and publish through Bolt. This needs separate approval. | — | the web app |

Step 3 runs the migration exactly as committed, wrapped in an explicit transaction so it is all-or-nothing:

```
{ echo 'BEGIN;'; cat supabase/migrations/20261214120100_outreach_manager_admin.sql; echo; echo 'COMMIT;'; } > "$TMP/outreach_admin_tx.sql"
npx supabase db query --linked -f "$TMP/outreach_admin_tx.sql"
```

Steps 6 and 8 can run in either order, and both fail closed:
- Without the Vault hash, every wrapper refuses with `outreach_gateway_not_configured`.
- Without the function secret, `outreach-admin` answers 503 before calling the database.

Nothing here launches or resumes the campaign, sends email, touches n8n or changes a suppression.

### Live smoke test

The script makes thirteen calls (twelve checks) and reads only the overview, one row of the funnel, and one review with its
email preview (two read-only Instantly requests), apart from two direct write calls made
without the gateway key on IDs that don't exist; the database must refuse them before reading anything. No token ever appears on screen, in chat, in a log
or on a command line.

1. **In your own terminal**, run `node --env-file=.env scripts/outreach-smoke-test.mjs --login`.
   - It asks for the admin passcode and for one agent's ID and PIN. The passcode and PIN are not echoed. Five wrong entries
     lock that account for 15 minutes.
   - It signs in through `staff-auth`, exactly as the app does, but never opens the agent screen: there is no presence and
     no softphone.
   - It saves the two access tokens to `plw-outreach-smoke.env` in your temp folder. The refresh tokens are not kept.
2. Run the checks: `node --env-file=<that file> scripts/outreach-smoke-test.mjs`.
3. Run `node --env-file=<that file> scripts/outreach-smoke-test.mjs --logout`. This ends both sessions and deletes the file.

Each sign-in adds a `login ok` row to `auth_audit_events`, as any sign-in does.

| Check | Expected |
|---|---|
| Admin through `outreach-admin` | **200** with metrics. This proves the gateway header reaches the database: without it the database refuses. |
| Agent through `outreach-admin` | 403 |
| No login, or a forged token, through `outreach-admin` | 401 |
| Admin calling `rpc/plw_outreach_admin_overview` directly (no gateway key) | 403 `42501` |
| Admin calling directly with a guessed gateway key | 403 `42501` |
| Admin calling the write function `rpc/plw_outreach_admin_approve_lead` directly | 403 `42501` |
| Agent calling directly | 403 `42501` |
| No login calling directly | 401, 403 or 404, never 200 |

If the first check answers 503, the gateway key or its Vault hash is not set yet.

## Rollback

**Fast disable** takes seconds, is reversible and drops nothing. Delete the Vault hash:

```
npx supabase db query --linked "DELETE FROM vault.secrets WHERE name = 'outreach_admin_gateway_sha256'"
```

Every wrapper then refuses with `outreach_gateway_not_configured`, and the screen shows "not configured". To re-enable,
run `node scripts/outreach-gateway-key.mjs` again and set both values.

**Full rollback.** Each step is safe to stop after.

1. `npx supabase functions delete outreach-admin`
2. `npx supabase db query --linked -f scripts/sql/outreach_admin_rollback.sql`. This is one transaction. It drops the 13
   wrappers and the 9 helpers, keeps the `admin_events` audit history (readable only by postgres), and touches no record.
3. `npx supabase migration repair --linked --status reverted 20261214120100`
4. `npx supabase secrets unset OUTREACH_ADMIN_GATEWAY_KEY INSTANTLY_READ_API_KEY`, then delete the Vault row as in the
   fast disable.
5. Optional, and permanent: `npx supabase db query --linked -f scripts/sql/outreach_admin_rollback_drop_audit.sql`
   deletes the audit history too.
6. Check with `node scripts/outreach-drift-check.mjs --through baseline`. After step 5 it reports no drift. Before step 5
   the only differences are the `admin_events` table and its trigger function.
7. Screen: don't publish it, or revert the merge and publish through Bolt. Until then the page shows an error and can do
   nothing.

What the rollback does **not** undo:
- Approvals, consent records, revocations, suppressions, content decisions and reconciliations made through the screen.
  These are business records written by the existing `email_outreach` functions.
- The baseline history row `20261214120000`. It is an accurate record of live and stays.

`scripts/lib/outreachRollback.test.mjs` checks on the real migrations that step 2 removes only the additions and keeps
every record, and that step 5 returns the outreach schema exactly to the mirrored live baseline.

## Rotating the keys

- **Gateway key.** Run `node scripts/outreach-gateway-key.mjs --rotate`, then the two commands it prints. Requests fail
  with 403 for the few seconds between the two commands. Delete the folder afterwards.
- **Instantly key.** Create a new read-only key, set it with `secrets set --env-file`, then delete the old key in Instantly.

## Interrupted import reservation recovery

In **Imports → Needs reconciliation**, a stale reservation shows **Mark for Reconciliation**.
Open the original Workflow 03 execution in n8n and verify it has stopped. Enter its numeric
execution ID, explain why recovery is needed, and confirm the execution is no longer running.
The administrator attests to execution status. The dashboard does not query n8n.

The recovery RPC uses the existing verified administrator session and gateway credential.
It locks the exact review and matches its reservation UUID, then checks the reservation age
against the database clock. The transition to `import_failed` and its append-only audit event
commit together. A refused attempt is audited as `rejected`, like every other admin write. Here, `import_failed` means **unresolved import outcome**. Reservation and review
data remain in place. A late workflow result cannot overwrite a recovered row. The action has no
Instantly write path and does not retry or requeue an import.

Use the existing **Reconcile with Instantly** action only when you have a candidate lead UUID.
Its GET must verify the lead UUID, campaign, email, review ID and exact personalized opening.
A missing, denied, timed-out or inconclusive lookup leaves the review unresolved. Until the Instantly
read-only key is set, that lookup answers "not configured", so a recovered review stays `import_failed`.
Nothing ever re-imports it: Workflow 03 reserves only `not_imported` rows with no reservation ID.

### Deploy and roll back

Each step needs the owner's approval, as with the first deploy. The same rules apply: **never** `supabase db push`
(it would also push the six unrecorded migrations, including `20261203210000`). There is no staging project. The write
paths are covered by the PGlite and Docker suites, so do not create synthetic reservations on live.

| # | Step | Command | Changes |
|---|---|---|---|
| 1 | Live must match the deployed admin module. It must report "No drift". | `node scripts/outreach-drift-check.mjs --through admin` | nothing (read-only) |
| 2 | Apply the migration. The file has its own `BEGIN`/`COMMIT`, so it is all-or-nothing. | `npx supabase db query --linked -f supabase/migrations/20261215120000_outreach_reservation_recovery.sql` | the audit check constraint, one function |
| 3 | Record it in history. | `npx supabase migration repair --linked --status applied 20261215120000` | one history row |
| 4 | Check the result. It must report "No drift". | `node scripts/outreach-drift-check.mjs --through recovery` | nothing (read-only) |
| 5 | Deploy the function. The gateway key and `verify_jwt = false` are unchanged. | `npx supabase functions deploy outreach-admin --use-api` | one function |
| 6 | Live smoke test (read-only). | `--login`, run, `--logout`, as in the first deploy | two short-lived sessions, ended afterwards |
| 7 | Screen: merge to `main` and publish through Bolt. This needs separate approval. | — | the web app |

Before step 7, the live screen has no **Mark for Reconciliation** button. The new function is reachable only through
`outreach-admin` with an admin login, like the other wrappers.

**Roll back.** The quickest stop is one statement that leaves every row and every audit event in place. The button then
gets 403:
`npx supabase db query --linked "REVOKE EXECUTE ON FUNCTION public.plw_outreach_admin_mark_for_reconciliation(uuid, uuid, text, text, boolean) FROM authenticated;"`
After that, redeploy `outreach-admin` from the previous commit, publish the previous screen, and drop the function if
wanted. Keep the widened `admin_events_action_check`, so that recovery audit events stay valid. Never return a recovered
row to `importing`: whether Instantly received it is unknown, and reconciliation is the only way to resolve it.
`scripts/sql/outreach_admin_rollback.sql` (the full Outreach Manager rollback) also drops this function.
