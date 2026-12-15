// n8n Code node "Route Review Answer" (Workflow 02, mode: Run Once for All Items), after POST /content/reviews.
// approved  → nothing to do (approved automatically; it still waits for an import batch).
// pending   → a person reviews it in Outreach Manager → AI content. Send needs_person items to your notification.
// duplicate → this contact already has an opening; nothing to do.
return $input.all().map(({ json: a }) => {
  const reasons = Array.isArray(a.validation_failures) ? a.validation_failures.map(String) : [];
  const needsPerson = a.status === 'success' && a.review_status === 'pending_review';
  return {
    json: {
      status: a.status,
      review_id: a.review_id ?? null,
      contact_id: a.contact_id ?? null,
      auto_approved: a.status === 'success' && a.auto_approved === true,
      needs_person: needsPerson,
      reasons,
      summary: needsPerson
        ? `Opening needs review in Outreach Manager (${reasons.join(', ') || 'manual review requested'}).`
        : a.status === 'duplicate'
          ? 'Contact already has an opening.'
          : 'Opening approved automatically; waiting for an import batch.',
      sending_enabled: false,
    },
  };
});
