# Outreach: production readiness

**Verdict (2026-12-16): not ready.** The B2B backend is live and matches `main` (666394d); the dashboard waits for a Bolt
publish. All nine policy checks are `unverified`, so no contact is email-eligible (checked on live: 0). The Instantly
campaign is paused and must stay paused. No sending mailbox is connected, and no lead in the database would qualify even
after every policy is verified (see 7). None may be marked verified without the evidence below.

Policy facts were read from the providers' public pages on 2026-12-15. This is a checklist, not legal advice; have a lawyer
review the template and the sources before the first send.

## 1. Code and tests: done (`main` 666394d; reply opt-outs on `feat/outreach-reply-optout`)

| Check | Result |
|---|---|
| `node --test "scripts/**/*.test.mjs"` (PGlite, every migration replayed) | 623/623 on 666394d; 626/626 with reply opt-outs (463c96a) |
| `npx vitest run` | 168/168 (28 files) |
| `npm run test:concurrency` (Docker, Postgres 17) | 10/10, including 6 simultaneous batch creations, 6 simultaneous reservations, revocation during a reservation |
| `scripts/lib/outreachWorkflows.test.mjs`: the `n8n/` node code run against the real API handlers and database | 01 → 02 → 03 end to end; revoked batch records `import_failed`; the v13 API imports nothing |
| `npm run typecheck`, `npm run build`, ESLint | clean |

## 2. Deploy

| Piece | State (checked 2026-12-16) |
|---|---|
| Migration 20261216120000 | applied and recorded; `outreach-drift-check --through b2b`: no drift |
| `outreach-admin` v4, `plw-outreach-api` v14 | live code identical to 666394d (downloaded and compared) |
| n8n Workflows 01, 02, 03, 06 | revised versions imported (reported; no n8n access from this repo to check) |
| `main` | fast-forwarded to 666394d, then 8a04675 (reply opt-outs) |
| Outreach Manager screen | **waiting for the Bolt publish** (the live bundle has no Compliance tab or batches yet) |
| Reply opt-outs (20261216130000 + `plw-outreach-api` v15 with `/suppressions/reply-optout`) | **live 12-16**: migration applied and recorded, `--through reply` no drift, v15 code identical to `main`, requests without the token refused (401). Next: the Workflow 06 node |

Never `supabase db push`. Records on live are unchanged: 1 consent record, 3 suppressions, 1 imported review, 0 batches.

## 3. Required policy checks (Compliance tab)

