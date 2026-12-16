# Outreach: production readiness

**Verdict (2026-12-15): not ready.** Nothing from `feat/outreach-b2b-eligibility` is deployed. The Instantly campaign is
paused and must stay paused. No sending mailbox is connected. Five of the six required policy checks cannot be decided yet,
and none may be marked verified without the evidence below.

Policy facts were read from the providers' public pages on 2026-12-15. This is a checklist, not legal advice; have a lawyer
review the template and the sources before the first send.

## 1. Code and tests: done (local branch, not pushed)

| Check | Result |
|---|---|
| `node --test "scripts/**/*.test.mjs"` (PGlite, every migration replayed) | 623/623 |
| `npx vitest run` | 168/168 (28 files) |
| `npm run test:concurrency` (Docker, Postgres 17) | 10/10, including 6 simultaneous batch creations, 6 simultaneous reservations, revocation during a reservation |
| `scripts/lib/outreachWorkflows.test.mjs`: the `n8n/` node code run against the real API handlers and database | 01 → 02 → 03 end to end; revoked batch records `import_failed`; the v13 API imports nothing |
| `npm run typecheck`, `npm run build`, ESLint | clean |

## 2. Deploy: not started

The steps are in [OUTREACH-B2B-ELIGIBILITY.md](OUTREACH-B2B-ELIGIBILITY.md#deploy-proposed-each-step-needs-the-owners-approval).
Each needs the owner's approval. Never `supabase db push`. Right after the migration every requirement is unverified, so
nothing is eligible until the checks below are decided in **Compliance**.

## 3. Required policy checks (Compliance tab)

| Key | Status | What the sources say | What closes it |
|---|---|---|---|
| `requirement:instantly_policy` | **Ready to decide** | Instantly Terms (updated Nov 26, 2026) §1.10 permit "Subscriber's own direct business-to-business (B2B) sales, marketing…"; §6.2 makes the customer "solely responsible" for the legality of its data, "including lead lists from third parties". The Sending Policy (Oct 13, 2026) requires an opt-out in every campaign, accurate From and Reply-To, and sending domains "at least one month old" whose public records point to the sender's legal pages. Sources: instantly.ai/terms, instantly.ai/instantly-sending-policy | Owner confirms the sending domains meet the age and legal-pages rule, then verifies with both URLs and dates as evidence. |
| `requirement:mailbox_policy` | **Blocked** | No sending account is connected (campaign preview, 12-15). Google Workspace's acceptable-use policy (Oct 12, 2026) forbids "unsolicited mass email"; Gmail's program policies forbid "unsolicited commercial mail". Microsoft limits Exchange Online to 10,000 recipients a day and sends bulk commercial senders to "third-party providers". No setting removes this risk for cold email. | Connect the mailboxes. Keep volume low and one-to-one. SPF and DKIM (key ≥ 1024 bits), DMARC `p=none` aligned, PTR, TLS; spam rate under 0.3% in Postmaster Tools (aim under 0.1%). The owner decides whether to accept the provider-policy risk, and records that decision in the notes. |
| `requirement:anthropic_policy` | **Ready to decide** | Anthropic's usage policy (effective Dec 8, 2026) forbids spam, impersonating real people, "fake personas", bots "that claim to be human" and collecting "non-public contact details". Sales outreach is not one of its high-risk uses. Its AI-disclosure rule covers chatbots that talk to users, not one-way emails. Source: anthropic.com/legal/aup | Confirm the From name is a real person at PLW, or PLW itself, and that openings state only facts from the business's own listing. Content rules v1 require cited evidence and reject numbers not found in it, promotional words and links; any warning sends the opening to a person. They cannot catch every invented fact, so spot-check the first batch. |
| `requirement:can_spam_template` | **Not done** | The FTC guide (Aug 2023, penalties to Jan 2024) says there is "no exception for business-to-business email". It requires an accurate header naming the sender, an honest subject, a clear statement that the message is an advertisement, a "valid physical postal address", and a free opt-out honoured within 10 business days and working for 30 days. Penalty: up to $53,088 per email (16 CFR 1.98). Instantly does **not** add the unsubscribe link for you: insert both the link and the unsubscribe header in the campaign. Source: ftc.gov CAN-SPAM compliance guide | Edit the paused campaign's template, then check it in Outreach Manager's preview. The sender signature on file uses a mailbox on a third-party domain: confirm PLW controls that domain and that the postal address receives PLW's mail. |
| `requirement:unsubscribe_tested` | **Not done** (needs a mailbox, and one test send approved by the owner) | Instantly marks a lead "Unsubscribed" only through the unsubscribe link or header; that fires `lead_unsubscribed`, which Workflow 04 posts to `/suppressions/unsubscribe`. | In a separate test campaign, send one email to an address the owner controls, click unsubscribe, then check: Workflow 04 run, the row in **Suppressions**, the address on the Instantly blocklist within 15 minutes. Also check the one-click header in Gmail. |
| `requirement:reply_optout_tested` | **Built, not tested** (12-16: `POST /suppressions/reply-optout` + `n8n/06-detect-reply-optout.js`; needs the node in Workflow 06 and one test reply) | Instantly says reply opt-outs are **not** counted as Unsubscribed. Its "AI Blocklist Triggers" (Hyper Growth plan and up) blocklist replies containing phrases such as "unsubscribe; remove; stop". Whether that fires `lead_unsubscribed` is not documented. The database learns of a reply opt-out today only when someone uses **Record opt-out** (audited). | Turn on AI Blocklist Triggers. Test a "please stop" reply: if `lead_unsubscribed` fires, Workflow 04 already covers it. If not, the owner records every reply opt-out daily with **Record opt-out** (the legal limit is 10 business days). Or a reply workflow posts to a new API route (needs Workflow 06's export). |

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

1. Approve the deploy steps (database, then the two functions), then the n8n edits with Workflow 03 deactivated.
2. Connect the sending mailboxes and decide on the mailbox-policy risk.
3. Fix the campaign template (advertisement statement, postal address, unsubscribe link and header).
4. Approve one test send for the unsubscribe and reply tests.
5. Request Outscraper's Global Services Agreement.
6. Send the n8n exports of Workflows 02, 03 and 06 (02/03 to make importable files; 06 to see whether it handles replies).

Only after every requirement is verified: create a first batch of a few openings, run Workflow 03 once by hand, check the
leads in the **paused** campaign, and ask the owner before resuming anything.
