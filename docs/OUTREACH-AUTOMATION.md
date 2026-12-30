# Outreach: hourly automation (Workflows 01, 02, 03)

> **2026-12-18, owner decisions (migration `20261222120000_outreach_auto_batch`, applied on live the same day): no hand
> steps remain between discovery and Instantly.** The two steps below that still needed a person now run by themselves:
> - **Flagged openings**: pg_cron job `plw-outreach-auto-approve` (every hour at :33) approves every pending opening as
>   written, through `email_outreach.review_content`, as `system:auto_approve_all`. An opening whose contact is no longer
>   email-eligible stays pending; a person's rejection is never undone. Audited as `content.review`.
> - **Import batches**: pg_cron job `plw-outreach-auto-batch` (every hour at :35) creates a 50-minute batch of up to 5
>   approved, email-eligible openings when no batch is active, as `system:auto_batch`. An administrator's batch still
>   wins. Audited as `batch.create`.
> - The Instantly campaign is active (resumed by the owner). Workflow 01 is published. Workflow 04's scheduled
>   reconciliation runs once a day at 18:00 (America/Guatemala); its Instantly opt-out webhook still runs in real time.
> - Stop: `SELECT cron.unschedule('plw-outreach-auto-approve');`, `SELECT cron.unschedule('plw-outreach-auto-batch');`,
>   **Imports → Revoke batch**, or pause the campaign in Instantly. Rollback: `scripts/sql/outreach_auto_batch_rollback.sql`
>   (run it first, before any other outreach rollback). Drift check: `--through autobatch`.
> - Tests: `scripts/lib/outreachAutoBatch.test.mjs`; the rollback chain in `scripts/lib/outreachRollback.test.mjs`.
>
> - **Wider email rule** (migration `20261223120000_outreach_wider_email_rule`, applied on live 2026-12-18, owner
>   decision): an address may be emailed when it is on the business's own domain and the verifier says RECEIVING (any
>   detail, including Catch All and Role), or when it is a free-mail address (Gmail, AOL, Yahoo, Outlook...) found on a
>   page of the business's own website and not INVALID. One rule, `email_outreach.contact_mail_route`, decides it in
>   lead storage, qualification, eligibility and the Leads checklist; Workflow 01's *Merge Lead Data* applies the same
>   rule (published in n8n the same day). Rollback: `scripts/sql/outreach_wider_email_rule_rollback.sql` (run first).
> - Instantly campaign settings (owner, 2026-12-18): 25 new leads a day, campaign daily limit 25, no stop date.
>
> The rest of this page describes the state before that change.

2026-12-17. Discovery, personalization and import now run every hour by themselves. People still decide the steps that
matter:
- An administrator authorizes every import batch.
- A person reviews every flagged opening.
- The owner alone resumes the Instantly campaign.

| Hour mark | Workflow | What one run does | Stops by itself when |
|---|---|---|---|
| :05 | 01 Lead Generation | Searches one source for one trade in one US city, stores the new businesses, qualifies them | nothing new, or the day's lookup budget is used |
| :25, every 2 hours | 02 Content | Writes and stores openings for up to 25 eligible leads | no eligible lead without an opening |
| :45, every 2 hours | 03 Import | Imports up to 25 openings from the **active batch** into the campaign | no active batch |

2026-12-30 (owner): the first email speaks to the business's trade. Workflow 03's Build Instantly Lead adds the custom
variable `tradeLine`, one of 11 owner-approved paragraphs (roofing, plumbing, HVAC, electrical, remodeling/construction,
handyman, painting, landscaping, pest control, garage doors, flooring) or a general one, picked from the lead's Google
category (`business_category` in GET /content/approved). The live Instantly step 1 puts `{{tradeLine}}` right after
`{{personalizedOpening}}`, followed by "That's what we fix at Professional Latino Workers (PLW)..." (the live template is
the plain-div version edited in Instantly on 2026-12-22; `instantly/step-1-initial.html` keeps the same wording). To
change a paragraph, edit `TRADE_LINES` in `n8n/03-build-instantly-lead.js`; it applies to leads imported afterwards.

