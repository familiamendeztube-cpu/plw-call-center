// n8n Code node "Confirm Final Check" (Workflow 03, mode: Run Once for All Items), after POST /import/validate.
// Follow it with an IF node on {{ $json.proceed }}:
//   true  → create the Instantly lead (keep the plw_review_id and personalizedOpening custom variables),
//           then POST /import/result with the outcome.
//   false → POST {{ $json.result }} to /import/result as is. Nothing was sent to Instantly, and the record
//           shows why (a revoked or expired batch, an unsubscribe, an un-verified requirement, an old reservation).
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const BASES = ['documented_consent', 'b2b_policy'];

return $input.all().map(({ json: v }) => {
  const proceed =
    v.status === 'validated' &&
    v.final_eligibility_validated === true &&
    v.reservation_validated === true &&
    v.batch_authorized === true &&
    UUID.test(String(v.batch_id ?? '')) &&
    BASES.includes(v.eligibility_basis) &&
    v.ready_for_import === false &&
    v.sending_enabled === false;
  if (proceed) return { json: { ...v, proceed: true } };
  return {
    json: {
      proceed: false,
      review_id: v.review_id,
      reservation_id: v.reservation_id,
      result: {
        review_id: v.review_id,
        reservation_id: v.reservation_id,
        outcome: 'import_failed',
        instantly_lead_id: null,
        error: `Final eligibility check did not pass (${String(v.status ?? 'no answer').slice(0, 40)}); nothing sent to Instantly.`,
      },
    },
  };
});
