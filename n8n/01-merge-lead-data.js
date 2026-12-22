// n8n Code node "Merge Lead Data" (Workflow 01, mode: Run Once for All Items).
// From the Dec 9 export; B2B change: an address with no reported source keeps source null (was "outscraper").
// 2026-12-17: addresses found on Facebook are not eligible_for_review (see below).
// 2026-12-17 (hourly, two sources): reads "Keep New Businesses", the businesses not stored yet, so a business
// already stored is never looked up or qualified again. Their `source` and `discovery` pass through to POST /leads.
// 2026-12-18 (wider email rule, migration 20261223120000): eligible_for_review follows the database's
// email_outreach.contact_mail_route: an address on the business's own domain that the verifier says is RECEIVING
// (any detail: SMTP validated, Verified, Catch All, Role...), or a free-mail address (Gmail, AOL...) found on a page
// of the business's own website, unless the verifier answered INVALID. Never an address found on Facebook.
// 2026-12-22 (no catch-all, migration 20261226120000): an own-domain address whose verifier detail says catch-all is
// not eligible: 5 of the 16 catch-all addresses emailed bounced and Instantly paused the campaign.
// 2026-12-18: at most 100 addresses per business (POST /leads refuses more as "Invalid lead", which stopped the whole
// run at 19:05 on a franchise with 113). Kept: every address eligible_for_review first, then the others in order.
const MAX_CONTACTS = 100;
const FREE_MAIL = new Set([
  'gmail.com', 'googlemail.com', 'yahoo.com', 'ymail.com', 'rocketmail.com', 'aol.com', 'outlook.com',
  'hotmail.com', 'live.com', 'msn.com', 'icloud.com', 'me.com', 'mac.com', 'att.net', 'sbcglobal.net',
  'bellsouth.net', 'comcast.net', 'verizon.net', 'cox.net', 'charter.net', 'earthlink.net', 'protonmail.com',
  'proton.me', 'zoho.com', 'gmx.com', 'mail.com'
]);

// Same as email_outreach.contact_source_class(...) = 'business_website': a URL whose host, without "www.", is the
// business's domain.
function onBusinessWebsite(source, domain) {
  const m = /^[A-Za-z]+:\/\/([^/?#:@]+)/.exec(String(source || '').trim());
  return Boolean(m && domain && m[1].toLowerCase().replace(/^www\./, '') === String(domain).trim().toLowerCase());
}

function mailRoute(email, status, details, source, domain) {
  const host = String(email).split('@')[1] || '';
  const s = String(status || '').trim().toUpperCase();
  if (!email || !domain || s === 'INVALID') return null;
  if (host === String(domain).trim().toLowerCase()) {
    return s === 'RECEIVING' && !/catch[^a-z]*all/i.test(String(details || '')) ? 'business_domain' : null;
  }
  if (FREE_MAIL.has(host) && onBusinessWebsite(source, domain)) return 'website_free_mail';
  return null;
}
const businesses = $('Keep New Businesses')
  .all().map(i => i.json);

const discoveries = $('Fetch Business Contacts')
  .all().flatMap(i => (i.json.data || []).flat());

const results = $input.all()
  .flatMap(i => (i.json.data || []).flat());

const verification = new Map(
  results.map(r => [
    String(r.query).trim().toLowerCase(),
    r
  ])
);

return businesses.map(b => {
  const discovery = discoveries.find(
    d => String(d.query).trim().toLowerCase() === b.domain
  ) || {};

  const seen = new Set();

  const found = (discovery.emails || [])
    .filter(c => {
      const email = String(c.value || "")
        .trim().toLowerCase();

      if (!email || seen.has(email)) return false;

      seen.add(email);
      return true;
    })
    .map(c => {
      const email = c.value.trim().toLowerCase();
      const v = verification.get(email) || {};
      const details = v.status_details || "";

      // Provider restriction: Meta's terms forbid automated collection from Facebook without its written
      // permission, so an address Outscraper found there ("fb") is never offered for selection and can never
      // become the primary (emailed) contact. Since 2026-12-17 the database no longer checks sources itself.
      const fromFacebook = /^fb$|facebook\.com/i.test(String(c.source || "").trim());

      const eligible =
        !fromFacebook &&
        mailRoute(email, v.status, details, c.source, b.domain) !== null;

      return {
        email,
        full_name: c.full_name || null,
        job_title: c.title || null,
        source: c.source || null, // where the address was found; null when Outscraper did not say
        verification_status: v.status || "UNKNOWN",
        verification_details: details,
        eligible_for_review: eligible
      };
    });
  const contacts = found.length <= MAX_CONTACTS ? found
    : [...found.filter(c => c.eligible_for_review), ...found.filter(c => !c.eligible_for_review)].slice(0, MAX_CONTACTS);

  return {
    json: {
      ...b,
      company_details: discovery.details || {},
      site_data: discovery.site_data || {},
      socials: discovery.socials || {},
      contacts,
      total_emails: contacts.length,
      verified_emails: contacts.filter(
        c => c.eligible_for_review
      ).length,
      approved_for_outreach: false,
      status: "pending_qualification"
    }
  };
});
