// n8n Code node "Validate Opening" (Workflow 02, mode: Run Once for All Items), right after the Claude step that
// writes the opening (prompt: n8n/02-opening-prompt.md), paired by position with "Split Approved Leads".
// Follow it with an IF node on {{ $json.store }}:
//   true  → Build Review Payload (n8n/02-build-review-payload.js) → POST /content/reviews → Route Review Answer;
//   false → nothing is stored (no answer, unreadable JSON or an empty opening); the lead stays in the queue for the
//           next run. Send these to your notification if they repeat.
// What the database cannot check: that every cited fact really is in the business's stored data. Claude writes both
// the opening and its evidence; the database only checks the opening's numbers against that evidence. Here each
// evidence line "<fact name>: <value>" must name a fact Workflow 02 gave Claude, and its value (every number, and most
// of its words) must appear in that fact; every number in the opening must appear in the facts. Anything that does not
// hold becomes a warning, and any warning sends the opening to a person in Outreach Manager → AI content. Nothing is
// rewritten here: the opening is stored exactly as Claude wrote it.
const STOP = new Set(['the', 'and', 'for', 'with', 'from', 'open', 'opens', 'closed', 'until', 'till', 'through', 'its', 'their',
  'has', 'have', 'offers', 'offer', 'listed', 'lists', 'says', 'about', 'per', 'are', 'was', 'not', 'all', 'day', 'days']);

const squash = (v) => String(v ?? '').toLowerCase().normalize('NFKD').replace(/[̀-ͯ]/g, '').replace(/[^a-z0-9]/g, '');
const numbers = (v) => String(v ?? '').match(/\d+(?:\.\d+)?/g) ?? [];
const textOfFact = (v) => (typeof v === 'string' ? v : JSON.stringify(v ?? ''));
const keyOf = (v) => String(v ?? '').toLowerCase().replace(/[^a-z0-9]+/g, '_').replace(/^_+|_+$/g, '');
const strings = (v) => (Array.isArray(v) ? v : []).map((x) => String(x).trim()).filter(Boolean).map((x) => x.slice(0, 500));

const answerText = (j) => {
  if (Array.isArray(j?.content)) return j.content.filter((c) => c?.type === 'text').map((c) => c.text).join('\n');
  if (Array.isArray(j?.message?.content)) return j.message.content.filter((c) => c?.type === 'text').map((c) => c.text).join('\n');
  for (const v of [j?.text, j?.output, j?.message?.content]) if (typeof v === 'string') return v;
  return '';
};
const parse = (raw) => {
  const t = String(raw).replace(/^\s*```(?:json)?\s*/i, '').replace(/\s*```\s*$/, '').trim();
  try {
    return JSON.parse(t);
  } catch {
    const start = t.indexOf('{');
    const end = t.lastIndexOf('}');
    if (start < 0 || end <= start) return null;
    try {
      return JSON.parse(t.slice(start, end + 1));
    } catch {
      return null;
    }
  }
};

// Does the cited value appear in the fact? Every number must; then the whole value, or 70% of its words.
const grounded = (value, fact) => {
  const factText = textOfFact(fact);
  const factNumbers = new Set(numbers(factText));
  if (numbers(value).some((n) => !factNumbers.has(n))) return false;
  const haystack = squash(factText);
  const whole = squash(value);
  if (whole && haystack.includes(whole)) return true;
  const words = (String(value).toLowerCase().normalize('NFKD').replace(/[̀-ͯ]/g, '').match(/[a-z]+/g) ?? [])
    .filter((w) => w.length >= 3 && !STOP.has(w));
  if (words.length === 0) return numbers(value).length > 0;
  const found = words.filter((w) => haystack.includes(w.length > 3 && w.endsWith('s') ? w.slice(0, -1) : w)).length;
  return found / words.length >= 0.7;
};

return $input.all().map((item, index) => {
  const lead = $('Split Approved Leads').itemMatching(index).json;
  const location = [lead.city, lead.state].filter(Boolean).join(', ');
  const known = {
    business: lead.business_name, business_name: lead.business_name, name: lead.business_name,
    category: lead.business_category, business_category: lead.business_category,
    city: lead.city, state: lead.state, location,
    domain: lead.domain, website_domain: lead.domain,
  };
  for (const [k, v] of Object.entries(lead.facts ?? {})) known[keyOf(k)] = v;
  for (const k of Object.keys(known)) if (known[k] === null || known[k] === undefined || known[k] === '') delete known[k];

  const ai = parse(answerText(item.json));
  const opening = typeof ai?.personalizedOpening === 'string' ? ai.personalizedOpening.trim() : '';
  const evidence = strings(ai?.evidence_used).slice(0, 20);
  // The API refuses these (an opening needs text and at least one piece of evidence): never invent either.
  const refused = !ai || typeof ai !== 'object' ? 'Claude gave no readable JSON'
    : !opening ? 'Claude gave an empty opening'
      : opening.length > 1000 ? 'The opening is too long'
        : evidence.length === 0 ? 'Claude cited no evidence' : null;
  if (refused) {
    return {
      json: { store: false, contact_id: lead.contact_id, business_name: lead.business_name, reason: refused },
      pairedItem: { item: index },
    };
  }

  const warnings = strings(ai.validation_warnings);
  for (const line of evidence) {
    const at = line.indexOf(':');
    const name = keyOf(at > 0 ? line.slice(0, at) : '');
    const value = at > 0 ? line.slice(at + 1).trim() : '';
    if (!name || !value) warnings.push(`evidence_unattributed: ${line}`);
    else if (!(name in known)) warnings.push(`evidence_unknown_fact: ${line}`);
    else if (!grounded(value, known[name])) warnings.push(`evidence_not_in_facts: ${line}`);
  }
  const factNumbers = new Set(Object.values(known).flatMap((v) => numbers(textOfFact(v))));
  const unsupported = numbers(opening).filter((n) => !factNumbers.has(n));
  if (unsupported.length) warnings.push(`number_not_in_facts: ${[...new Set(unsupported)].join(', ')}`);

  return {
    json: {
      store: true,
      contact_id: lead.contact_id,
      personalizedOpening: opening,
      evidence_used: evidence,
      validation_warnings: [...new Set(warnings.map((w) => w.slice(0, 500)))].slice(0, 20),
    },
    pairedItem: { item: index },
  };
});
