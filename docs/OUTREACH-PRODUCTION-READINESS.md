# Outreach: production readiness

**2026-12-17, hourly automation:** Workflows 01, 02 and 03 run every hour. Workflow 01 has a second lead source,
Instantly Local Business Search: search only, never the paid convert step, and contacts still verified through Outscraper.
It rotates 31 US cities and 11 home-service trades, never barbershops or spas. Migration `20261221120000` keeps each
lead's real source and prevents duplicates across sources. Imports still need an administrator batch; the campaign stays
paused. Exact n8n changes, spend caps and deploy steps: [OUTREACH-AUTOMATION.md](OUTREACH-AUTOMATION.md).
Migration applied and recorded 12-17 (no drift through `discovery`, records unchanged). `plw-outreach-api` v19 deployed
12-17 and verified against GitHub `main`. The n8n changes are ready to load from `n8n/deploy/` (tested on synthetic data);
loading them is the owner's step. The campaign stays paused.

**2026-12-17: the Compliance checklist no longer blocks sending (owner decision).** Migration
`20261219120000_outreach_no_policy_gate` removed the policy checks from `email_eligibility()`: a contact is eligible on
documented consent, or as a US business. Still required: qualification, a verified address on the business domain, one
primary contact, not suppressed, not opted out, not an internal test, and an administrator batch for every import. The
Compliance tab is gone from the dashboard; `policy_checks` is kept as history. Emergency stop is now: revoke the active
batch (Imports tab) and pause the campaign in Instantly. Sections 3 and 6 row 8 below are history.

**2026-12-17, providers:** Instantly support confirmed in writing that the described use is permitted under Instantly's
sending policy: resolved (section 6 row 3). Google Workspace's own rules for the mailboxes remain a separate risk the owner
accepts or not before activation (section 6 row 12). Reply handling is email first: only an explicit agreement to a call
becomes a callback for Alejandro.

**Verdict (2026-12-16, late): not ready.** Backend live and matching `main` (B2B rules, reply opt-outs). Workflow 07
(reply opt-outs) is published; Workflow 06 is mock-only; monitoring (Workflow 08) is written but not in n8n. The dashboard
still waits for a Bolt publish. The email-first funnel backend is live (2026-12-16); Workflow 07 step 5 and the Bolt publish
of the Funnel tab are pending. All nine policy checks are `unverified`, so no contact is email-eligible (live: 0). The
Instantly campaign is paused and must stay paused. No lead in the database would qualify even after every policy is
verified (see 7). None may be marked verified without the evidence below.

Policy facts were read from the providers' public pages on 2026-12-15. This is a checklist, not legal advice; have a lawyer
review the template and the sources before the first send.

## 1. Code and tests: done

| Check | Result |
|---|---|
| `node --test "scripts/**/*.test.mjs"` (PGlite, every migration replayed) | 637/637 (with reply opt-outs, the Workflow 07/08 monitoring nodes and the funnel) |
| `npx vitest run` | 171/171 (28 files) |
| `npm run test:concurrency` (Docker, Postgres 17) | 10/10, including 6 simultaneous batch creations, 6 simultaneous reservations, revocation during a reservation |
| `scripts/lib/outreachWorkflows.test.mjs`: the `n8n/` node code run against the real API handlers and database | 01 → 02 → 03 end to end; revoked batch records `import_failed`; the v13 API imports nothing; 07 reply opt-outs reach Suppressions, other replies go to a person with a deadline; 08 alerts on failed runs and failed Instantly deliveries; non-opt-out replies stored once through `POST /replies` |
| `npm run typecheck`, `npm run build`, ESLint on the outreach files | clean (`eslint .` reports 7 errors and 2 warnings in call-center files this work does not touch) |

## 2. Deploy

