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
  return {
    json: {
      review_id: v.review_id.toLowerCase(),
      reservation_id: v.reservation_id.toLowerCase(),
      email: v.email.trim().toLowerCase(),
      instantly_request: {
        campaign: CAMPAIGN_ID,
        email: v.email.trim().toLowerCase(),
        company_name: v.business_name,
        website: v.domain,
        custom_variables: { plw_review_id: v.review_id.toLowerCase(), personalizedOpening: v.personalizedOpening },
        skip_if_in_workspace: true,
        skip_if_in_campaign: true,
        verify_leads_on_import: true,
      },
    },
  };
});
