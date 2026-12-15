// n8n Code node "Validate AI Qualification" (Workflow 01, mode: Run Once for All Items).
// Unchanged from the Dec 9 export; kept here so the tests run the whole Workflow 01 chain.
return $input.all().map((item, index) => {
  const lead = $('Merge Lead Data')
    .itemMatching(index).json;

  const raw = (item.json.content || [])
    .filter(c => c.type === "text")
    .map(c => c.text)
    .join("\n")
    .trim();

  let ai;

  try {
    ai = JSON.parse(
      raw.replace(/^```(?:json)?\s*/i, "")
         .replace(/\s*```$/, "")
         .trim()
    );

    if (!ai || typeof ai !== "object") {
      throw new Error("Invalid AI response");
    }
  } catch {
    return {
      json: {
        ...lead,
        status: "qualification_error",
        approved_for_outreach: false
      },
      pairedItem: { item: index }
    };
  }

  const score = Number(ai.lead_score);

  const validScore =
    Number.isInteger(score) &&
    score >= 0 && score <= 100;

  const selectedEmail = String(
    ai.selected_email || ""
  ).trim().toLowerCase();

  const contact = (lead.contacts || []).find(c =>
    c.email === selectedEmail &&
    c.eligible_for_review === true
  );

  const qualification = !validScore
    ? "unknown"
    : score >= 80 ? "high"
    : score >= 40 ? "medium"
    : "low";

  const analysis = {
    ...ai,
    lead_score: validScore ? score : null,
    qualification,
    selected_email: contact?.email || null,
    selected_contact_name: contact?.full_name || null,
    approved_for_outreach: false
  };

  return {
    json: {
      ...lead,
      lead_score: analysis.lead_score,
      qualification,
      ai_analysis: analysis,
      language: ai.recommended_language === "Spanish"
        ? "Spanish" : "English",
      selected_email: contact?.email || null,
      selected_contact_name: contact?.full_name || null,
      personalized_pitch: contact
        ? String(ai.personalized_pitch || "")
        : null,
      approved_for_outreach: false,
      status: !validScore
        ? "qualification_error"
        : !contact
          ? "no_eligible_contact"
          : score < 60
            ? "low_priority"
            : "pending_review"
    },
    pairedItem: { item: index }
  };
});