| Piece | State (checked 2026-12-16) |
|---|---|
| Migration 20261216120000 | applied and recorded; `outreach-drift-check --through b2b`: no drift |
| `outreach-admin` v4, `plw-outreach-api` v14 | live code identical to 666394d (downloaded and compared) |
| n8n Workflows 01, 02, 03 | revised versions imported (reported; no n8n access from this repo to check) |
| n8n Workflow 06 (reply classification) | mock testing only |
| n8n Workflow 07 (reply opt-outs) | published 12-16 with the authenticated Instantly `reply_received` webhook. Worked live 12-16: a reply to "Quick question about PLW Internal Test" became a `reply_optout` / `instantly_reply` suppression (18:47 UTC) and a later reply was stored by step 5 (19:00 UTC); the address is neither a contact nor an internal test address (owner to confirm it was a test). Its export is not in the repo |
| n8n Workflow 08 (alerts) and *Flag Reply For Person* in 07 | **not in n8n**: `n8n/08-*.js`, `n8n/07-flag-reply-for-person.js` and the steps in OUTREACH-B2B-ELIGIBILITY.md. 12-17: both 07 code nodes changed (reply categories): paste *Detect Reply Opt-out* again too |
| Instantly templates | branded initial + follow-up from `instantly/` pasted with Instantly's own unsubscribe links, and two Instantly test emails received (owner, 12-16). Live read through the signed-in preview: pending |
| Preview of every step, HTML, desktop/mobile, campaign settings check | `outreach-admin` v6 live 12-16; on `main` (16c99a8) and published through Bolt 12-16 (live bundle index-B6QK8vnq is byte-identical to a build of 16c99a8). Signed-in smoke test 12/12 (12-16) |
| `main` | 16c99a8 (premium email preview); opening facts on `feat/outreach-opening-facts` |
| Outreach Manager screen | published through Bolt 12-16 (Compliance, batches, Funnel, email preview) |
| Reply opt-outs (20261216130000 + `plw-outreach-api` v15 with `/suppressions/reply-optout`) | **live 12-16**: migration applied and recorded, `--through reply` no drift, v15 code identical to `main`, requests without the token refused (401) |
| Email-first funnel (20261217120000 + `outreach-admin` v5 + `plw-outreach-api` v16 with `POST /replies`) | **live 12-16**: migration applied (sha256 e16c399a…) and recorded, `--through funnel` no drift (71 functions), live code identical to `main`, refusals without login or token pass (401), privileges checked, every existing record unchanged. **Pending**: Workflow 07 step 5 (n8n) and the **Funnel** tab (Bolt publish); the owner's signed-in smoke test now has 11 checks including the funnel |
| Openings from verified facts (20261218120000) | **live 12-16** from 36c5a85: the lead list for Workflow 02 carries `facts` (rating, reviews, booking, industry, languages, hours, website title and description) and no longer Workflow 01's PLW pitch; the content check sends openings that describe PLW's services to a person. Applied (sha256 3ffef187…) and recorded, `--through facts` no drift (71 functions), every record table unchanged (15 tables, counts and hashes), lead list still callable by `service_role` only, unauthenticated requests refused. **Pending**: paste `n8n/02-opening-prompt.md` into Workflow 02 |
| Reply hand-off to Alejandro (20261220120000 + `plw-outreach-api` v18) | **live 12-17**, email first (owner): only a reply that explicitly agrees to a call is handed to Alejandro; demo requests (priority) and interest are stored for a person, who continues by email. The first version (demo and interest also handed over, never used) was rolled back with the tested script and the corrected migration applied individually (sha256 434a7a89…); `--through nogate` none after the rollback, `--through handoff` none after (72 functions); the shared hand-off callable only by the database owner; counts unchanged (replies 1, decisions 0, suppressions 4, customers 802, follow-ups 85); v18 code downloaded == repo, 401 without the token. End to end untested: needs a contact the engine emailed (pilot reply test) |

Never `supabase db push`. Records on live (12-16): 1 consent record, 4 suppressions, 1 imported review, 1 stored reply, 0 batches.

## 3. Policy checks (history: no longer required since 2026-12-17)

