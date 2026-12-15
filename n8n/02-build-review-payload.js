// n8n Code node "Build Review Payload" (Workflow 02, mode: Run Once for All Items), before POST /content/reviews.
// Input, one item per opening: contact_id (from GET /leads/approved), personalizedOpening, evidence_used and
// validation_warnings (from the opening's validation step). If your node already builds this body, only change
// requires_manual_review to the line below. A warning always sends the opening to a person; the database
// approves the rest only if its own rules pass and the contact is email-eligible.
const CAMPAIGN_ID = '3ca4788a-d636-477d-af93-c67ae4425700';
const strings = (value) => (Array.isArray(value) ? value : []).map(String).slice(0, 20);

return $input.all().map(({ json: g }) => {
  const warnings = strings(g.validation_warnings);
  return {
    json: {
      test_mode: false,
      content_validated: true,
      content_approved: false,
      sending_enabled: false,
      requires_manual_review: warnings.length > 0 || g.requires_manual_review === true,
      ready_for_import: false,
      campaign_id: CAMPAIGN_ID,
      contact_id: g.contact_id,
      personalizedOpening: String(g.personalizedOpening ?? '').trim(),
      evidence_used: strings(g.evidence_used),
      validation_warnings: warnings,
    },
  };
});
