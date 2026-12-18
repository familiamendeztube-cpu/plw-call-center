# Outreach: US B2B email eligibility

> **Superseded in part (2026-12-17, migration `20261219120000_outreach_no_policy_gate`).** The Compliance requirements
> and source decisions no longer decide eligibility, and the Compliance tab is gone: a contact is eligible on documented
> consent or as a US business, plus every other check below. Read the Compliance sections as history. To stop sending,
> revoke the active batch and pause the campaign in Instantly.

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
| `POST /suppressions/reply-optout` (migration `20261216130000`) | | **new**: exactly `{ event_type: "reply_optout", campaign_id, email, event_timestamp }`. Same effect as an unsubscribe (suppress, opt out, revoke consent; Workflow 04 blocklists it), recorded as reason `reply_optout`, source `instantly_reply` |
| `POST /replies` (migration `20261217120000`) | | **new**: exactly `{ event_type: "reply_received", campaign_id, email, event_timestamp, subject (≤300), snippet (≤2000), unibox_url (null or `https://app.instantly.ai/…`), signal ("reply" or "ambiguous") }`. Stores the reply for the funnel, once per address and time (`duplicate` on a retry). Stores only: changes no consent, suppression or eligibility |

## n8n changes

> **2026-12-17:** for the hourly schedule, the second lead source (Instantly Local Business Search) and the new nodes in
> Workflows 01–03, follow [OUTREACH-AUTOMATION.md](OUTREACH-AUTOMATION.md). It supersedes the Workflow 01–03 steps below.

Nothing in n8n has been changed. Each file in [`n8n/`](../n8n/) is the body of one Code node, ready to paste. They are
tested end to end against the real API handlers and database in `scripts/lib/outreachWorkflows.test.mjs`. Make these
edits after the database and function are deployed, with Workflow 03 and the campaign still paused.

**Workflow 01 (Lead Generation)**: import `PLW - 01 - Lead Generation (B2B).json` from Downloads (made from the Dec 9
export, saved inactive; not in the repo because it holds credential references), or paste the two changed nodes:
- *Normalize Businesses* ← `n8n/01-normalize-businesses.js`: `country: b.country_code || null` (was `|| 'US'`; an
  unknown country is not the US).
- *Merge Lead Data* ← `n8n/01-merge-lead-data.js`: `source: c.source || null` (was `|| "outscraper"`). The database
  treats a missing source as `unknown`, which can never be allowed.
- `n8n/01-validate-ai-qualification.js` is unchanged; it is there so the tests run the whole chain. The store answer
  now has `auto_qualified`; log it if useful.

**Workflow 02 (Content)**
- Remove any filter that requires `consent_status === 'opted_in'`. `/leads/approved` returns only eligible contacts.
- Before `POST /content/reviews`: `n8n/02-build-review-payload.js` (or, if your node already builds the body, change only
  `requires_manual_review` to the boolean line in that file: any warning sends the opening to a person).
- After it: `n8n/02-route-review-answer.js`. Send the items with `needs_person: true` to your notification; a person
  reviews them in **AI content**.