| Key | Status | What the sources say | What closes it |
|---|---|---|---|
| `requirement:instantly_policy` | **Ready to decide** | Instantly Terms (updated Nov 26, 2026) §1.10 permit "Subscriber's own direct business-to-business (B2B) sales, marketing…"; §6.2 makes the customer "solely responsible" for the legality of its data, "including lead lists from third parties". The Sending Policy (Oct 13, 2026) requires an opt-out in every campaign, accurate From and Reply-To, and sending domains "at least one month old" whose public records point to the sender's legal pages. Sources: instantly.ai/terms, instantly.ai/instantly-sending-policy | Owner confirms the sending domains meet the age and legal-pages rule, then verifies with both URLs and dates as evidence. |
| `requirement:mailbox_policy` | **Blocked** | No sending account is connected (campaign preview, 12-15). Google Workspace's acceptable-use policy (Oct 12, 2026) forbids "unsolicited mass email"; Gmail's program policies forbid "unsolicited commercial mail". Microsoft limits Exchange Online to 10,000 recipients a day and sends bulk commercial senders to "third-party providers". No setting removes this risk for cold email. | Connect the mailboxes. Keep volume low and one-to-one. SPF and DKIM (key ≥ 1024 bits), DMARC `p=none` aligned, PTR, TLS; spam rate under 0.3% in Postmaster Tools (aim under 0.1%). The owner decides whether to accept the provider-policy risk, and records that decision in the notes. |
| `requirement:anthropic_policy` | **Ready to decide** | Anthropic's usage policy (effective Dec 8, 2026) forbids spam, impersonating real people, "fake personas", bots "that claim to be human" and collecting "non-public contact details". Sales outreach is not one of its high-risk uses. Its AI-disclosure rule covers chatbots that talk to users, not one-way emails. Source: anthropic.com/legal/aup | Confirm the From name is a real person at PLW, or PLW itself, and that openings state only facts from the business's own listing. Content rules v1 require cited evidence and reject numbers not found in it, promotional words and links; any warning sends the opening to a person. They cannot catch every invented fact, so spot-check the first batch. |
| `requirement:can_spam_template` | **Updated 12-16 (reported), not checked** | The FTC guide (Aug 2023, penalties to Jan 2024) says there is "no exception for business-to-business email". It requires an accurate header naming the sender, an honest subject, a clear statement that the message is an advertisement, a "valid physical postal address", and a free opt-out honoured within 10 business days and working for 30 days. Penalty: up to $53,088 per email (16 CFR 1.98). Instantly does **not** add the unsubscribe link for you: insert both the link and the unsubscribe header in the campaign. Source: ftc.gov CAN-SPAM compliance guide | Paste `instantly/` into the paused campaign and insert Instantly's unsubscribe link (OUTREACH-EMAIL-TEMPLATES.md), turn on the unsubscribe header, then check both steps in Outreach Manager's preview: *Campaign settings* must show the unsubscribe link and header OK. The templates carry the advertisement notice and 6725 Sunset Blvd, Los Angeles, CA 90028; the owner confirms that address receives PLW's mail. The sender signature on file uses a mailbox on a third-party domain: confirm PLW controls that domain and that the postal address receives PLW's mail. |
| `requirement:unsubscribe_tested` | **Partly shown** | On 12-14 a real Instantly `lead_unsubscribed` for the internal test address reached Workflow 04 and was recorded (Suppressions, source `instantly_webhook`). Not yet shown: the address on the Instantly blocklist, and the link and one-click header in the **updated** template. | Section 7, test A step 1 and test B. |
| `requirement:reply_optout_tested` | **Live, not tested end to end** | Instantly counts only its link and header as Unsubscribed, so replies go through Workflow 07: *Detect Reply Opt-out* → `POST /suppressions/reply-optout` (reason `reply_optout`, source `instantly_reply`). Every other reply goes to a person within 2 business days (*Flag Reply For Person*). | Test A or B in section 7, then verify with the Workflow 07 run ID (and, for B, the Suppressions row) as evidence. |

## 4. Sources

| Key | Status | What the sources say |
|---|---|---|
| `lead_source:outscraper` | **Needs the contract** | Outscraper's Terms (Jul 10, 2025) forbid only illegal use and put compliance on the customer; they never mention email marketing. Its Global Services Agreement overrides the Terms and is not public: request it from legal@outscraper.com before verifying. |
| `contact_source:business_website` | **Ready to decide** | An address the business publishes on its own site. CAN-SPAM treats harvesting addresses from a site that says it won't share them as an aggravated violation (15 U.S.C. 7704(b)(1)(A)). Verify only if the scraper honours such notices, or the owner accepts that check per site. |
| `contact_source:fb` | **Keep unverified** | Meta's Automated Data Collection Terms (Oct 7, 2024) require "Meta's express written permission" for any automated collection; marketing is not a permitted use. The migration seeds this row with that warning. Most current contacts have this source, so most current contacts stay ineligible. |
| other website, search engines, `unknown` | Unverified | `unknown` can never be verified (Workflow 01 now sends `null` when Outscraper gives no source). Decide any other source only with its own terms in hand. |

## 5. Safeguards confirmed in code (unchanged by this branch)

- Sending stays off: every API answer carries `sending_enabled: false`, and the workflow code is tested to contain no activate,
  resume or launch call.
- Batches: an administrator creates each one (at most 25 openings, expiry at most 24 hours, one active batch); Workflow 03
  imports at most 5 per run; revocation blocks every new reservation and the final check, also mid-import.
- Suppressions, consent evidence, duplicate prevention, reservation locking, reconciliation, the audit log and the
  emergency shutdown are kept, and covered by the tests above.
- Phone stays separate: manual calls only, with PLW's own do-not-call list. The National Do Not Call Registry is not checked
  by this system.

