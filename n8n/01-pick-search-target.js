// n8n Code node "Pick Search Target" (Workflow 01, mode: Run Once for All Items). Replaces the Set node
// "Search Configuration". Input: the Schedule Trigger (every hour) or the Manual Trigger.
// One run = one lead source, one US city and one home-service trade. The rotation follows the clock (the trigger's
// timestamp, else now): city = hour mod 31, trade = hour mod 11, source = hour mod 2. 31, 11 and 2 share no factor, so
// every (source, city, trade) comes up once every 682 hours (about 4 weeks) and a failed run is simply skipped.
// Barbershops and spas are never a trade here (owner, 12-17), and Normalize Businesses drops any that a search returns.
// The output keeps the fields the Outscraper search node already reads (business_type, city, state, country, limit).
// Tested by scripts/lib/outreachWorkflows.test.mjs.
// 2026-12-18 (owner: 30 approved businesses an hour, enough for 100 emails a day): "PLW - 01 - Lead Generation Loop"
// calls this workflow once per search with { loop: true, slot, max_new }. The slot then comes from the loop, which keeps
// the rotation cursor and every count in its own static data, and max_new caps this search's contact lookups to what is
// left of the loop's daily budget. Workflow 01 keeps nothing for the loop. Without { loop: true } (a manual run) nothing
// changes: one slot by the clock. Tested by scripts/lib/outreachLeadLoop.test.mjs.

// Pause a source by removing it (for example ['outscraper'] while the Instantly key lacks supersearch_enrichments:read).
const SOURCES = ['instantly_local_search', 'outscraper'];
// For a manual run of one slot, e.g. { source: 'outscraper', city: 'Tampa', industry: 'plumbers' }; null = rotation.
const OVERRIDE = null;
// Spend caps. Instantly's search is free (200 pages a day per workspace; this uses at most 24). Outscraper charges per
// search result, per contact lookup and per verification; Claude per qualification. Keep New Businesses enforces
// max_new_per_run and max_lookups_per_day (one Outscraper contact lookup and one Claude qualification each).
const LIMITS = { outscraper_results: 20, instantly_page_size: 25, max_new_per_run: 10, max_lookups_per_day: 500 };

// [city, state, state code]: large US metros with many Spanish-speaking households first (PLW's bilingual offer).
const CITIES = [
  ['Tampa', 'Florida', 'FL'], ['Houston', 'Texas', 'TX'], ['Phoenix', 'Arizona', 'AZ'], ['Miami', 'Florida', 'FL'],
  ['San Antonio', 'Texas', 'TX'], ['Los Angeles', 'California', 'CA'], ['Orlando', 'Florida', 'FL'],
  ['Dallas', 'Texas', 'TX'], ['Las Vegas', 'Nevada', 'NV'], ['San Diego', 'California', 'CA'],
  ['Jacksonville', 'Florida', 'FL'], ['Austin', 'Texas', 'TX'], ['Albuquerque', 'New Mexico', 'NM'],
  ['Denver', 'Colorado', 'CO'], ['Fort Worth', 'Texas', 'TX'], ['Tucson', 'Arizona', 'AZ'], ['Atlanta', 'Georgia', 'GA'],
  ['Charlotte', 'North Carolina', 'NC'], ['El Paso', 'Texas', 'TX'], ['Sacramento', 'California', 'CA'],
  ['Fort Lauderdale', 'Florida', 'FL'], ['Riverside', 'California', 'CA'], ['Fresno', 'California', 'CA'],
  ['Chicago', 'Illinois', 'IL'], ['Raleigh', 'North Carolina', 'NC'], ['Nashville', 'Tennessee', 'TN'],
  ['St. Petersburg', 'Florida', 'FL'], ['San Jose', 'California', 'CA'], ['Oklahoma City', 'Oklahoma', 'OK'],
  ['Corpus Christi', 'Texas', 'TX'], ['Newark', 'New Jersey', 'NJ'],
];

// PLW's ideal customer: US home-service businesses (n8n/01-qualification-prompt.md). business_type is what the
// Outscraper search node sends to Google Maps; query is the Instantly search text.
const INDUSTRIES = [
  { key: 'plumbers', business_type: 'Plumbers', query: 'plumber' },
  { key: 'hvac', business_type: 'HVAC contractors', query: 'HVAC contractor' },
  { key: 'electricians', business_type: 'Electricians', query: 'electrician' },
  { key: 'roofers', business_type: 'Roofing contractors', query: 'roofing contractor' },
  { key: 'remodelers', business_type: 'Remodeling contractors', query: 'remodeling contractor' },
  { key: 'handyman', business_type: 'Handyman services', query: 'handyman' },
  { key: 'painters', business_type: 'House painters', query: 'house painter' },
  { key: 'landscapers', business_type: 'Landscapers', query: 'landscaper' },
  { key: 'pest_control', business_type: 'Pest control services', query: 'pest control' },
  { key: 'garage_doors', business_type: 'Garage door repair services', query: 'garage door repair' },
  { key: 'flooring', business_type: 'Flooring contractors', query: 'flooring contractor' },
];

const EXCLUDED = /barber|\bspas?\b|medspa/i; // never a trade (owner, 12-17)
if (INDUSTRIES.some((i) => EXCLUDED.test(`${i.key} ${i.business_type} ${i.query}`))) {
  throw new Error('Pick Search Target: a barbershop or spa trade is in INDUSTRIES; remove it.');
}
if (SOURCES.length === 0 || SOURCES.some((s) => !['instantly_local_search', 'outscraper'].includes(s))) {
  throw new Error('Pick Search Target: SOURCES must name instantly_local_search and/or outscraper.');
}

const input = $input.first()?.json ?? {};
const stamp = Date.parse(input.timestamp ?? '');
const runAt = new Date(Number.isFinite(stamp) ? stamp : Date.now());
const hour = Math.floor(runAt.getTime() / 3600000);

// The rotation slot: the clock, or in a loop call the slot the loop sends.
const loop = input.loop === true;
if (loop && (!Number.isInteger(input.slot) || input.slot < 0)) {
  throw new Error('Pick Search Target: a loop call needs a whole-number slot.');
}
const slot = loop ? input.slot : hour;
const limits = { ...LIMITS };
if (loop && Number.isInteger(input.max_new)) {
  limits.max_new_per_run = Math.max(0, Math.min(LIMITS.max_new_per_run, input.max_new));
}

let source = SOURCES[slot % SOURCES.length];
let [city, state, stateCode] = CITIES[slot % CITIES.length];
let industry = INDUSTRIES[slot % INDUSTRIES.length];
if (OVERRIDE) {
  const c = CITIES.find(([name]) => name.toLowerCase() === String(OVERRIDE.city ?? city).toLowerCase());
  const i = INDUSTRIES.find((x) => x.key === (OVERRIDE.industry ?? industry.key));
  if (!c || !i || (OVERRIDE.source && !SOURCES.includes(OVERRIDE.source))) {
    throw new Error('Pick Search Target: OVERRIDE names an unknown city, industry or source.');
  }
  [city, state, stateCode] = c;
  industry = i;
  source = OVERRIDE.source ?? source;
}

return [{
  json: {
    loop,
    source,
    business_type: industry.business_type,
    city,
    state,
    state_code: stateCode,
    country: 'USA',
    limit: LIMITS.outscraper_results,
    industry: industry.key,
    instantly_query: industry.query,
    rotation_hour: slot,
    run_at: runAt.toISOString(),
    limits,
  },
}];
