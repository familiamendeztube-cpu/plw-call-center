# Outreach: US B2B email eligibility

Migration `20261216120000_outreach_b2b_eligibility.sql` turns the opt-in-only engine into a US B2B outreach engine that
**fails closed**. Production sending stays off: Instantly stays paused, `sending_enabled` is always `false`, and nothing here
launches or resumes a campaign.

## The model

| Decision | Where | Rule |
|---|---|---|
| **Consent** (a record) | `consent_evidence`, `contacts.consent_status` | Only genuine consent an administrator records from evidence. Unchanged. Nothing in this change writes consent. |
| **Business qualification** | `approve_lead`, run by `auto_qualify_lead` | Pending review, score 60+, exactly one verified primary contact on the business domain, not opted out, not suppressed, not an internal test. Consent is no longer required. Runs automatically when Workflow 01 stores a lead (reviewer `system:auto_qualification`) and from **Leads → Run qualification**. |
| **Email eligibility** | `email_outreach.email_eligibility(contact)`, the one decision every gate uses | Qualified, verified, on the business domain, not suppressed, not opted out, **every requirement verified**, plus a basis: **documented consent**, or **B2B policy** (US business + verified lead source + verified contact source). |
| **Phone eligibility** (manual calls only) | `email_outreach.phone_eligibility(lead)` | Valid 10-digit US number, US business, not an internal test, not on `phone_suppressions`. Independent of email: an email opt-out does not stop calls, a do-not-call does not stop email. |
| **Content** | `auto_validate_review` (rules v1, `content_rule_failures`) | An opening for an eligible contact that passes every rule is approved as `system:auto_validation`. Anything flagged (promotional language, a number not in the evidence, warnings, a workflow request for manual review, links, the PLW pitch, over 25 words) waits for a person in **AI content**. |
| **Import authorization** | `import_batches`, `import_batch_items` | Workflow 03 sees, reserves and validates only openings in an **active batch**: 1–25 openings, 1–24 hours, one batch at a time, created by an administrator with notes. Revoking stops new reservations and final checks at once. Replaces the hard-coded `AUTHORIZED_REVIEW_ID`. |

