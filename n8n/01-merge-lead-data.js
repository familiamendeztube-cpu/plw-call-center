// n8n Code node "Merge Lead Data" (Workflow 01, mode: Run Once for All Items).
// From the Dec 9 export; B2B change: an address with no reported source keeps source null (was "outscraper").
// The database treats a missing source as unknown, which can never be allowed.
const businesses = $('Normalize Businesses')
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

  const contacts = (discovery.emails || [])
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

      const eligible =
        v.status === "RECEIVING" &&
        ["smtp validated", "verified"]
          .includes(details.trim().toLowerCase());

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
