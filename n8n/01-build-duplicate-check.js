// n8n Code node "Build Duplicate Check" (Workflow 01, mode: Run Once for All Items), after Normalize Businesses.
// Output: one item, the body of HTTP Request "Check Existing Leads": POST plw-outreach-api /leads/check with
// JSON body {{ JSON.stringify($json) }} and the usual X-PLW-Outreach-Token. The answer lists the place IDs and
// website domains already stored, from either source, so Keep New Businesses drops them before any credit is spent.
// No businesses: no item, and the run ends here.
const PLACE_ID = /^[A-Za-z0-9_-]{1,256}$/;
const DOMAIN = /^(?=.{1,253}$)[A-Za-z0-9-]+(\.[A-Za-z0-9-]+)+$/;

const businesses = $input.all().map(({ json }) => json);
const placeIds = [...new Set(businesses.map((b) => String(b.google_place_id ?? '')).filter((id) => PLACE_ID.test(id)))].slice(0, 100);
const domains = [...new Set(businesses.map((b) => String(b.domain ?? '').toLowerCase()).filter((d) => DOMAIN.test(d)))].slice(0, 100);

return placeIds.length === 0 ? [] : [{ json: { place_ids: placeIds, domains } }];