2026-12-24 (owner chose n8n Cloud Starter, 2,500 runs a month): Workflows 02 and 03 run every 2 hours instead of every
hour. At 25 leads a run each still handles 300 a day, twice the loop's 150. The auto-batch cron still runs every hour
at :35 (50-minute batch), so Workflow 03 finds a fresh batch whichever hour it runs. Expected use: about 50 to 65 runs a
day (loop 24, Workflows 02 and 03 12 each, 04 and 08 once each, plus Workflow 08 error alerts and Workflow 07 replies);
sub-workflow runs of Workflow 01 and the Supabase cron jobs do not count.

**Nothing here sends email.** Workflow 02 never touches Instantly. Workflow 03 adds leads to the campaign only from an
administrator's batch and never changes the campaign's state. Every API answer carries `sending_enabled: false`. The
campaign stays paused until the owner resumes it in Instantly.

## What changed

**Workflow 01: second lead source, rotation, budget**
- **Instantly Local Business Search** is the second source, next to Outscraper. Each run uses one source, alternating
  every hour.
  - Instantly's search and city lookup are free. A workspace may read 200 pages a day; this uses at most 24.
  - The workflow **never** calls `/local-business-search/convert`. That call costs 2 credits per lead and writes leads
    into the Instantly workspace before qualification and batch authorization.
  - Instantly's search has no email addresses. Every business, from either source, gets its contacts from the
    existing Outscraper lookup and verification. Same rules as before: verified (`RECEIVING` + `SMTP Validated`/
    `Verified`), on the business's own domain, never an address found on Facebook.
- **Rotation**: 31 US cities × 11 home-service trades × 2 sources. City = hour mod 31, trade = hour mod 11, source =
  hour mod 2, so every combination comes up once every 682 hours (about 4 weeks).
  - No barbershops or spas. They are not trades in the rotation. Workflow 01 drops any that a search returns, and the
    database refuses to store them (status `excluded`). A pool and spa (hot tub) company is a home service and is kept.
- **The real source is stored.** `leads.source` is `outscraper` or `instantly_local_search`; until now the database
  wrote `outscraper` on every lead. Any other source is refused. The search that found a lead (trade, city, rotation
  hour, Instantly business ID) is kept in `ai_analysis.discovery`.
- **Duplicates**: a business is stored once per Google place ID (as before) and now also once per website domain,
  whichever source found it first. Shared hosts (facebook.com, yelp.com, sites.google.com…) never count as a match.
  Known businesses are dropped **before** any credit is spent: `POST /leads/check` now also takes `domains`.
- **Budget**: at most 10 new businesses a run and 120 a day (one Outscraper contact lookup and one Claude qualification
  each). Businesses with no website, or only a shared host, are dropped before any spend: they can never have an
  address on their own domain.
- **Lead loop** (2026-12-18, owner: 30 approved businesses an hour, enough for 100 emails a day): "PLW - 01 - Lead
  Generation Loop" runs every hour at :05 and calls Workflow 01 search after search (each one slot of the rotation,
  at most 10 new businesses) until 30 are approved that hour. It is not a number of searches: a run also ends after
  50 minutes, at 150 approved or 500 contact lookups that day (US Eastern), on a failed search, or at the runaway
  guard of 100 searches. Counts live in the loop's static data; Workflow 01's own Every Hour trigger is off.
  Workflow 01 keeps at most 100 addresses per business (POST /leads refuses more), emailable ones first.
- **Outscraper retries** (2026-12-21, owner-approved after two brief Outscraper outages, a 503 and a dropped
  connection, each ended a loop hour early): the live provider nodes *Discover Businesses*, *Fetch Business
  Contacts* and *Verify Emails* have Settings → Retry On Fail on, Max Tries 3, Wait Between Tries 5000 ms.
  These nodes are configured only in n8n (not generated from this repo); a failure after the third try still
  ends that hour's loop run, as before. Our own API calls keep no automatic retry.

