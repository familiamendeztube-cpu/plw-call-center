// n8n Code node "Detect Reply Opt-out" (Workflow 07, mode: Run Once for All Items), right after the Instantly
// reply_received webhook and BEFORE any AI step, so an opt-out never depends on Claude being available.
// Follow it with an IF node on {{ $json.optout }}:
//   true  → POST {{ $json.request }} to plw-outreach-api /suppressions/reply-optout (suppress, opt out, revoke
//           consent; Workflow 04 adds the address to Instantly's blocklist on its schedule). If request is null
//           (no usable lead email or time), needs_person is true: use Record opt-out in Outreach Manager.
//   false → n8n/07-flag-reply-for-person.js (a person reads every other reply), then the existing reply handling.
// Errs toward opting out: a suppression costs one lead, a missed opt-out breaks the law (CAN-SPAM, 10 business days).
const CAMPAIGN_ID = '3ca4788a-d636-477d-af93-c67ae4425700';
const EMAIL = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

// Asking to stop, in English or Spanish. "not interested" counts: following up after it is how spam complaints start.
const OPT_OUT = [
  /\bun-?subscribe\b/,
  /\bopt[\s-]?out\b/,
  /\bremove (me|us|my|our|this)\b/,
  /\btake (me|us|my|our) (e-?mail |address )?off\b/,
  /\b(off|from) (your|the|this) (e-?mail(ing)? |mailing )?list\b/,
  /\bstop (e-?mailing|sending|contacting|messaging|writing|reaching|spamming)\b/,
  /\bplease stop\b/,
  /^\s*stop\W*$/m,
  /\b(do not|don't|dont|never) (e-?mail|contact|send|message|write|reach|call|bother)\b/,
  /\bno more (e-?mails|messages)\b/,
  /\bnot interested\b/,
  /\bspam\b/,
  /\bno (me|nos) interesa\b/,
  /\bno (estoy|estamos) interesad[oa]s?\b/,
  /\bde baja\b/,
  /\bdej(en|e|a) de (escribir|enviar|mandar|contactar)/,
  /\bno (me|nos) (escriban|escriba|env[ií]en|contacten|manden|molesten)\b/,
];

// Only what the person wrote: the quoted original (which carries our own unsubscribe footer) is cut off.
const QUOTE_START = [
  /^\s*>/,
  /^\s*on\s.*\d{4}.*$/i, // "On Mon, Dec 15, 2026 at 10:00 AM ... wrote:" (may wrap)
  /^\s*wrote:\s*$/i,
  /^\s*el\s.*escribi[oó]:\s*$/i,
  /^\s*-{2,}\s*(original message|mensaje original)/i,
  /^\s*_{5,}\s*$/,
  /^\s*(from|de|sent|enviado):\s/i,
];
function ownWords(text) {
  const kept = [];
  for (const line of String(text ?? '').replace(/\r/g, '').replace(/[‘’]/g, "'").split('\n')) {
    if (QUOTE_START.some((re) => re.test(line))) break;
    kept.push(line);
  }
  return kept.join('\n').toLowerCase();
}

return $input.all().map(({ json }) => {
  const e = json.body && typeof json.body === 'object' ? json.body : json; // straight from a Webhook node, or already unwrapped
  const words = [ownWords(String(e.reply_subject ?? '').replace(/^\s*((re|fwd?|rv)\s*:\s*)+/i, '')),
    ownWords(e.reply_text || e.reply_text_snippet)].join('\n');
  const hit = e.event_type === 'reply_received' && e.campaign_id === CAMPAIGN_ID ? OPT_OUT.find((re) => re.test(words)) : undefined;
  const email = String(e.lead_email ?? '').trim().toLowerCase();
  const time = Date.parse(e.timestamp);
  const usable = EMAIL.test(email) && email.length <= 254 && Number.isFinite(time);
  const request = hit && usable
    ? { event_type: 'reply_optout', campaign_id: CAMPAIGN_ID, email, event_timestamp: new Date(time).toISOString() }
    : null;
  return {
    json: {
      ...json,
      optout: Boolean(hit),
      matched: hit ? hit.source : null,
      request,
      needs_person: Boolean(hit) && !usable,
      summary: !hit
        ? 'No opt-out request found; normal reply handling.'
        : usable
          ? `Reply asked to stop (${email}); recording the opt-out.`
          : 'Reply asked to stop but has no usable lead email or time: use Record opt-out in Outreach Manager.',
    },
  };
});
