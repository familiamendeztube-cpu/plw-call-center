// n8n Code node "Flag Reply For Person" (Workflow 07, mode: Run Once for All Items), on the IF node's false branch
// after "Detect Reply Opt-out", and for any item with needs_person: true. Follow it with:
//   - your notification node (email or chat to the owner) using {{ $json.subject }} and {{ $json.text }};
//   - an IF node on {{ $json.record }} (not empty) → HTTP POST {{ $json.record }} to plw-outreach-api /replies,
//     which stores the reply for the funnel in Outreach Manager (Funnel tab). Storing it sends nothing.
// Workflow 06 (classification) is mock-only, so every reply that is not an automatic opt-out is read by a person.
// A soft no ("no thanks", "we're all set") is marked ambiguous: if in doubt, it is an opt-out (Record opt-out).
// The deadline is 2 business days, well inside CAN-SPAM's 10 business days for honouring an opt-out.
const CAMPAIGN_ID = '3ca4788a-d636-477d-af93-c67ae4425700';
const EMAIL = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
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
  const said = String(e.reply_text_snippet || e.reply_text || '').replace(/[‘’]/g, "'");
  const words = said.slice(0, 500);
  const ambiguous = Boolean(json.needs_person) || SOFT_NO.some((re) => re.test(words.toLowerCase()));
  const timed = Number.isFinite(Date.parse(e.timestamp));
  const received = timed ? new Date(e.timestamp) : new Date();
  const due = addBusinessDays(received, 2).toISOString().slice(0, 10);
  const who = String(e.lead_email || 'unknown address');
  const email = typeof e.lead_email === 'string' ? e.lead_email.trim().toLowerCase() : '';
  const unibox = typeof e.unibox_url === 'string' && e.unibox_url.startsWith('https://app.instantly.ai/') && e.unibox_url.length <= 500
    ? e.unibox_url : null;
  // The funnel keeps replies to this campaign only; an opt-out that could not be recorded is never a funnel reply.
  const record = !json.needs_person && e.campaign_id === CAMPAIGN_ID && timed && email.length <= 254 && EMAIL.test(email)
    ? { event_type: 'reply_received', campaign_id: CAMPAIGN_ID, email, event_timestamp: received.toISOString(),
        subject: String(e.reply_subject || '').slice(0, 300), snippet: said.slice(0, 2000), unibox_url: unibox,
        signal: ambiguous ? 'ambiguous' : 'reply' }
    : null;
  return {
    json: {
      needs_person: true,
      priority: ambiguous ? 'ambiguous' : 'reply',
      due,
      lead_email: e.lead_email ?? null,
      unibox_url: e.unibox_url ?? null,
      record,
      subject: `${ambiguous ? '[Ambiguous reply]' : '[Reply]'} ${who}: read by ${due}`,
      text: [
        json.needs_person
          ? 'This reply asked to stop but could not be recorded automatically. Use Record opt-out in Outreach Manager now.'
          : ambiguous
            ? 'This reply may be a no. If it asks to stop in any way, use Record opt-out in Outreach Manager.'
            : 'Read this reply. If it asks to stop in any way, use Record opt-out in Outreach Manager. If interested, continue in the Funnel tab.',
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