**Workflow 02: fact-checked openings, no import**
- Up to 25 leads a run (5 until 2026-12-18, migration 20261225120000), from `GET /leads/approved` (the database's cap; only email-eligible contacts with no opening).
- New *Validate Opening* node, after Claude. Claude writes both the opening and its evidence, and the database checks
  only the opening's numbers against that evidence. This node checks the evidence against the business's **stored
  facts**:
  - each `<fact name>: <value>` must name a fact Claude was given;
  - its value (every number, and most of its words) must appear in that fact;
  - every number in the opening must appear in the facts.
  Anything unproven becomes a warning, and any warning sends the opening to a person (**AI content**). The opening is
  stored exactly as Claude wrote it.
- An approved opening waits for a batch. Workflow 02 has no Instantly node and never starts Workflow 03.

**Workflow 03: controlled import**
- *Check Reservation* passes on only the openings the database reserved.
- *Build Instantly Lead* builds the exact request:
  - the production campaign, with `plw_review_id` and `personalizedOpening`;
  - `skip_if_in_workspace` and `skip_if_in_campaign` on;
  - Instantly's own verification off (it costs credits; the address was verified upstream).
- *Build Import Result* records `imported` only when Instantly confirms exactly this lead (UUID, email, campaign,
  `plw_review_id`). Anything else is `import_failed` and waits in **Imports → Needs reconciliation**. Nothing is
  retried.
- Kept unchanged:
  - batch authorization (1–25 openings, ≤ 24 h, one active batch, created by an administrator);
  - 5 per run;
  - reservation locking;
  - the final eligibility check (suppressions, opt-outs, revoked or expired batch);
  - reconciliation;
  - the emergency stop. Revoking the batch stops every new reservation and every final check at once, also between
    reservation and import (tested).

**Database**: migration `20261221120000_outreach_discovery_sources.sql`. It changes `plw_outreach_store_lead` and
`plw_outreach_check_leads`, and adds `is_shared_web_host`, `is_excluded_business` and a domain index. Nothing else
changes: eligibility, qualification, content rules, batches, suppressions, the funnel and the hand-off are as before.
Rollback: `scripts/sql/outreach_discovery_sources_rollback.sql` (run it first, before any other outreach rollback).

**API** (`plw-outreach-api` v19):
- `POST /leads` checks `source` (`outscraper`, `instantly_local_search` or none) and `discovery` (an object of at most
  2000 characters). It also answers `excluded` and `duplicate_of`.
- `POST /leads/check` takes optional `domains` (at most 100) and answers `existing_domains`.
- Every other route is unchanged.

Telephony, WhatsApp, staff login, callbacks and the reply funnel are not touched.

## n8n changes (exact)

Make them **after** the migration and the v19 function are live (both are, since 12-17; see Deploy), with each workflow
inactive while you edit it.

### Deployment package: `n8n/deploy/`

The changes below, ready to load, built from the `n8n/*.js` files by `node scripts/n8n-deploy.mjs --write`. A test fails
if they fall out of step with those files.

| File | How to load it | What stays from the live workflow |
|---|---|---|
| `01-lead-generation.json` | Open Workflow 01, delete *Search Configuration*, *Normalize Businesses* and *Merge Lead Data*, then paste the file's contents onto the canvas (Ctrl+V). Make the six connections listed on its yellow note. | Manual Trigger, the Outscraper search, *Fetch Business Contacts*, the verification, *AI Lead Qualification* (new prompt), *Validate AI Qualification*, POST /leads |
| `02-content.json` | Open Workflow 02, delete the nodes listed on its note (the GET, the review payload, POST /content/reviews, the answer router, the `needs_person` IF, any old split or filter), paste, make the four connections. | Manual Trigger, the Claude step that writes the opening, the notification |
| `03-import.json` | **Import from File** as a new workflow. Deactivate the old Workflow 03. | Nothing: every node is defined here |

After loading, in every HTTP Request node, select the credential (they arrive by name only, with no ID):

| Credential name in the package | Nodes | What it must be |
|---|---|---|
| *PLW Outreach API token* | every `plw-outreach-api` request (3 in 01, 2 in 02, 5 in 03) | the existing Header Auth credential, `X-PLW-Outreach-Token` |
| *Instantly API (supersearch_enrichments:read)* | *Instantly City Lookup*, *Instantly Local Search* (01) | the read-only Instantly key already in n8n, **if** it has the scope `supersearch_enrichments:read` (or `all:read`): Header Auth, `Authorization: Bearer <key>` |
| *Instantly API (leads:create)* | *Create Instantly Lead* (03) | a key with `leads:create`. The read-only key cannot create leads: every import would be recorded `import_failed`. Keep Workflow 03 inactive until this is set. |

To check the read-only key's scope before turning 01 on, execute *Instantly City Lookup* on its own (Manual Trigger
→ *Pick Search Target* → *Use Instantly?*, with `OVERRIDE = { source: 'instantly_local_search' }`). A 200 with
`items` means the scope is there; a 401 or 403 means it is not, and then set `SOURCES = ['outscraper']` until it is.
Put `OVERRIDE = null` back afterwards.

