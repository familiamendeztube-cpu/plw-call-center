// n8n Code node "Build Instantly Lead" (Workflow 03, mode: Run Once for All Items), on the true branch of the IF node
// after Confirm Final Check (n8n/03-confirm-final-check.js).
// Output: `instantly_request` is the JSON body of HTTP Request "Create Instantly Lead", POST
// https://api.instantly.ai/api/v2/leads (the existing Instantly credential, scope leads:create). Body:
// {{ JSON.stringify($json.instantly_request) }}. Settings of that node: Retry On Fail OFF (a retry after a timeout could
// create the lead twice), On Error "Continue (using regular output)" so Build Import Result records every outcome.
// The lead goes into the production campaign only, with the two custom variables reconciliation checks
// (plw_review_id, personalizedOpening). skip_if_in_workspace / skip_if_in_campaign: an address already anywhere in the
// workspace is not added again (the answer then does not confirm this lead, and the review waits for reconciliation).
// verify_leads_on_import is on (owner decision 2026-12-22): Instantly checks the address again as it is imported
// (0.25 Instantly credits a lead) and does not send to one it finds invalid. Our verifier let through enough bad
// addresses that 18 of the first ~255 leads bounced (about 7%).
// Adding a lead never starts sending: the campaign's own state decides that, and nothing here changes it.
// 2026-12-30 (owner): `tradeLine`, a paragraph matched to the business's trade, follows the opening in the Instantly
// template ({{tradeLine}}, instantly/step-1-initial.html). Each line was written once and approved by the owner; it is
// picked from the Google category that GET /content/approved lists for the review (`business_category` in the
// answer of "Get Batch Openings", matched by review_id). The first pattern that matches wins, so the specific trades
// come before remodeling/construction (general contractors, builders, remodelers). Any other trade, such as fence or
// concrete work, and an unknown or missing category get the general line. Claude writes none of this: the opening stays the only text written for each business.
const TRADE_LINES = [
  ['garage_doors', /garage\s*door/i,
    "What happens when someone's garage door is stuck shut and you're on another job? They call the next company on Google."],
  ['pest_control', /\bpest|extermin|termite/i,
    "What happens when someone finds termites and calls while you're on a service call? They want help now, so they call the next company."],
  ['roofing', /roof/i,
    "What happens when you're up on a roof and a homeowner calls about a full replacement? It goes to voicemail, and they call the next roofer."],
  ['plumbing', /plumb|drain|sewer|water\s*heater/i,
    "What happens when you're under a sink and someone calls with a burst pipe? They won't wait for a callback. They call the next plumber."],
  ['hvac', /hvac|heating|air\s*condition|cooling|furnace|ventilation/i,
    'What happens when your techs are all out on jobs and someone calls because their AC just died? That job goes to whoever answers first.'],
  ['electrical', /electric/i,
    "What happens when you're in the middle of a panel upgrade and a new customer calls about a big install? You can't stop to answer, and they don't leave messages."],
  ['landscaping', /landscap|lawn|gardener|tree\s*service|irrigation/i,
    'What happens when your crew is running mowers and a new customer calls about weekly service? Nobody hears the phone, and they call someone else.'],
  ['painting', /paint/i,
    "What happens when you're on a ladder and a homeowner calls for a quote on a full exterior? It ends up in voicemail, and so does the job."],
  ['flooring', /floor|carpet|hardwood|\btile/i,
    "What happens when you're installing a floor and a homeowner calls about a whole-house job? They may not wait for a callback."],
  ['handyman', /handy\s*man|home\s*repair/i,
    "What happens when you're on a job and three new customers call? Most people looking for a handyman just call the next number."],
  ['remodeling', /remodel|renovat|construct|builder|kitchen|bathroom|cabinet|drywall|general\s*contractor/i,
    "What happens when you're on a job site and someone calls about a full kitchen remodel? If it goes to voicemail, that project goes to another contractor."],
];
const GENERAL_LINE = "What happens when you're busy with a customer and a new one calls for a quote? It goes to voicemail, and they call the next business.";
const tradeOf = (category) => {
  const c = String(category ?? '');
  const hit = c ? TRADE_LINES.find(([, pattern]) => pattern.test(c)) : null;
  return hit ? { trade: hit[0], line: hit[2] } : { trade: 'general', line: GENERAL_LINE };
};
// review_id → business_category from "Get Batch Openings" (one item with `leads`). Missing node or field: general line.
const categories = new Map();
try {
  for (const { json } of $('Get Batch Openings').all()) {
    for (const l of (Array.isArray(json?.leads) ? json.leads : [json])) {
      if (l && typeof l.review_id === 'string') categories.set(l.review_id.toLowerCase(), l.business_category ?? null);
    }
  }
} catch {
  // Not available (for example a test that runs this node alone): every lead gets the general line.
}

const CAMPAIGN_ID = '3ca4788a-d636-477d-af93-c67ae4425700';
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const EMAIL = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

return $input.all().map(({ json: v }) => {
  const ok = v.proceed === true && v.status === 'validated' && v.final_eligibility_validated === true && v.batch_authorized === true
    && v.campaign_id === CAMPAIGN_ID && UUID.test(String(v.review_id ?? '')) && UUID.test(String(v.reservation_id ?? ''))
    && typeof v.email === 'string' && EMAIL.test(v.email) && typeof v.personalizedOpening === 'string'
    && v.personalizedOpening.trim() !== '' && v.sending_enabled === false;
  if (!ok) {
    // Only a validated item may reach Instantly. The reservation stays open and shows in Imports → Needs reconciliation.
    throw new Error(`Build Instantly Lead received an item that did not pass the final check (review ${String(v.review_id).slice(0, 36)}); nothing sent.`);
  }
  const { trade, line } = tradeOf(categories.get(v.review_id.toLowerCase()));
  return {
    json: {
      review_id: v.review_id.toLowerCase(),
      trade,
      reservation_id: v.reservation_id.toLowerCase(),
      email: v.email.trim().toLowerCase(),
      instantly_request: {
        campaign: CAMPAIGN_ID,
        email: v.email.trim().toLowerCase(),
        company_name: v.business_name,
        website: v.domain,
        custom_variables: { plw_review_id: v.review_id.toLowerCase(), personalizedOpening: v.personalizedOpening, tradeLine: line },
        skip_if_in_workspace: true,
        skip_if_in_campaign: true,
        verify_leads_on_import: true,
      },
    },
  };
});