- The Claude step that writes the opening: the prompt in `n8n/02-opening-prompt.md` (after migration `20261218120000`,
  which sends verified `facts` about each business and no longer sends Workflow 01's PLW pitch).

**Workflow 03 (Import)**
1. Replace *Authorize Production Import* (the hard-coded review ID) with `n8n/03-authorize-batch-import.js`. It passes
   only openings the database lists in an active, administrator-created batch, at most 5 per run.
2. The reserve node must POST exactly `{ "review_id": "{{ $json.review_id }}" }` to `/import/reserve`.
3. After `POST /import/validate`, add `n8n/03-confirm-final-check.js`, then an IF node on `{{ $json.proceed }}`:
   - true: create the Instantly lead, then `POST /import/result` with the outcome;
   - false: `POST {{ $json.result }}` to `/import/result` as is. It records `import_failed` with the reason, and
     nothing goes to Instantly.

Keep the lead payload fields `plw_review_id` and `personalizedOpening` (reconciliation checks them), keep posting
`/import/result` for every outcome, and never call a campaign activate or resume endpoint. Run against the current
(v13) API, the new nodes import nothing, because its answers carry no batch (tested).

**Workflow 04 (Unsubscribe sync)**: no change.

**Workflow 06 (Reply classification)**: mock testing only (12-16). It must not be the path an opt-out depends on.

**Workflow 07 (Reply opt-out sync)**: published 12-16 by ChatGPT with the authenticated Instantly `reply_received`
webhook; 4/4 live safety tests reported. Its export is not in this repo, so check that it matches the steps below.
1. Instantly webhook `reply_received` → the authenticated n8n Webhook trigger.
2. Right after the trigger, before any Claude step: Code node *Detect Reply Opt-out* ← `n8n/07-detect-reply-optout.js`
   (Run Once for All Items). It reads only what the person wrote (the quoted original, which carries our own unsubscribe
   footer, is cut off) and errs toward opting out: unsubscribe, remove me, stop, don't email, not interested, spam, and
   the Spanish equivalents. It works on the raw Webhook item (`body`) or an unwrapped one. Since 12-17 it also gives
   every reply a `category`: **optout** also covers a plain no ("no thanks", "we already have one", "not right now",
   "no gracias"); a no that also says yes or asks something is **ambiguous**, like "who is this?" or "maybe"; then
   **call** (an explicit "call me", "give me a call", "my cell is"; a number in a signature does not count),
   **demo**, **interested** (a yes, a price or how-it-works question) and **reply**. Our own subject line
   ("Quick question about <business>") is ignored.
3. An IF node on `{{ $json.optout }}`:
   - true: HTTP Request `POST /suppressions/reply-optout` with body `{{ $json.request }}` and the usual
     `X-PLW-Outreach-Token`. Items with `needs_person: true` (no usable lead email or time) also go to step 4;
   - false: step 4, then the existing reply handling.
4. Code node *Flag Reply For Person* ← `n8n/07-flag-reply-for-person.js`, then a notification to the owner
   (`{{ $json.subject }}`, `{{ $json.text }}`). Tagged [Call agreed], [Priority: demo request] or [Interested]
   (follow up within 1 business day), [Ambiguous reply] or [Reply] (read within 2). Email first: a demo request or
   interest is answered by email; only an agreement to a call goes to Alejandro. An ambiguous reply waits for a person: if in doubt, it is an
   opt-out (**Record opt-out**).
5. After *Flag Reply For Person*: an IF node on `{{ $json.record }}` (is not empty) → HTTP Request `POST /replies` with
   body `{{ $json.record }}` and the usual token. The reply then shows in **Funnel** with its category. `record` is
   null for another campaign, no usable address or time, and for an opt-out that could not be recorded (that one stays
   an alert). A **call** reply from a contact this engine emailed is handed to Alejandro by the database (migration
   `20261220120000`): customer, callback due now, briefing note and notification, with the same
   checks as **Agreed to a call** (valid US phone, neither do-not-call list, no open callback). The answer's `handoff`
   says `success`, or `refused` with a `code`, and then the reply waits in **Funnel** under *needs decision*. A
   retried webhook is stored once and hands over nothing.

`requirement:reply_optout_tested` stays unverified until a real "please stop" reply has gone through Workflow 07 in a
test campaign and the address shows in **Suppressions** with source `instantly_reply`.

**Workflow 08 (Outreach Alerts)**: new; monitoring, so a failure never hides a missed opt-out.
- *Error Trigger* → Code node *Format Workflow Error* ← `n8n/08-format-workflow-error.js` → notification. In the
  Workflow Settings of 01, 02, 03, 04 and 07 set **Error Workflow** = 08 and keep **Save failed executions** on (the
  alert links the run). Failures of 04 and 07 are marked URGENT: an opt-out may be missing.
- *Schedule Trigger* (every morning) → HTTP Request `GET https://api.instantly.ai/api/v2/webhook-events` with
  `success=false`, `from` = yesterday (YYYY-MM-DD), `limit=100`, and an Instantly key that can read webhook events →
  Code node *Check Failed Webhooks* ← `n8n/08-check-failed-webhooks.js` → notification. It covers events n8n never
  received (n8n down, wrong webhook auth), which have no run to fail. Silent when every delivery (or its retry)
  succeeded; a broken check is itself an alert. If n8n refuses a second trigger in an error workflow, put this branch
  in its own workflow.
- Test once: run a copy of Workflow 07 with a wrong API token (the HTTP node fails → URGENT alert), and run the
  schedule branch by hand (no alert when nothing failed).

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
- **Funnel** (migration `20261217120000`): the email-first sales funnel. Replies stored by Workflow 07, for contacts this
  engine emailed (an imported opening; nothing enters from outside the gated pipeline). A person reads each reply and
  decides, with notes, audited (`funnel.stage`):
  - **Interested**, then **Add qualification note** for each step of the email qualification (need, budget, timing, who
    decides). Refused when the address is suppressed or opted out: the funnel never continues by email after an opt-out.
  - **Not interested**: the same email opt-out as **Record opt-out** (suppress, opt out, revoke consent).
  - **Agreed to a call**, only when the prospect agreed in a reply: the agreed time (US Pacific), an optional number the
    prospect gave, notes. The database checks the number first: a valid US number of a US business, not an internal
    test, not on PLW's outreach do-not-call list nor the call center's (`ai_outbound_do_not_call`). Then it creates, for
    Alejandro (`agent-2`, must be enabled): the customer (source `lista_agente`, which neither AI dialer calls), a
    briefing note, a **callback** at that time and a notification. Audited (`funnel.callback`). Refused when he already
    has an open callback for the contact, or the number is already another call-center customer (handle it there).
    An email opt-out does not cancel a call the prospect asked for; a do-not-call does.
  - *New reply* marks contacts with a reply after the last decision. Replies from unknown addresses are listed apart.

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
| 10 | Reply opt-outs: apply, record, check (`--through reply`), redeploy `plw-outreach-api`. | `npx supabase db query --linked -f supabase/migrations/20261216130000_outreach_reply_optout.sql`, then `migration repair --linked --status applied 20261216130000`, `node scripts/outreach-drift-check.mjs --through reply`, `npx supabase functions deploy plw-outreach-api --use-api` | one function, one route |
| 11 | Funnel: apply, record, check (`--through funnel`), deploy both functions, then Workflow 07 step 5. | `npx supabase db query --linked -f supabase/migrations/20261217120000_outreach_email_funnel.sql`, then `migration repair --linked --status applied 20261217120000`, `node scripts/outreach-drift-check.mjs --through funnel`, `npx supabase functions deploy outreach-admin --use-api`, `npx supabase functions deploy plw-outreach-api --use-api` | two tables, seven functions, one route, three actions |
| 12 | Opening facts: check (`--through funnel`), apply, record, check (`--through facts`), then paste `n8n/02-opening-prompt.md` into Workflow 02. No function deploy: the API passes the lead list through. | `node scripts/outreach-drift-check.mjs --through funnel`, `npx supabase db query --linked -f supabase/migrations/20261218120000_outreach_opening_facts.sql`, then `migration repair --linked --status applied 20261218120000`, `node scripts/outreach-drift-check.mjs --through facts` | two functions replaced |

Between steps 2 and 6 the live API still runs v13. It rejects the new answers as "Unexpected database response" (502), so
Workflows 02 and 03 stop rather than act. Deploy step 6 right after step 4. Right after step 2, every requirement is
unverified, so nothing is eligible.

## Before enabling production (owner checklist)

Status of each item, with the provider terms and the gaps found on 2026-12-15: [OUTREACH-PRODUCTION-READINESS.md](OUTREACH-PRODUCTION-READINESS.md).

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

- **Fastest stop** (keeps everything): revoke the active batch (Imports) and pause the campaign in Instantly. Setting a
  requirement to *unverified* no longer stops anything (since 20261219120000).
- **Compliance gate back**: `scripts/sql/outreach_no_policy_gate_rollback.sql` restores the checklist gate exactly. Run
  it first, before any other rollback.
- **Opening facts only**: `scripts/sql/outreach_opening_facts_rollback.sql` restores the previous lead list and content
  check (keeps every record); put the old Workflow 02 prompt back. Run it first, before any other rollback.
- **Funnel only**: `scripts/sql/outreach_funnel_rollback.sql` drops its functions (keeps the stored replies, decisions and
  every customer and callback already given to Alejandro); remove Workflow 07 step 5 and redeploy both previous
  functions. `scripts/sql/outreach_funnel_rollback_drop_tables.sql` also deletes the replies and decisions. Run the funnel
  rollback first, before any other.
- **Reply opt-outs only**: `scripts/sql/outreach_reply_optout_rollback.sql` drops the function (keeps every suppression);
  redeploy the previous `plw-outreach-api`. Run it before the B2B rollback.
- **Full rollback**: `scripts/sql/outreach_b2b_rollback.sql` restores the previous function bodies (consent-only rules,
  the `requires_manual_review: true` contract, reservation without batches) and drops the new functions. It keeps the new
  tables and their rows. Then redeploy `plw-outreach-api` v13 and the previous `outreach-admin`.
  `scripts/sql/outreach_b2b_rollback_drop_tables.sql` drops the four new tables, only if their records are no longer needed.
  Run the B2B rollback before `scripts/sql/outreach_admin_rollback.sql`.

## Tests

- `scripts/lib/outreachEligibilityDb.test.mjs`: eligibility, sources, suppression, qualification, content rules, batches,
  revocation, phone, policy decisions and privileges (PGlite).
- `scripts/lib/outreachApiIntegration.test.mjs`: the API handlers against the real database functions, Workflows 01→04.
- `scripts/lib/outreachWorkflows.test.mjs`: the `n8n/` Code nodes run as n8n runs them, wired to the same handlers and
  database: Workflow 01 fail-closed fields, 02 auto-approval and review routing, 03 batch-only import and revocation,
  07 reply opt-outs and person review, 08 alerts.
- `scripts/lib/outreachFunnelDb.test.mjs`: the funnel: replies stored once and only by the n8n API, stage rules, opt-outs,
  callbacks only after an agreement and with every phone check (including the call center's do-not-call), one open
  callback at a time, numbers owned by another customer, audit (PGlite).
- `scripts/lib/outreachRollback.test.mjs`: every rollback restore the previous state and keep every record.
- `scripts/outreach-concurrency.mjs`: real PostgreSQL races, including batch creation and revocation against reservations.