The tables below say the same node by node. Each `n8n/*.js` file is the full body of one Code node: JavaScript, mode **Run Once for All Items**. Every
`plw-outreach-api` request uses the existing *X-PLW-Outreach-Token* credential. Base URL:
`https://meagbbmittuhdgwnhvxa.supabase.co/functions/v1/plw-outreach-api`. In each workflow's **Settings**:
**Error Workflow** = *08 Outreach Alerts*, **Save failed production executions** on, **Timezone**
`America/New_York`.

### Workflow 01: Lead Generation

| # | Node (type) | Configuration |
|---|---|---|
| 1 | **Every Hour** (Schedule Trigger), new | Trigger Interval *Hours*, Hours Between Triggers `1`, Trigger at Minute `5`. Output → *Pick Search Target*. Keep the Manual Trigger, connected to the same node. |
| 2 | **Pick Search Target** (Code), replaces the Set node *Search Configuration* | `n8n/01-pick-search-target.js`. It outputs the fields the Outscraper search node already reads (`business_type`, `city`, `state`, `country`, `limit`). If any expression names `$('Search Configuration')`, change it to `$('Pick Search Target')`. |
| 3 | **Use Instantly?** (IF), new | Condition: String `{{ $json.source }}` *is equal to* `instantly_local_search`. True → 4. False → the existing Outscraper Google Maps search node (unchanged). |
| 4 | **Instantly City Lookup** (HTTP Request), new | GET `https://api.instantly.ai/api/v2/local-business-search/places`. Authentication: the existing Instantly credential (Bearer). Query parameter `q` = `{{ $json.city }}, {{ $json.state_code }}`. |
| 5 | **Build Instantly Search** (Code), new | `n8n/01-build-instantly-search.js` |
| 6 | **Instantly Local Search** (HTTP Request), new | POST `https://api.instantly.ai/api/v2/local-business-search/search`, same credential. Send Body: JSON, Specify Body *Using JSON*: `{{ JSON.stringify($json.request) }}`. Output → *Normalize Businesses*. |
| 7 | **Normalize Businesses** (Code) | Paste `n8n/01-normalize-businesses.js` (reads both answers). Connect **both** the Outscraper search node and *Instantly Local Search* into it. |
| 8 | **Build Duplicate Check** (Code), new | `n8n/01-build-duplicate-check.js`, after *Normalize Businesses* |
| 9 | **Check Existing Leads** (HTTP Request), new | POST `<base>/leads/check`, token credential, JSON body `{{ JSON.stringify($json) }}`. If the workflow already has a duplicate-check request, replace it with nodes 8 to 10. |
| 10 | **Keep New Businesses** (Code), new | `n8n/01-keep-new-businesses.js`. Output → *Fetch Business Contacts*. |
| 11 | **Fetch Business Contacts** (Outscraper contacts) | Connect its input from *Keep New Businesses* (was *Normalize Businesses*). If its query expression names `$('Normalize Businesses')`, change it to `$('Keep New Businesses')`. Otherwise unchanged, as is the email verification after it. |
| 12 | **Merge Lead Data** (Code) | Paste `n8n/01-merge-lead-data.js` (now reads *Keep New Businesses*). |
| 13 | **AI Lead Qualification** | Paste the prompt from `n8n/01-qualification-prompt.md` (adds the note on Instantly listings). |
| 14 | *Validate AI Qualification*, *POST /leads* | Unchanged. `source` and `discovery` travel in the lead itself. |

