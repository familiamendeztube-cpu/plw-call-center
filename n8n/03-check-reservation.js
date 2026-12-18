// n8n Code node "Check Reservation" (Workflow 03, mode: Run Once for All Items), after POST /import/reserve.
// Output: one item per opening the database reserved for this run, exactly { review_id, reservation_id }, the body of
// POST /import/validate (JSON body {{ JSON.stringify($json) }}). Anything not reserved (another run holds it, the batch
// was revoked or expired, the contact is no longer eligible) is dropped: nothing was reserved, so nothing is recorded.
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

return $input.all()
  .map(({ json: r }) => r)
  .filter((r) => r && r.status === 'reserved' && r.import_reserved === true && r.batch_authorized === true
    && UUID.test(String(r.review_id ?? '')) && UUID.test(String(r.reservation_id ?? ''))
    && r.ready_for_import === false && r.sending_enabled === false)
  .map((r) => ({ json: { review_id: r.review_id.toLowerCase(), reservation_id: r.reservation_id.toLowerCase() } }));
