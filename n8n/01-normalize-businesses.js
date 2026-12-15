// n8n Code node "Normalize Businesses" (Workflow 01, mode: Run Once for All Items).
// From the Dec 9 export; B2B change: a missing country_code stays null instead of defaulting to US.
// Tested by scripts/lib/outreachWorkflows.test.mjs.
const seen = new Set();

return $input.all()
  .flatMap(item => (item.json.data || []).flat())
  .filter(b => {
    if (!b.place_id || !b.name) return false;
    if (b.business_status !== 'OPERATIONAL') return false;
    if (seen.has(b.place_id)) return false;

    seen.add(b.place_id);
    return true;
  })
  .map(b => {
    const website = b.website || null;

    const domain = website
      ? website
          .replace(/^https?:\/\//i, '')
          .split(/[/?#]/)[0]
          .replace(/^www\./i, '')
          .toLowerCase()
      : null;

    return {
      json: {
        google_place_id: b.place_id,
        business_name: b.name,
        business_category: b.category || b.type,
        website,
        domain,
        phone: b.phone || null,
        address: b.address || null,
        city: b.city || null,
        state: b.state || null,
        country: b.country_code || null, // unknown is not the US (B2B rules fail closed)
        rating: b.rating ?? null,
        review_count: b.reviews ?? null,
        has_online_booking: b.booking_appointment_link
          ? true : null,
        working_hours: b.working_hours || {},
        service_options: b.about?.["Service options"] || {},
        source: "outscraper"
      }
    };
  });
