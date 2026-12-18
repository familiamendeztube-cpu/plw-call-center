// n8n Code node "Split Approved Leads" (Workflow 02, mode: Run Once for All Items).
// Input: HTTP Request GET plw-outreach-api /leads/approved (Schedule Trigger, every hour). Output: one item per lead,
// at most 25 (5 until 2026-12-18; migration 20261225120000), for the Claude step that writes the opening (n8n/02-opening-prompt.md reads business_name,
// business_category, city, state, domain and facts). The database lists only email-eligible contacts with no opening
// yet, so a lead leaves the queue once its opening is stored, approved or not.
// Content only: this workflow writes and stores openings. It never imports a lead or touches Instantly; an opening
// reaches the campaign only through an administrator's batch and Workflow 03.
// An empty queue: no item, and the run ends quietly. An unexpected answer stops the run.
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const BASES = ['documented_consent', 'b2b_policy'];
const MAX_PER_RUN = 25;

const answer = $input.first()?.json ?? {};
if (answer.status !== 'success' || answer.sending_enabled !== false || !Array.isArray(answer.leads)) {
  throw new Error('Unexpected GET /leads/approved answer; no opening was written.');
}

return answer.leads
  .filter((l) => l && UUID.test(String(l.contact_id ?? '')) && l.email_eligible === true && BASES.includes(l.eligibility_basis)
    && typeof l.business_name === 'string' && l.business_name.trim() !== '')
  .slice(0, MAX_PER_RUN)
  .map((l) => ({ json: { ...l, facts: l.facts && typeof l.facts === 'object' && !Array.isArray(l.facts) ? l.facts : {} } }));