The Instantly key in that credential must have the scope **`supersearch_enrichments:read`** (or `all:read`). Without it,
Instantly answers 401/403, the run stops, and Workflow 08 sends an alert. There is no fallback to another key. In that
case either add the scope to the key in Instantly, or set `SOURCES = ['outscraper']` in *Pick Search Target* until
then. A `429 local_business_search_daily_limit` stops the run the same way; the next Instantly hour tries again.

To run one slot by hand, set `OVERRIDE` in *Pick Search Target*, for example
`{ source: 'outscraper', city: 'Tampa', industry: 'plumbers' }`, run it, then put `null` back.

### Workflow 02: Content

| # | Node | Configuration |
|---|---|---|
| 1 | **Every 2 Hours** (Schedule Trigger) | Hours, every `2`, at minute `25` → the existing `GET <base>/leads/approved` |
| 2 | **Split Approved Leads** (Code), new | `n8n/02-split-approved-leads.js`, right after the GET. Remove any older split, limit or `consent_status` filter. |
| 3 | Claude step that writes the opening | Prompt from `n8n/02-opening-prompt.md` (unchanged). On Error: *Stop Workflow* (the default), so an unfunded or failing Anthropic key raises a Workflow 08 alert. |
| 4 | **Validate Opening** (Code), new | `n8n/02-validate-opening.js`, right after the Claude step |
| 5 | **Has Opening** (IF), new | Boolean `{{ $json.store }}` *is true*. True → *Build Review Payload*. False → optional notification `{{ $json.business_name }}: {{ $json.reason }}`; the lead is tried again next run. |
| 6 | *Build Review Payload* → `POST <base>/content/reviews` → *Route Review Answer* → IF `needs_person` → notification | Unchanged (`n8n/02-build-review-payload.js`, `n8n/02-route-review-answer.js`) |

Workflow 02 must contain no Instantly node and no *Execute Workflow* node.

### Workflow 03: Import

| # | Node | Configuration |
|---|---|---|
| 1 | **Every 2 Hours** (Schedule Trigger) | Hours, every `2`, at minute `45` → the existing `GET <base>/content/approved` |
| 2 | *Authorize Batch Import* → `POST <base>/import/reserve` | Unchanged (`n8n/03-authorize-batch-import.js`; body `{ "review_id": "{{ $json.review_id }}" }`) |
| 3 | **Check Reservation** (Code), new | `n8n/03-check-reservation.js`, after the reserve request |
| 4 | `POST <base>/import/validate` | JSON body `{{ JSON.stringify($json) }}` |
| 5 | *Confirm Final Check* → IF `{{ $json.proceed }}` | Unchanged (`n8n/03-confirm-final-check.js`). False → `POST <base>/import/result` with `{{ JSON.stringify($json.result) }}`, as before. |
| 6 | **Build Instantly Lead** (Code), new, on the true branch | `n8n/03-build-instantly-lead.js` |
| 7 | **Create Instantly Lead** (HTTP Request), the existing create-lead node | POST `https://api.instantly.ai/api/v2/leads`, the existing Instantly credential (`leads:create`). JSON body `{{ JSON.stringify($json.instantly_request) }}`, replacing the old body. Settings: **Retry On Fail off** (a retry after a timeout could create the lead twice), **On Error: Continue (using regular output)**, Timeout `30000`. |
| 8 | **Build Import Result** (Code), new | `n8n/03-build-import-result.js` |
| 9 | `POST <base>/import/result` | JSON body `{{ JSON.stringify($json.result) }}` |

Never add a node that activates, resumes or launches a campaign.

### Turning it on

1. Run each workflow once by hand: 01 (check the stored leads in **Leads**: source, qualification), then 02 (openings
   in **AI content**), then 03 (with no batch it must end after *Authorize Batch Import* with no items).
2. Then set each workflow **Active**. This turns on its hourly schedule. It does **not** resume the Instantly campaign,
   which stays paused. Workflow 03 only once *Create Instantly Lead* has the `leads:create` credential.
3. Leads reach the campaign only after an administrator authorizes a batch in **Imports**. Workflow 03 picks it up
   within the hour. For the first pilot, follow OUTREACH-PRODUCTION-READINESS.md section 7, and keep Workflow 03
   inactive until the pilot batch is ready, if you want to run that import by hand.

## Spend and provider limits

