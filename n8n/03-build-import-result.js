// n8n Code node "Build Import Result" (Workflow 03, mode: Run Once for All Items), after "Create Instantly Lead",
// paired by position with "Build Instantly Lead". Output: `result`, the body of POST /import/result
// (JSON body {{ JSON.stringify($json.result) }}), for every lead the workflow tried to create.
// imported only when Instantly's answer confirms exactly this lead: a lead UUID, the same email, the production
// campaign, and (when Instantly returns it) the same plw_review_id. Anything else (an HTTP error, a timeout, a skipped
// duplicate, a different campaign) is import_failed with the reason: the review then waits in Outreach Manager →
// Imports → Needs reconciliation, where an administrator checks Instantly. Nothing is retried or imported twice.
const CAMPAIGN_ID = '3ca4788a-d636-477d-af93-c67ae4425700';
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

const reasonOf = (lead) => {
  const e = lead?.error;
  if (e) {
    const code = e.httpCode ?? e.statusCode ?? e.status ?? lead.statusCode;
    const message = typeof e === 'string' ? e : (e.message ?? e.description ?? 'request failed');
    return `Instantly did not create the lead${code ? ` (HTTP ${code})` : ''}: ${String(message).replace(/\s+/g, ' ').slice(0, 200)}`;
  }
  if (!UUID.test(String(lead?.id ?? ''))) return 'Instantly answered without a lead ID (possibly skipped as already in the workspace).';
  if (lead.campaign !== CAMPAIGN_ID) return 'Instantly answered with a lead outside the production campaign (possibly an existing lead).';
  return 'Instantly answered with a different lead (email or plw_review_id does not match).';
};

return $input.all().map((item, index) => {
  const sent = $('Build Instantly Lead').itemMatching(index).json;
  const lead = item.json ?? {};
  const payloadReview = lead.payload?.plw_review_id;
  const confirmed = !lead.error && UUID.test(String(lead.id ?? '')) && lead.campaign === CAMPAIGN_ID
    && String(lead.email ?? '').trim().toLowerCase() === sent.email
    && (payloadReview === undefined || payloadReview === null || String(payloadReview).toLowerCase() === sent.review_id);
  return {
    json: {
      review_id: sent.review_id,
      reservation_id: sent.reservation_id,
      imported: confirmed,
      result: {
        review_id: sent.review_id,
        reservation_id: sent.reservation_id,
        outcome: confirmed ? 'imported' : 'import_failed',
        instantly_lead_id: confirmed ? String(lead.id).toLowerCase() : null,
        error: confirmed ? null : reasonOf(lead).slice(0, 1000),
      },
    },
    pairedItem: { item: index },
  };
});