| Key | Status | What the sources say | What closes it |
|---|---|---|---|
| `requirement:instantly_policy` | **Ready to decide** | Instantly Terms (updated Nov 26, 2026) §1.10 permit "Subscriber's own direct business-to-business (B2B) sales, marketing…"; §6.2 makes the customer "solely responsible" for the legality of its data, "including lead lists from third parties". The Sending Policy (Oct 13, 2026) requires an opt-out in every campaign, accurate From and Reply-To, and sending domains "at least one month old" whose public records point to the sender's legal pages. Sources: instantly.ai/terms, instantly.ai/instantly-sending-policy | Owner confirms the sending domains meet the age and legal-pages rule, then verifies with both URLs and dates as evidence. |
| `requirement:mailbox_policy` | **Blocked** | No sending account is connected (campaign preview, 12-15). Google Workspace's acceptable-use policy (Oct 12, 2026) forbids "unsolicited mass email"; Gmail's program policies forbid "unsolicited commercial mail". Microsoft limits Exchange Online to 10,000 recipients a day and sends bulk commercial senders to "third-party providers". No setting removes this risk for cold email. | Connect the mailboxes. Keep volume low and one-to-one. SPF and DKIM (key ≥ 1024 bits), DMARC `p=none` aligned, PTR, TLS; spam rate under 0.3% in Postmaster Tools (aim under 0.1%). The owner decides whether to accept the provider-policy risk, and records that decision in the notes. |
| `requirement:anthropic_policy` | **Ready to decide** | Anthropic's usage policy (effective Dec 8, 2026) forbids spam, impersonating real people, "fake personas", bots "that claim to be human" and collecting "non-public contact details". Sales outreach is not one of its high-risk uses. Its AI-disclosure rule covers chatbots that talk to users, not one-way emails. Source: anthropic.com/legal/aup | Confirm the From name is a real person at PLW, or PLW itself, and that openings state only facts from the business's own listing. Content rules v1 require cited evidence and reject numbers not found in it, promotional words and links; any warning sends the opening to a person. They cannot catch every invented fact, so spot-check the first batch. |
| `requirement:can_spam_template` | **Not done** | The FTC guide (Aug 2023, penalties to Jan 2024) says there is "no exception for business-to-business email". It requires an accurate header naming the sender, an honest subject, a clear statement that the message is an advertisement, a "valid physical postal address", and a free opt-out honoured within 10 business days and working for 30 days. Penalty: up to $53,088 per email (16 CFR 1.98). Instantly does **not** add the unsubscribe link for you: insert both the link and the unsubscribe header in the campaign. Source: ftc.gov CAN-SPAM compliance guide | Edit the paused campaign's template, then check it in Outreach Manager's preview. The sender signature on file uses a mailbox on a third-party domain: confirm PLW controls that domain and that the postal address receives PLW's mail. |
| `requirement:unsubscribe_tested` | **Not done** (needs a mailbox, and one test send approved by the owner) | Instantly marks a lead "Unsubscribed" only through the unsubscribe link or header; that fires `lead_unsubscribed`, which Workflow 04 posts to `/suppressions/unsubscribe`. | In a separate test campaign, send one email to an address the owner controls, click unsubscribe, then check: Workflow 04 run, the row in **Suppressions**, the address on the Instantly blocklist within 15 minutes. Also check the one-click header in Gmail. |
| `requirement:reply_optout_tested` | **Live, not tested** (12-16: `POST /suppressions/reply-optout` deployed; needs `n8n/06-detect-reply-optout.js` in Workflow 06 and one test reply) | Instantly says reply opt-outs are **not** counted as Unsubscribed. Its "AI Blocklist Triggers" (Hyper Growth plan and up) blocklist replies containing phrases such as "unsubscribe; remove; stop". Whether that fires `lead_unsubscribed` is not documented. The database learns of a reply opt-out today only when someone uses **Record opt-out** (audited). | Turn on AI Blocklist Triggers. Test a "please stop" reply: if `lead_unsubscribed` fires, Workflow 04 already covers it. If not, the owner records every reply opt-out daily with **Record opt-out** (the legal limit is 10 business days). Or a reply workflow posts to a new API route (needs Workflow 06's export). |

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

## 6. Open items that need the owner

1. ~~Approve the deploy steps~~ done 12-16 (steps 1–8). Step 10 (reply opt-outs) done 12-16. Left: publish through Bolt (step 9).
2. Connect the sending mailboxes and decide on the mailbox-policy risk.
3. Fix the campaign template (advertisement statement, postal address, unsubscribe link and header).
4. Approve one test send for the unsubscribe and reply tests.
5. Request Outscraper's Global Services Agreement.
6. Add the *Detect Reply Opt-out* node to Workflow 06 (see OUTREACH-B2B-ELIGIBILITY.md), or send its export so it can be checked.

Only after every requirement is verified: create a first batch of a few openings, run Workflow 03 once by hand, check the
leads in the **paused** campaign, and ask the owner before resuming anything.

## 7. Pilot proposal (needs the owner's explicit approval; nothing here has been started)

**Today no pilot is possible.** On live, 17 leads and 116 contacts; 8 primary contacts. Even with every policy verified,
none would be eligible: the 7 real leads all fail business qualification (6 `low_priority`, 1 `pending_review`, scores
under 60), and the 8th is the internal test lead. Only 13 contacts came from the business's own website; 71 came from
Facebook, which stays unverified.

**Before the pilot** (each item closes one check in section 3 or 4):
1. Mailboxes: one Instantly-connected mailbox on a sending domain at least one month old, warm-up done (2 to 3 weeks),
   SPF, DKIM, DMARC passing. Decide the mailbox-policy risk in writing.
2. Template on the paused campaign: real sender name, honest subject, "This is an advertisement", PLW's postal address,
   unsubscribe link **and** header. Open and link tracking off (no tracked links in a first touch).
3. Anthropic: confirm the API key Workflows 01/02 use is valid and funded (console.anthropic.com → Billing), and that a
   Workflow 02 run produces an opening.
4. Outscraper: get the Global Services Agreement (legal@outscraper.com) before verifying `lead_source:outscraper`.
5. Add the Workflow 06 *Detect Reply Opt-out* node (the backend for it is live since 12-16).
6. One test campaign to an address the owner controls: click unsubscribe (Workflow 04 → **Suppressions** → Instantly
   blocklist within 15 minutes), and reply "please stop" (→ **Suppressions** with source `instantly_reply`). Then verify
   `unsubscribe_tested` and `reply_optout_tested`.

**The pilot**
| Item | Value |
|---|---|
| Leads | one fresh Workflow 01 run: one trade, one US city (owner picks), about 25 businesses |
| Who can be emailed | US businesses, score 60+, one verified address on the business's own domain, found on its own website (`contact_source:business_website`); everything else stays ineligible |
| Openings | Workflow 02; every flagged opening reviewed by a person; owner spot-checks every opening in the batch |
| Batch | **one batch of at most 5 openings**, 24-hour expiry, notes naming the owner's approval |
| Import | Workflow 03 run **once, by hand** (5 per run); leads checked in the **paused** campaign |
| Sending | only after the owner resumes the campaign by hand; one mailbox; at most 5 new emails a day; first step only (no follow-ups) for the first week |
| Watch daily | replies (any "stop" → suppression the same day), bounces, spam complaints, Suppressions vs Instantly blocklist |
| Stop at once if | any spam complaint, bounce rate over 3%, an opt-out missing from Suppressions or the blocklist, or an opening with a wrong fact. Stop = set any requirement to *unverified* in **Compliance** (blocks every listing, reservation and final check) and pause the campaign |
| Pass | 0 complaints, bounces under 2%, every opt-out synced within 15 minutes, every opening factually correct |

Only after a passing pilot, and again with the owner's approval: a second batch, still at most 25.
