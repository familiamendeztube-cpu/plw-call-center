// n8n Code node "Flag Reply For Person" (Workflow 07, mode: Run Once for All Items), on the IF node's false branch
// after "Detect Reply Opt-out", and for any item with needs_person: true. Follow it with your notification node
// (email or chat to the owner) using {{ $json.subject }} and {{ $json.text }}.
// Workflow 06 (classification) is mock-only, so every reply that is not an automatic opt-out is read by a person.
// A soft no ("no thanks", "we're all set") is marked ambiguous: if in doubt, it is an opt-out (Record opt-out).
// The deadline is 2 business days, well inside CAN-SPAM's 10 business days for honouring an opt-out.
const SOFT_NO = [
  /\bno,? thanks?\b/, /\bno thank you\b/, /\b(we're|we are|i'm|i am) (all set|good|fine|ok)\b/, /\ball set\b/,
  /\bnot (right )?now\b/, /\bnot at this time\b/, /\balready (have|use|work with)\b/, /\bwho (is this|are you)\b/,
  /\bhow did you get (my|this|our)\b/, /\bwrong (person|email|address)\b/, /\bno longer\b/, /\bretired\b/,
  /\bout of business\b/, /\bno,? gracias\b/, /\bya tenemos\b/, /\bqui[eé]n (es|eres|habla)\b/,
];

// ponytail: weekends only, no public holidays; the 2-day target leaves 8 business days of margin.
function addBusinessDays(date, days) {
  const d = new Date(date);
  while (days > 0) {
    d.setUTCDate(d.getUTCDate() + 1);
    if (d.getUTCDay() !== 0 && d.getUTCDay() !== 6) days -= 1;
  }
  return d;
}

return $input.all().map(({ json }) => {
  const e = json.body && typeof json.body === 'object' ? json.body : json;
  const words = String(e.reply_text_snippet || e.reply_text || '').replace(/[‘’]/g, "'").slice(0, 500);
  const ambiguous = Boolean(json.needs_person) || SOFT_NO.some((re) => re.test(words.toLowerCase()));
  const received = Number.isFinite(Date.parse(e.timestamp)) ? new Date(e.timestamp) : new Date();
  const due = addBusinessDays(received, 2).toISOString().slice(0, 10);
  const who = String(e.lead_email || 'unknown address');
  return {
    json: {
      needs_person: true,
      priority: ambiguous ? 'ambiguous' : 'reply',
      due,
      lead_email: e.lead_email ?? null,
      unibox_url: e.unibox_url ?? null,
      subject: `${ambiguous ? '[Ambiguous reply]' : '[Reply]'} ${who}: read by ${due}`,
      text: [
        json.needs_person
          ? 'This reply asked to stop but could not be recorded automatically. Use Record opt-out in Outreach Manager now.'
          : ambiguous
            ? 'This reply may be a no. If it asks to stop in any way, use Record opt-out in Outreach Manager.'
            : 'Read this reply. If it asks to stop in any way, use Record opt-out in Outreach Manager.',
        `From: ${who}`,
        `Received: ${received.toISOString()}`,
        `Read by: ${due}`,
        e.unibox_url ? `Open in Instantly: ${e.unibox_url}` : 'Open it in the Instantly Unibox.',
        '',
        words || '(no text)',
      ].join('\n'),
    },
  };
});