**Fail closed.** The six requirements (`requirement:instantly_policy`, `mailbox_policy`, `anthropic_policy`,
`can_spam_template`, `unsubscribe_tested`, `reply_optout_tested`) start `unverified`. Until all six are verified with
evidence in **Compliance**, no contact is email-eligible on either basis. Sources are decided one class at a time:
`contact_source:business_website` (a page on the business's own domain), `contact_source:fb`, `contact_source:other_website`,
and so on. A blank, odd or missing source, including Workflow 01's `outscraper` fallback, is `unknown` and can never be
allowed. Setting any requirement back to `unverified` is the emergency stop: listing, reservation and final validation all
stop at once.

Kept as they were: suppressions (append-only, never deleted), consent evidence, duplicate prevention (one opening per
contact, email and domain), reservation locking, recovery and reconciliation, the audit log, the Workflow 04 unsubscribe
sync, and the 5-per-run caps.

## API changes (`plw-outreach-api`)

The function is now in the repo (`supabase/functions/plw-outreach-api/`). `index.ts` checks the token, `handlers.js` checks
every request and answer. Routes, auth and limits are unchanged.

| Route | Before | Now |
|---|---|---|
| `POST /leads` | always `approved_for_outreach: false` | `approved_for_outreach` and `auto_qualified` are true when the database qualified the lead |
| `GET /leads/approved` | every lead had to be `consent_status: opted_in` | every lead has `email_eligible: true` and `eligibility_basis` (`documented_consent` or `b2b_policy`); never `opted_out` |
| `POST /content/reviews` | `requires_manual_review` had to be `true`; always `pending_review` | `requires_manual_review` is a boolean (true forces a person). Answer: `review_status` `approved` or `pending_review`, `auto_approved`, `validation_failures` |
| `GET /content/approved` | every opening had to be `opted_in` with valid consent | every opening has `batch_authorized: true`, a `batch_id`, `email_eligible: true` and `eligibility_basis`; `consent_evidence_valid` is reported as it is |
| `POST /import/reserve` | | also `batch_id`, `batch_authorized`, `eligibility_basis`; `not_reserved` says `batch_authorized` |
| `POST /import/validate` | | also `batch_id`, `batch_authorized`, `eligibility_basis` |
| `/import/result`, `/suppressions`, `/suppressions/unsubscribe`, `/leads/check`, health | | **unchanged** (Workflow 04 needs no change) |

## n8n changes

I had only a Dec 9 export of Workflow 01, and no exports of 02, 03 or 06, so nothing in n8n has been changed. Make these
edits in n8n after the database and function are deployed, with Workflow 03 and the campaign still paused.

**Workflow 01 (Lead Generation)**
- *Normalize Businesses*: `country: b.country_code || null` (was `|| 'US'`; an unknown country is not the US).
- *Merge Lead Data*: `source: c.source || null` (was `|| "outscraper"`). The database treats both as `unknown`, but `null`
  is honest.
- The store answer now has `auto_qualified`; log it if useful. No other change.

**Workflow 02 (Content)**
- Remove any filter that requires `consent_status === 'opted_in'`. `/leads/approved` returns only eligible contacts.
- In the payload for `POST /content/reviews`, send `requires_manual_review: warnings.length > 0` (a boolean). Keep
  `test_mode: false`, `content_validated: true`, `content_approved: false`, `sending_enabled: false`,
  `ready_for_import: false`.
- Handle the answer: `review_status: 'approved'` needs nothing; `pending_review` means a person reviews it in
  **AI content**. List `validation_failures` in any notification.

**Workflow 03 (Import)**: replace the *Authorize Production Import* node (the hard-coded review ID) with a Code node:

```js
// Authorize Batch Import: only openings the database says are in an active, administrator-created batch.
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const BASES = ['documented_consent', 'b2b_policy'];
return $input.all().filter(({ json: l }) =>
  l.batch_authorized === true && UUID.test(l.batch_id ?? '') && l.email_eligible === true &&
  BASES.includes(l.eligibility_basis) && l.sending_enabled === false
);
```

After `POST /import/validate` and before the Instantly call, check the final answer:

```js
// Confirm Final Check: stop unless the database validated this reservation inside an active batch.
const v = $input.first().json;
const reserved = $('Reserve Import').first().json; // use the name of your reserve node
if (v.status !== 'validated' || v.final_eligibility_validated !== true || v.batch_authorized !== true ||
    v.batch_id !== reserved.batch_id || v.reservation_id !== reserved.reservation_id) return [];
return [{ json: v }];
```

Keep the lead payload fields `plw_review_id` and `personalizedOpening` (reconciliation checks them), keep posting
`/import/result` for every outcome, and never call a campaign activate or resume endpoint.

**Workflow 04 (Unsubscribe sync)**: no change.

**Workflow 06**: I don't have this export. If it reads `/leads/approved` or `/content/approved`, apply the answer changes
above. If it handles replies, every reply asking to stop must become an opt-out (**Record opt-out** in Outreach Manager
until it calls an API route), and `requirement:reply_optout_tested` stays unverified until that has been tested end to end.

## Outreach Manager

- **Compliance** tab: the six requirements and every observed lead and contact source, with Verify, Reject and Unverify.
  Verify and Reject need an evidence reference. Every decision needs notes and is audited (`policy.decide`).
- **Overview**: policy checks (verified/required), email-eligible by basis, callable leads, automatic approvals, and the
  active batch.
- **Leads**: business qualification checklist, the email decision (each check, with consent shown but optional), the phone
  decision, **Run qualification**, **Record do-not-call**.
- **Consent**: unchanged recording. *Revoke* is now **Record opt-out** (same action: opt out, suppress, revoke any consent).
- **AI content**: *automatic* and *flagged* badges, and why an opening needs a person.
- **Imports**: *Awaiting batch* (select up to 25, then **Authorize batch**), *Authorized*, the batch list and
  **Revoke batch**.

## Deploy (proposed: each step needs the owner's approval)

Same rules as before: **never** `supabase db push` (six unrelated local migrations are pending, including `20261203210000`).
There is no staging project.

| # | Step | Command | Changes |
|---|---|---|---|
| 1 | Live must match the deployed recovery module: "No drift". | `node scripts/outreach-drift-check.mjs --through recovery` | nothing |
| 2 | Apply the migration (its own `BEGIN`/`COMMIT`). | `npx supabase db query --linked -f supabase/migrations/20261216120000_outreach_b2b_eligibility.sql` | outreach objects only |
| 3 | Record it. | `npx supabase migration repair --linked --status applied 20261216120000` | one history row |
| 4 | Check: "No drift". | `node scripts/outreach-drift-check.mjs --through b2b` | nothing |
| 5 | Deploy the admin function. | `npx supabase functions deploy outreach-admin --use-api` | one function |
| 6 | Deploy the n8n API function (replaces live v13; `verify_jwt = false` from `config.toml`). | `npx supabase functions deploy plw-outreach-api --use-api` | one function |
| 7 | Live smoke tests (read-only): the Outreach Manager smoke test, and `GET /plw-outreach-api/health`. | | none |
| 8 | n8n edits above, with Workflow 03 deactivated. | in n8n | workflows |
| 9 | Screen: merge to `main`, publish through Bolt. | | the web app |

Between steps 2 and 6 the live API still runs v13. It rejects the new answers as "Unexpected database response" (502), so
Workflows 02 and 03 stop rather than act. Deploy step 6 right after step 4. Right after step 2, every requirement is
unverified, so nothing is eligible.

## Before enabling production (owner checklist)

Each line is a **Compliance** requirement. Verify it only with evidence:

1. **Instantly**: acceptable use and cold-email terms allow US B2B outreach from this account; sending limits stay
   conservative (one small batch at a time).
2. **Connected mailbox**: the provider's terms (Google Workspace or Microsoft) allow it; warm-up done; SPF, DKIM and DMARC
   pass.
3. **Outscraper and every underlying contact source**: their terms allow this use of each address. Decide each
   `contact_source:*` row separately (a Facebook-found address is not the business's own website).
4. **Anthropic**: the usage policy allows generating the openings.
5. **CAN-SPAM template**: accurate From and subject, a valid postal address, a clear working unsubscribe, honoured within
   10 business days.
6. **Unsubscribe tested**: an Instantly unsubscribe reaches Workflow 04, lands in `suppressions`, and blocks the address.
7. **Reply opt-out tested**: a "stop" reply becomes an opt-out and a suppression.

Then authorize a first batch of a few openings, run Workflow 03 once by hand, check the leads in the paused campaign, and
ask the owner before resuming anything.

## Roll back

- **Fastest stop** (keeps everything): set any requirement to *unverified* in Compliance, or revoke the active batch.
- **Full rollback**: `scripts/sql/outreach_b2b_rollback.sql` restores the previous function bodies (consent-only rules,
  the `requires_manual_review: true` contract, reservation without batches) and drops the new functions. It keeps the new
  tables and their rows. Then redeploy `plw-outreach-api` v13 and the previous `outreach-admin`.
  `scripts/sql/outreach_b2b_rollback_drop_tables.sql` drops the four new tables, only if their records are no longer needed.
  Run the B2B rollback before `scripts/sql/outreach_admin_rollback.sql`.

## Tests

- `scripts/lib/outreachEligibilityDb.test.mjs`: eligibility, sources, suppression, qualification, content rules, batches,
  revocation, phone, policy decisions and privileges (PGlite).
- `scripts/lib/outreachApiIntegration.test.mjs`: the API handlers against the real database functions, Workflows 01→04.
- `scripts/lib/outreachRollback.test.mjs`: both rollbacks restore the previous state and keep every record.
- `scripts/outreach-concurrency.mjs`: real PostgreSQL races, including batch creation and revocation against reservations.
