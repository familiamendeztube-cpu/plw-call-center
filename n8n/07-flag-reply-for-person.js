// n8n Code node "Flag Reply For Person" (Workflow 07, mode: Run Once for All Items), on the IF node's false branch
// after "Detect Reply Opt-out", and for any item with needs_person: true. Follow it with:
//   - your notification node (email or chat to the owner) using {{ $json.subject }} and {{ $json.text }};
//   - an IF node on {{ $json.record }} (not empty) → HTTP POST {{ $json.record }} to plw-outreach-api /replies,
//     which stores the reply for the funnel in Outreach Manager (Funnel tab). Storing it sends nothing.
// The reply is stored with the category "Detect Reply Opt-out" gave it (email first). call: the database hands the
// prospect to Alejandro (customer, callback due now, briefing note, notification) when the business has a valid US
// phone; otherwise it waits in the Funnel tab as "needs decision". demo (a priority) and interested: a person continues
// by email; nothing is handed over. ambiguous: a person decides (if it asks to stop in any way, Record opt-out).
// Deadlines: 1 business day for call, demo and interested, 2 for the rest, well inside CAN-SPAM's 10 business days for
// honouring an opt-out.
const CAMPAIGN_ID = '3ca4788a-d636-477d-af93-c67ae4425700';
const EMAIL = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
const CATEGORIES = ['ambiguous', 'call', 'demo', 'interested', 'reply'];
const TAG = { ambiguous: '[Ambiguous reply]', call: '[Call agreed]', demo: '[Priority: demo request]', interested: '[Interested]',
  reply: '[Reply]' };
const ASK = {
  ambiguous: 'This reply may be a no. If it asks to stop in any way, use Record opt-out in Outreach Manager.',
  call: 'Agreed to a phone call. Alejandro gets the callback automatically when the business has a valid US phone: if '
    + 'the Funnel tab still shows it under "needs decision", use "Agreed to a call" there or answer by email.',
  demo: 'Asked for the demo: a priority. Reply by email to coordinate the demonstration. If they agree to a call, use '
    + '"Agreed to a call" in the Funnel tab and Alejandro gets the callback.',
  interested: 'Replied with interest. Continue the conversation by email (Instantly Unibox). If they agree to a call, '
    + 'use "Agreed to a call" in the Funnel tab.',
  reply: 'Read this reply. If it asks to stop in any way, use Record opt-out in Outreach Manager. If interested, continue in the Funnel tab.',
};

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
  const category = json.needs_person ? 'ambiguous' : CATEGORIES.includes(json.category) ? json.category : 'reply';
  const quick = ['call', 'demo', 'interested'].includes(category);
  const timed = Number.isFinite(Date.parse(e.timestamp));
  const received = timed ? new Date(e.timestamp) : new Date();
  const due = addBusinessDays(received, quick ? 1 : 2).toISOString().slice(0, 10);
  const who = String(e.lead_email || 'unknown address');
  const email = typeof e.lead_email === 'string' ? e.lead_email.trim().toLowerCase() : '';
  const unibox = typeof e.unibox_url === 'string' && e.unibox_url.startsWith('https://app.instantly.ai/') && e.unibox_url.length <= 500
    ? e.unibox_url : null;
  // The funnel keeps replies to this campaign only; an opt-out that could not be recorded is never a funnel reply.
  const record = !json.needs_person && e.campaign_id === CAMPAIGN_ID && timed && email.length <= 254 && EMAIL.test(email)
    ? { event_type: 'reply_received', campaign_id: CAMPAIGN_ID, email, event_timestamp: received.toISOString(),
        subject: String(e.reply_subject || '').slice(0, 300), snippet: said.slice(0, 2000), unibox_url: unibox,
        signal: category }
    : null;
  return {
    json: {
      needs_person: true,
      priority: category,
      due,
      lead_email: e.lead_email ?? null,
      unibox_url: e.unibox_url ?? null,
      record,
      subject: `${TAG[category]} ${who}: ${quick ? 'follow up' : 'read'} by ${due}`,
      text: [
        json.needs_person
          ? 'This reply asked to stop but could not be recorded automatically. Use Record opt-out in Outreach Manager now.'
          : ASK[category],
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
