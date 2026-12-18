// n8n Code node "Authorize Batch Import" (Workflow 03, mode: Run Once for All Items). Replaces
// "Authorize Production Import": the workflow holds no review IDs. Only openings the database lists as part
// of an active, administrator-created batch, for a contact email-eligible right now, go on to the reservation.
// Input: the GET /content/approved answer (one item with `leads`) or one item per lead.
// At most 25 a run (5 until 2026-12-18; migration 20261225120000 lists up to 25 in a batch of up to 25).
// The next node must POST exactly { "review_id": "{{ $json.review_id }}" } to /import/reserve.
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const BASES = ['documented_consent', 'b2b_policy'];
const MAX_PER_RUN = 25;

const leads = $input.all().flatMap(({ json }) => (Array.isArray(json.leads) ? json.leads : [json]));
return leads
  .filter((l) =>
    l &&
    l.batch_authorized === true &&
    UUID.test(String(l.batch_id ?? '')) &&
    UUID.test(String(l.review_id ?? '')) &&
    l.email_eligible === true &&
    BASES.includes(l.eligibility_basis) &&
    l.review_status === 'approved' &&
    l.import_status === 'not_imported' &&
    l.sending_enabled === false)
  .slice(0, MAX_PER_RUN)
  .map((l) => ({ json: { review_id: l.review_id.toLowerCase(), batch_id: l.batch_id } }));
