// n8n Code node "Keep New Businesses" (Workflow 01, mode: Run Once for All Items), after "Check Existing Leads".
// Output: the businesses of this run that are not stored yet, at most limits.max_new_per_run, and no more than the
// day's budget (limits.max_lookups_per_day, counted per UTC day in the workflow's static data, which n8n keeps for
// scheduled runs). Each one costs one Outscraper contact lookup, its verifications and one Claude qualification.
// Connect "Fetch Business Contacts" (Outscraper) to this node, and Merge Lead Data reads it by this name.
// Dropped before any spend: already stored (place ID, or website domain, found by either source); no website, or only
// a shared host such as facebook.com (an emailable address must be on the business's own domain).
// A failed duplicate check stops the run: nothing is looked up twice by mistake.
const SHARED_HOSTS = new Set([
  'facebook.com', 'm.facebook.com', 'fb.com', 'instagram.com', 'linkedin.com', 'twitter.com', 'x.com', 'tiktok.com',
  'youtube.com', 'yelp.com', 'm.yelp.com', 'google.com', 'maps.google.com', 'sites.google.com', 'business.google.com',
  'g.page', 'goo.gl', 'business.site', 'linktr.ee', 'nextdoor.com', 'angi.com', 'angieslist.com', 'homeadvisor.com',
  'thumbtack.com', 'bbb.org', 'houzz.com', 'porch.com', 'yellowpages.com', 'mapquest.com', 'wixsite.com',
  'square.site', 'godaddysites.com', 'weebly.com', 'wordpress.com', 'squarespace.com', 'myshopify.com', 'carrd.co',
]);

const check = $input.first()?.json ?? {};
if (check.status !== 'success' || !Array.isArray(check.existing_place_ids)) {
  throw new Error('Duplicate check failed (POST /leads/check); nothing was looked up.');
}
const knownPlaces = new Set(check.existing_place_ids);
const knownDomains = new Set((Array.isArray(check.existing_domains) ? check.existing_domains : []).map((d) => String(d).toLowerCase()));

let target = null;
try {
  target = $('Pick Search Target').first().json;
} catch {
  target = null; // a manual run without the picker
}
const limits = { max_new_per_run: 10, max_lookups_per_day: 120, ...(target?.limits ?? {}) };

const budget = typeof $getWorkflowStaticData === 'function' ? $getWorkflowStaticData('global') : {};
const today = new Date().toISOString().slice(0, 10);
if (budget.lookup_day !== today) {
  budget.lookup_day = today;
  budget.lookups = 0;
}
const allowed = Math.max(0, Math.min(limits.max_new_per_run, limits.max_lookups_per_day - (budget.lookups || 0)));

const fresh = $('Normalize Businesses').all()
  .map(({ json }) => json)
  .filter((b) => !knownPlaces.has(b.google_place_id))
  .filter((b) => b.domain && !SHARED_HOSTS.has(b.domain) && !knownDomains.has(b.domain.toLowerCase()));

// Instantly knows an email for the business first, then the most reviewed; ties keep the search order.
const ranked = fresh
  .map((b, i) => ({ b, i }))
  .sort((x, y) => (Number(y.b.discovery?.has_email === true) - Number(x.b.discovery?.has_email === true))
    || ((y.b.review_count ?? 0) - (x.b.review_count ?? 0)) || (x.i - y.i))
  .map(({ b }) => b)
  .slice(0, allowed);

budget.lookups = (budget.lookups || 0) + ranked.length;

const search = target
  ? { industry: target.industry, city: target.city, state: target.state_code, rotation_hour: target.rotation_hour }
  : null;
return ranked.map((b) => ({ json: { ...b, discovery: { ...(b.discovery ?? { source: b.source }), search } } }));
