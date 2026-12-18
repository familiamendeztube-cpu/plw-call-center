// n8n Code node "Build Instantly Search" (Workflow 01, Instantly branch, mode: Run Once for All Items).
// Input: HTTP Request "Instantly City Lookup", GET https://api.instantly.ai/api/v2/local-business-search/places
// with query q = {{ $json.city }}, {{ $json.state_code }} (Instantly's own city list; free).
// Output: one item whose `request` is the body of HTTP Request "Instantly Local Search", POST
// https://api.instantly.ai/api/v2/local-business-search/search (free, at most 200 pages a day per workspace).
// Search only: this workflow never calls /local-business-search/convert, which costs 2 credits per lead and writes
// leads into the Instantly workspace before qualification and batch authorization. Emails come from the existing
// Outscraper contact lookup and verification, as for every other lead.
// No exact US match for the city is an error (the run stops and Workflow 08 alerts) rather than a search elsewhere.
const target = $('Pick Search Target').first().json;
const norm = (v) => String(v ?? '').trim().toLowerCase();
// "St. Petersburg" = "Saint Petersburg", "Ft. Lauderdale" = "Fort Lauderdale"; punctuation and spaces ignored.
const cityKey = (v) => norm(v).replace(/\bst\.?\s+/g, 'saint ').replace(/\bft\.?\s+/g, 'fort ').replace(/[^a-z]/g, '');
const US = ['us', 'usa', 'united states', 'united states of america'];

const places = $input.all().flatMap(({ json }) => (Array.isArray(json.items) ? json.items : []));
const place = places.find((p) =>
  p && US.includes(norm(p.country)) && cityKey(p.city) === cityKey(target.city)
  && [norm(target.state_code), norm(target.state)].includes(norm(p.state)));
if (!place) {
  throw new Error(`Instantly has no US city match for ${target.city}, ${target.state_code}; nothing was searched.`);
}

const location = Object.fromEntries(['label', 'city', 'state', 'country', 'lat', 'long']
  .filter((k) => place[k] !== undefined && place[k] !== null)
  .map((k) => [k, place[k]]));

return [{
  json: {
    ...target,
    request: {
      filters: {
        query: target.instantly_query,
        location,
        max_locations: 5, // small and mid-size companies; national chains are a poor fit
      },
      page_size: target.limits?.instantly_page_size ?? 25,
    },
  },
}];
