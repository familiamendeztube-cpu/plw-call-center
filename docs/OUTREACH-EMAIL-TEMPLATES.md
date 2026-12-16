# Outreach email templates (Instantly)

The two emails of the campaign **PLW - USA - B2B Outreach** (`3ca4788a-d636-477d-af93-c67ae4425700`):

| Step | Source | Subject |
|---|---|---|
| 1, initial | `instantly/step-1-initial.html` | `Quick question about {{companyName}}` (unchanged) |
| 2, follow-up | `instantly/step-2-follow-up.html` | leave the existing subject and delay as they are |

Instantly holds the live copy. Outreach Manager's preview reads it back from Instantly (read-only key), so after you paste
the templates, the preview shows what Instantly will send, not this file.

## What is in them

- **Variables**, all confirmed in Instantly's help center: `{{companyName}}` (the lead's Company Name), `{{personalizedOpening}}`
  (Workflow 03's custom variable), `{{sendingAccountFirstName}}` and `{{sendingAccountName}}` (system variables from the
  sending account's *Sender Name*). No `{{firstName}}`: many leads have none, and Instantly documents no default value.
- **Logo**: `https://professionallatinoworkers.com/plw-logo.png`, the official PLW logo on PLW's public site (430×388 PNG,
  white background built in, so it stays readable in dark mode). Keep that file at that address: every sent email loads it.
- **Footer**: "This email is an advertisement from Professional Latino Workers (PLW), 6725 Sunset Blvd, Los Angeles, CA
  90028", Instantly's unsubscribe link (inserted by you, see step 3 below) and "or reply “unsubscribe”", which Workflow 07
  turns into a suppression (tested in `scripts/lib/outreachWorkflows.test.mjs`).
- **Call to action by reply**, not a button. A reply in the thread stops the follow-up (stop on reply), reaches Workflow 07
  and lands in the Funnel tab for Alejandro's callback. A link or a mail-to button would start a new email that Instantly
  may not link to the lead, so the follow-up could still go out.
- **Email-safe HTML**: tables and inline styles only, 600px wide, Arial, one image, about 6 KB each. Gmail clips messages
  over about 102 KB and hides the rest, footer and unsubscribe link included. Never paste
  `PLW_Olivia_Garcia_English_Signature.html`: it embeds the logo as an 83 KB `data:` image, which Gmail also blocks.
- **Plain text**: Instantly does not say whether it adds a plain-text part to HTML emails. If *text-only* is turned on, Instantly
  removes the HTML (no logo or layout; links show as addresses). The preview's **Plain text** tab shows about that.
- **Claims**: only the services PLW confirmed (24/7 bilingual AI receptionist in English and Spanish, call answering,
  appointment scheduling, a website included at no additional cost, two promotional videos per week). No prices, discounts or
  guarantees (tested).

## Install in Instantly (owner; the campaign stays paused)

1. Instantly → Campaigns → **PLW - USA - B2B Outreach** → **Sequences**. Check that the campaign shows **Paused**. Do not
   click Resume at any point.
2. **Step 1**: leave the subject as `Quick question about {{companyName}}`. In the body, click the code view button (`<>`),
   select everything, delete it, and paste the whole of `instantly/step-1-initial.html`. Switch back to the normal view.
   Do not click *Clean HTML*.
3. In the footer, select the text `[INSERT UNSUBSCRIBE LINK]`, delete it, and with the cursor in its place click **Insert
   unsubscribe link** in the bottom toolbar. Change the link text to `unsubscribe here`.
4. **Step 2**: do not change its subject field or its delay. Replace the body the same way with
   `instantly/step-2-follow-up.html`, and insert the unsubscribe link the same way. (An empty follow-up subject keeps the
   email in the same thread.)
5. Save.
6. Campaign **Options** (Settings → Advanced settings / Sending rules):
   - Stop sending emails on reply: **on**
   - Stop campaign for company on reply: **on** (recommended)
   - Insert unsubscribe link header: **on**
   - Send emails as text-only: **off**; Send first email as text-only: **off** (otherwise the design is removed)
   - Open tracking: **off**, Link tracking: **off** (recommended for cold email: no tracking pixel, no rewritten links)
   - Disable BounceProtect: **not ticked**; Allow risky emails: **off**
   - Daily limit: **5** (pilot plan, OUTREACH-PRODUCTION-READINESS.md section 7)
7. Instantly → **Blocklist** → **AI Blocklist Triggers**: turn on *automatically add unsubscribed leads to the blocklist*.
   (Workflow 04 also syncs Suppressions to the blocklist every 15 minutes.)
8. Outreach Manager → **Content** → open a review → **Show preview**. Check **Initial email** and **Follow-up 1**, Desktop and
   Mobile, and the **Campaign settings** list: nothing may say *Fix before sending* except "A sending account is connected"
   until the mailbox exists.

**Test email**: Outreach Manager has no send button (its Instantly key is read-only and this system never sends). Instantly's
own preview can send a test to an owner-controlled inbox. Its unsubscribe link does not work in test emails (Instantly help
center), so the real unsubscribe test stays test B in OUTREACH-PRODUCTION-READINESS.md section 7.

## What the preview shows

- Every step, each variant's subject and body, **Email** (the real HTML) or **Plain text**, at **Desktop** (600px email) or
  **Mobile** (375px) width. The frame grows to the whole email, footer included.
- Values: for an imported lead, the variables Instantly holds for it, so a field Workflow 03 did not map shows as missing;
  before import, this lead's data as Workflow 03 maps it. Sender variables are marked as filled by Instantly; anything else
  without a value is marked in red.
- **Campaign settings**: status, sending accounts, daily limit, stop on reply, stop for company, unsubscribe header and link,
  text-only, BounceProtect, risky contacts, size and embedded images, open and link tracking.
- Safety: Instantly's HTML is cleaned to layout tags in the browser (`src/features/outreach/emailHtml.ts`), shown in a frame
  that runs no script, submits no form and opens no link, with its own policy allowing images only from
  professionallatinoworkers.com. Business names and openings are escaped by the server before they enter the HTML.

## Not verified from this repo

- The live template text (only through the deployed preview, or in Instantly).
- The exact HTML of Instantly's inserted unsubscribe link (undocumented). The check accepts a link whose text or address
  contains "unsub", or a variable containing "unsub".
- Whether a step's *delay* counts before or after that step (Instantly's API docs don't say). The preview shows the raw setting.
- Rendering in real mail clients (Gmail web and app, Outlook desktop and web, Apple Mail). Checked in Chromium at both widths
  and with a simulated full dark-mode inversion; a real-client check needs Instantly's test send to owner inboxes.
- Whether Workflow 03 sets the lead's Company Name. The preview of the imported internal test lead shows it after deploy.