| Provider | Per run | Per day (max) | Notes |
|---|---|---|---|
| Instantly search + city lookup | 2 requests (Instantly hours only) | 24 of 200 free pages | `convert` is never called (2 credits/lead) |
| Instantly create lead | ≤ 25 (Workflow 03, only with a batch; 5 until 2026-12-18) | the campaign's 100 new leads a day decide what is sent | Instantly's own verification off (no credits) |
| Outscraper Maps search | ≤ 20 results (Outscraper hours only) | ≤ 240 | `limit` in *Pick Search Target* |
| Outscraper contacts + verification | ≤ 10 businesses | ≤ 120 | `max_new_per_run`, `max_lookups_per_day` |
| Claude: qualification | ≤ 10 | ≤ 120 | Haiku, Workflow 01 |
| Claude: openings | ≤ 25 | ≤ 150 (the lead loop's day target) | Workflow 02; only newly eligible leads |

Lower any cap in *Pick Search Target* (`LIMITS`); the daily count is kept in Workflow 01's static data, per UTC day.

## Deploy

Same rules as the earlier outreach deploys: **never** `supabase db push`; apply the one migration on its own, then
record it.

| # | Step | Command |
|---|---|---|
| 1 | Live matches the repo through the hand-off: "No drift" | `node scripts/outreach-drift-check.mjs --through handoff` |
| 2 | Apply the migration (its own `BEGIN`/`COMMIT`) | `npx supabase db query --remote=meagbbmittuhdgwnhvxa --yes -f supabase/migrations/20261221120000_outreach_discovery_sources.sql` |
| 3 | Record it | `npx supabase migration repair --remote=meagbbmittuhdgwnhvxa --status applied 20261221120000 --yes` |
| 4 | Check: "No drift" | `node scripts/outreach-drift-check.mjs --through discovery` |
| 5 | Deploy the API (v19; `verify_jwt = false` from `config.toml`), after `git pull` | `npx --yes supabase@latest functions deploy plw-outreach-api --project-ref meagbbmittuhdgwnhvxa --use-api --yes` |
| 6 | Check: the function answers 401 without the token | `GET <base>/health` |
| 7 | n8n changes above (`n8n/deploy/`) | in n8n |

Between steps 2 and 5 the live v18 API keeps working: it sends `/leads/check` without domains, which the new function
answers as before. The `excluded` answer arrives only for a barbershop or spa, which Workflow 01 already drops.

**State on 2026-12-17:**
- **Steps 1–4 done.**
  - Step 1: no drift through `handoff`, 72 functions.
  - Step 2: migration applied on its own (sha256 a65bb32e…).
  - Step 3: recorded.
  - Step 4: no drift through `discovery`, 74 functions.
  - Every outreach record unchanged: 22 leads (same hash of ID, status, approval and source), 120 contacts, 1 review,
    4 suppressions, 0 batches, 1 reply.
  - CLI 3.7 no longer finds the link: use `--remote=meagbbmittuhdgwnhvxa` in place of `--linked`.
  - The drift check's own live query uses `--linked`: run `scripts/sql/outreach_fingerprint.sql` with `--remote`, then
    `--live-json`.
  - A Windows checkout has CRLF in 20261214120100 and 20261215120000, which live has as LF. Their 17 functions then
    show as differences unless those two files are replayed as LF.
- **Steps 5 and 6 done** (owner's go-ahead, 12-17):
  - Deployed from `f052487` (= GitHub `main`, fetched just before): `plw-outreach-api` **v19**, ACTIVE,
    `verify_jwt` false, 2026-12-18 03:23 UTC.
  - Downloaded back from Supabase and compared with `main`: `handlers.js` and `index.ts` are identical apart from
    line endings. They went up as CRLF from the Windows checkout; `.gitattributes` now keeps both LF, so the next deploy
    is byte-identical.
  - `GET <base>/health` without a token and with a wrong token: 401.
- **Step 7 (n8n) is for the owner**, with the package in `n8n/deploy/` (above). Its synthetic run passes (Tests).
- The Instantly campaign is paused and nothing here changes that. No campaign endpoint is in any workflow.
- Five leads on live with source `official_business_website` (Tampa plumbing and HVAC companies, status `discovered`,
  12-18 UTC) were added by hand (by ChatGPT), not through `store_lead`. Four have one verified address on their own
  domain; one has none. They are kept exactly as they are:
  - Nothing in this deployment writes to them. Their domains block a second copy from Workflow 01, before any lookup.
  - They are outside the automated pipeline: no score, not qualified, no primary contact, so Workflow 02 does not see
    them. Bringing them in (qualifying them, choosing a primary contact) is an administrator's decision, not
    something a workflow does.

**Roll back**: run `scripts/sql/outreach_discovery_sources_rollback.sql` (keeps every lead, including Instantly-sourced
ones), then `npx supabase migration repair --remote=meagbbmittuhdgwnhvxa --status reverted 20261221120000 --yes`. Redeploy the previous
`plw-outreach-api` (commit before this change), and put back the previous Workflow 01 nodes (or set
`SOURCES = ['outscraper']`). Workflows 02 and 03 run unchanged on either version.

## Tests

- `scripts/lib/outreachAutomation.test.mjs`:
  - the rotation (all 682 slots, never a barbershop or spa);
  - the Instantly branch, both sources normalized to one shape, and the same exclusions in n8n and the database;
  - duplicates across sources;
  - the per-run and per-day caps;
  - source preservation and refusal, the API contract and privileges;
  - Workflow 02 grounding and 5-per-run;
  - Workflow 03: no batch means no import, 5 per run, every Instantly answer recorded, and a revoked batch mid-run;
  - every node is free of sending or campaign control.
- `scripts/lib/outreachRollback.test.mjs`: the new rollback returns the schema exactly to the hand-off state and keeps
  every record, and every older rollback still chains.
- `scripts/lib/outreachN8nDeploy.test.mjs`: the deployment package itself.
  - `n8n/deploy/*.json` is current with the `n8n/*.js` files and well-formed: unique names and IDs, every connection
    to a node that exists, only the outreach API, Instantly search and Instantly create-lead URLs, the right credential
    on each, no automatic retries, and no campaign control anywhere.
  - A synthetic run: the package's own JSON, executed as n8n executes it (`scripts/lib/n8nSimulator.mjs`), against the
    real v19 handlers and database functions (every migration, rolled back afterwards). Instantly, Outscraper and
    Claude are synthetic; the businesses are fictional (`*.synthetic.test`), and nothing leaves the machine.
    `node scripts/outreach-n8n-simulate.mjs` prints it hour by hour. Result, 12-17:

    | Hour | Run | Result |
    |---|---|---|
    | 0 | 01 Instantly · plumbers · Tampa | 10 found (barbershop and day spa dropped), 4 new, 4 stored, 3 qualified (the 4th has only an address found on Facebook) |
    | 0 | 02 | 1 approved, 1 to a person (cites a rating not in its facts), 1 unreadable answer not stored (retried next hour) |
    | 0 | 03 | no batch: nothing reserved, no Instantly call |
    | 1 | 01 Outscraper · HVAC · Houston → 02 | 4 new, 3 qualified → 3 approved, 1 to a person |
    | 2 | 01 Instantly · electricians · Phoenix → 02 | 4 new, 3 qualified → 2 approved, 1 to a person |
    | 341 | 01 Outscraper · plumbers · Tampa (same slot, other source) | 10 found, **1 new**: everything Instantly already found, and five replicas of the hand-stored leads, dropped before any lookup |
    | 346 | 03, batch revoked (emergency stop) | nothing reserved, no Instantly call |
    | 347–349 | 03, batch of 7 | 5, then 2, then nothing; 6 imported, 1 rate-limited (429) recorded `import_failed` for reconciliation |

    Also checked: 13 leads stored with their real source (8 Instantly, 5 Outscraper) and the search that found them;
    one lead per place and per domain; the day's lookup count is 13; the five hand-stored replicas are byte-for-byte
    unchanged; Instantly calls only `places` and `search` (free) and, with a batch, `POST /leads` (never `convert`, never
    a campaign); every API answer has `sending_enabled: false`.
- `npm test` 2026-12-17: 675/675 node tests (669 before the deployment package), 171/171 vitest. `npm run test:concurrency` needs Docker, which this
  machine does not have.
