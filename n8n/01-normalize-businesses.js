// n8n Code node "Normalize Businesses" (Workflow 01, mode: Run Once for All Items).
// Input: either search answer, whichever branch ran (connect both to this node):
//   Outscraper Google Maps search: items with `data` (arrays of places), as in the Dec 9 export;
//   Instantly Local Search (POST /api/v2/local-business-search/search): one item with `items`.
// Output: one item per business, the same fields for both sources, `source` saying which one found it
// ('outscraper' or 'instantly_local_search', stored as is since migration 20261221120000) and `discovery`.
// Dropped: no place ID or name, closed (Outscraper says so; Instantly gives no status), a repeat within this run
// (same place ID, or same website domain unless it is a shared host), and barbershops and spas (owner, 12-17).
// B2B rule kept from 12-16: a missing country stays null (an unknown country is not the US).
// Tested by scripts/lib/outreachWorkflows.test.mjs.

// The same rules as email_outreach.is_excluded_business and is_shared_web_host (migration 20261221120000).
const isExcluded = (category, name) => {
  const c = String(category ?? '');
  const n = String(name ?? '');
  return /\bbarber/i.test(c)
    || /\bbarber\s*shops?\b|\bbarber[ií]a|\bbarbers\b/i.test(n)
    || (/\b(spas?|medspa)\b/i.test(c) && !/\b(pools?|hot\s+tubs?|jacuzzis?|swimming)\b/i.test(c))
    || /\b(day|med|medical|massage)\s*spa\b|\bmedspa\b/i.test(n);
};
const SHARED_HOSTS = new Set([
  'facebook.com', 'm.facebook.com', 'fb.com', 'instagram.com', 'linkedin.com', 'twitter.com', 'x.com', 'tiktok.com',
  'youtube.com', 'yelp.com', 'm.yelp.com', 'google.com', 'maps.google.com', 'sites.google.com', 'business.google.com',
  'g.page', 'goo.gl', 'business.site', 'linktr.ee', 'nextdoor.com', 'angi.com', 'angieslist.com', 'homeadvisor.com',
  'thumbtack.com', 'bbb.org', 'houzz.com', 'porch.com', 'yellowpages.com', 'mapquest.com', 'wixsite.com',
  'square.site', 'godaddysites.com', 'weebly.com', 'wordpress.com', 'squarespace.com', 'myshopify.com', 'carrd.co',
]);

const domainOf = (website, domain) => {
  const raw = String(domain || website || '').trim();
  if (!raw) return null;
  const host = raw
    .replace(/^https?:\/\//i, '')
    .split(/[/?#]/)[0]
    .replace(/:\d+$/, '')
    .replace(/^www\./i, '')
    .toLowerCase();
  return host || null;
};
// Instantly may name the country; only the US spellings become 'US'. Anything else is kept as given (not eligible).
const countryOf = (value) => {
  const v = String(value ?? '').trim();
  if (!v) return null;
  if (/^(us|usa|united states( of america)?)$/i.test(v)) return 'US';
  return /^[a-z]{2}$/i.test(v) ? v.toUpperCase() : v;
};

const fromOutscraper = (b) => {
  if (b.business_status !== 'OPERATIONAL') return null;
  const website = b.website || null;
  return {
    google_place_id: b.place_id,
    business_name: b.name,
    business_category: b.category || b.type,
    website,
    domain: domainOf(website, null),
    phone: b.phone || null,
    address: b.address || null,
    city: b.city || null,
    state: b.state || null,
    country: b.country_code || null, // unknown is not the US (B2B rules fail closed)
    rating: b.rating ?? null,
    review_count: b.reviews ?? null,
    has_online_booking: b.booking_appointment_link ? true : null,
    working_hours: b.working_hours || {},
    service_options: b.about?.['Service options'] || {},
    source: 'outscraper',
    discovery: { source: 'outscraper' },
  };
};

// Instantly's search gives no phone, hours, booking or business status: those stay empty, never guessed.
const fromInstantly = (b) => {
  const website = b.website || null;
  return {
    google_place_id: b.place_id,
    business_name: b.name,
    business_category: b.category || null,
    website,
    domain: domainOf(website, b.domain),
    phone: null,
    address: b.address || null,
    city: b.city || null,
    state: b.state || null,
    country: countryOf(b.country),
    rating: b.rating ?? null,
    review_count: b.reviews ?? null,
    has_online_booking: null,
    working_hours: {},
    service_options: {},
    source: 'instantly_local_search',
    discovery: {
      source: 'instantly_local_search',
      instantly_business_id: b.id == null ? null : String(b.id).slice(0, 100),
      locations: Number.isInteger(b.locations) ? b.locations : null,
      has_email: b.has_email === true,
    },
  };
};

const places = new Set();
const domains = new Set();

return $input.all()
  .flatMap(({ json }) => [
    ...(Array.isArray(json.data) ? json.data.flat() : []).map((b) => b && fromOutscraper(b)),
    ...(Array.isArray(json.items) ? json.items : []).map((b) => b && fromInstantly(b)),
  ])
  .filter((b) => {
    if (!b || !b.google_place_id || !b.business_name) return false;
    if (isExcluded(b.business_category, b.business_name)) return false;
    if (places.has(b.google_place_id)) return false;
    if (b.domain && !SHARED_HOSTS.has(b.domain) && domains.has(b.domain)) return false;
    places.add(b.google_place_id);
    if (b.domain) domains.add(b.domain);
    return true;
  })
  .map((b) => ({ json: b }));