## 6. Remaining blockers

| # | Blocker | Who | Needs approval |
|---|---|---|---|
| 1 | Bolt publish of the Outreach Manager, then the smoke test (`node --env-file=.env scripts/outreach-smoke-test.mjs --login` in the owner's terminal) | owner | — |
| 2 | Anthropic: API key used by Workflows 01/02 valid and funded (console.anthropic.com → Billing; or the last Workflow 02 run: an answer "credit balance is too low" means unfunded) | owner | — |
| 3 | Sender identity: the *Sender Name* of the sending account must be a real person at PLW who answers the replies. SPF, DKIM, DMARC and domain age checked 12-16. ~~Instantly's sending policy~~ **resolved 12-17**: Instantly support confirmed in writing to the owner, "The team has confirmed that the described use is permitted under our sending policy." | owner | yes |
| 4 | ~~Outscraper terms~~ public Terms of Service (updated 10 July 2025) read 12-17: lawful use only, customer responsible; nothing specific to email. The Global Services Agreement is not published | — | — |
| 5 | Put Workflow 08 and *Flag Reply For Person* into n8n, then the two monitoring tests | owner / ChatGPT | yes (n8n change) |
| 6 | Controlled end-to-end test (section 7): test A needs no send; test B resumes the campaign for one email | owner | **B: yes** |
| 7 | Fresh leads: 1 Tampa plumber qualifies (click **Run qualification**); the five-plumber pilot needs one Workflow 01 run (section 7) | owner | yes (Outscraper and Anthropic spend) |
| 8 | ~~Compliance decisions with evidence~~ removed 2026-12-17 (no longer gates eligibility) | — | — |
| 9 | First five-lead pilot (section 7), and later resuming the campaign | owner | **yes, each step** |
| 10 | Email funnel: add Workflow 07 step 5 in n8n, Bolt publish, then the signed-in smoke test (12 checks). Backend done 12-16 | owner / ChatGPT | yes (n8n change) |
| 11 | Branded templates: deploy `outreach-admin` from `feat/outreach-premium-email`, merge, Bolt publish; paste both templates and set the campaign options (OUTREACH-EMAIL-TEMPLATES.md); every *Fix before sending* in the preview cleared except the sending account | owner | yes (deploy) |
| 12 | Google Workspace suspension risk (separate from Instantly's confirmation, which covers Instantly's sending policy, not Google's terms). The DFY mailboxes on the sending domain are Google Workspace (MX smtp.google.com, Google DKIM; checked 12-17). Google's Workspace Acceptable Use Policy (last modified 13 Oct 2025) prohibits mass, unsolicited email ("spam"); Google's email sender guidelines say "Make sure recipients opt in to get messages from you" and "Don't send messages to people who didn't sign up to get messages from you." The risk is Google suspending the mailboxes or the domain, not a legal one (CAN-SPAM rules are covered by the template). Low volume does not change the rule. Already in place: 5 emails a day, verified business addresses only, one-click unsubscribe header and link, reply opt-outs, the stop rules in section 7. Owner decides whether to accept the risk before activation | owner | **yes** |

## 7. Controlled end-to-end test and first five-lead pilot (prepared 2026-12-17; nothing started)

**State on 2026-12-17.** One real lead can be emailed after **Leads → Run qualification**: a Tampa plumber, score 72,
verified address on its own domain (found via DuckDuckGo), eight business facts for Workflow 02. A rolled-back dry run on
live confirmed: it auto-qualifies and becomes eligible (US B2B); `GET /leads/approved` returns it with `facts` and no pitch;
a facts-only opening is stored and auto-approved; an empty opening is refused (`Invalid personalized opening`, the reason
the Workflow 02 prompt's rule 8 changed); the import queue stays empty without a batch. Every other stored lead fails
a real check (score under 60, or no verified address on the business domain). Plumber yield so far: 1 of 4 (scores 35, 35,
52, 72).

**Five-plumber pilot: Workflow 01 settings** (owner, in n8n; nothing else in the workflow changes)
1. *AI Lead Qualification*: paste the prompt in `n8n/01-qualification-prompt.md` (2026-12-17: scores fit with the ideal
   customer, US home service businesses). *Merge Lead Data*: paste `n8n/01-merge-lead-data.js` (2026-12-17: addresses Outscraper found on Facebook, `fb`, are
   never offered to Claude, so they can never be the emailed contact; Meta's terms forbid automated collection).
2. *Search Configuration*: business_type `Plumbers`, city `Tampa`, state `Florida`, country `USA`, limit `30`. The 4
   Tampa plumbers already stored come back first and are refused as duplicates (`status: duplicate`, nothing changes).
3. Run once by hand. Expect roughly 3 to 7 qualified plumbers (the yield above is from 4 businesses). If fewer than 5
   qualify with the one already stored, run again with a nearby city (Brandon, Clearwater or St. Petersburg), same settings.
4. Workflow 02: paste the prompt in `n8n/02-opening-prompt.md` first, then run it; it takes at most 5 leads per run.

The API accepts opt-outs only for the production campaign (`3ca4788a…`), so the end-to-end test must use that campaign. A
separate test campaign's unsubscribes and replies would be refused (Workflow 04) or only flagged for a person
(Workflow 07). Prospects enter it only through Workflow 03 batches (0 so far); its one imported lead is the internal test
lead, already suppressed and blocklisted by Workflow 04 on 12-14.

**Test A: no send.**
1. Instantly → Blocklist: the 12-14 internal test address is there (Workflow 04's sync). Evidence for `unsubscribe_tested`
   (with the 12-14 Suppressions row), except the updated template, which test B covers.
2. From that internal test inbox, reply "Please stop emailing me." to the 12-14 test email. Expect a Workflow 07 run:
   *Detect Reply Opt-out* `optout: true`, `POST /suppressions/reply-optout` answered 200 `suppressed: true`
   (`contacts_updated: 0`: the address was already suppressed, so its row keeps source `instantly_webhook`). If
   Instantly sends no `reply_received` for a blocklisted lead, use test B.
3. Reply "What does it cost?": expect a *Flag Reply For Person* alert (priority `reply`, a read-by date), no opt-out.
4. Workflow 08: run a copy of Workflow 07 with a wrong API token → URGENT alert; run the schedule branch by hand → no alert.

**Test B: one email (needs the owner's approval to resume the campaign).**
1. In Instantly, confirm the campaign's leads are test addresses only. Add one more owner-controlled address by hand.
   Set the campaign's daily limit to 1, one mailbox, first step only.
2. Resume; when the one email has gone out, pause again.
3. In the received email check: real sender name, honest subject, "This is an advertisement", PLW's postal address,
   unsubscribe link, and Gmail's one-click "Unsubscribe" next to the sender (the header). Evidence for `can_spam_template`.
4. Reply "Please remove me." → **Suppressions** shows the address with source `instantly_reply` → `reply_optout_tested`.
5. Then click the unsubscribe link → Workflow 04 run succeeds, Instantly marks the lead Unsubscribed, the address is on the
   blocklist within 15 minutes → `unsubscribe_tested`.
This address is not an internal test contact, so it counts as one real suppression in the metrics.

**The pilot** (only after test A or B passes, the provider questions in section 6 are answered, and the owner approves)
| Item | Value |
|---|---|
| Leads | Workflow 01 as above: plumbers, Tampa, limit 30 (a nearby city if fewer than 5 qualify) |
| Who can be emailed | US businesses, score 60+, one verified address on the business's own domain, not suppressed or opted out; never an address found on Facebook (Workflow 01) |
| Openings | Workflow 02; every flagged opening reviewed by a person; owner spot-checks every opening in the batch |
| Batch | **one batch of exactly the 5 approved openings**, 24-hour expiry, notes naming the owner's approval |
| Import | Workflow 03 run **once, by hand** (5 per run); the 5 leads checked in the **paused** campaign (custom variables `plw_review_id`, `personalizedOpening`) |
| Sending | only after the single-email test passes and the owner resumes the campaign by hand; daily limit 5 for the whole campaign (Instantly counts follow-ups in it); both steps (follow-ups stop on reply); Monday to Friday, business hours, Eastern Time |
| Replies | each one read by its date and decided in **Funnel**: interested and qualification notes by email; *not interested* = opt-out; a callback for Alejandro only when the prospect agreed to a call and the number passes phone eligibility |
| Watch daily | Workflow 08 alerts, *Flag Reply For Person* alerts (each read by its date), bounces, spam complaints, Suppressions vs Instantly blocklist |
| Stop at once if | any spam complaint, bounce rate over 3%, an opt-out missing from Suppressions or the blocklist, an URGENT alert not explained the same day, or an opening with a wrong fact. Stop = revoke the active batch in **Imports** (blocks every reservation and final check at once) and pause the campaign in Instantly |
| Pass | 0 complaints, bounces under 2%, every opt-out synced within 15 minutes, every opening factually correct |

Only after a passing pilot, and again with the owner's approval: a second batch, still at most 25.
