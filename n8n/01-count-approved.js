// n8n Code node "Count Approved" (Workflow 01, mode: Run Once for All Items), after "Store in Supabase" (POST /leads,
// one answer per business looked up). 2026-12-18 (owner: 30 approved businesses an hour, enough for 100 emails a day).
// Its one item is what "PLW - 01 - Lead Generation Loop" reads after each search: how many businesses this search
// looked up (each one an Outscraper contact lookup and a Claude qualification), how many were stored, and how many the
// database qualified (approved_for_outreach). It keeps nothing: the loop holds every count.
let target = {};
try {
  target = $('Pick Search Target').first().json ?? {};
} catch {
  target = {};
}
const answers = $input.all().map(({ json }) => json ?? {});
return [{
  json: {
    searched: true,
    loop: target.loop === true,
    slot: target.rotation_hour ?? null,
    search: target.source ? `${target.source} · ${target.industry} · ${target.city}, ${target.state_code}` : null,
    looked_up: answers.length,
    stored: answers.filter((a) => a.status === 'success').length,
    approved: answers.filter((a) => a.status === 'success' && a.approved_for_outreach === true).length,
  },
}];
