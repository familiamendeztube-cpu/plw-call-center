// n8n Code node "Detect Reply Opt-out" (Workflow 07, mode: Run Once for All Items), right after the Instantly
// reply_received webhook and BEFORE any AI step, so an opt-out never depends on Claude being available.
// Follow it with an IF node on {{ $json.optout }}:
//   true  → POST {{ $json.request }} to plw-outreach-api /suppressions/reply-optout (suppress, opt out, revoke
//           consent; Workflow 04 adds the address to Instantly's blocklist on its schedule). If request is null
//           (no usable lead email or time), needs_person is true: use Record opt-out in Outreach Manager.
//   false → n8n/07-flag-reply-for-person.js, which stores the reply with its category for the Funnel tab.
// category: optout (asked to stop, or a plain no), ambiguous (mixed or unclear: a person reads it), call (explicitly
// agreed to a phone call: the database gives Alejandro a callback), demo (asked for the demo: a priority for a person),
// interested (a yes or a question about the service: a person continues by email), reply (anything else).
// Errs toward opting out: a suppression costs one lead, a missed opt-out breaks the law (CAN-SPAM, 10 business days).
const CAMPAIGN_ID = '3ca4788a-d636-477d-af93-c67ae4425700';
const EMAIL = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

// Asking to stop, in English or Spanish: always an opt-out, whatever else the reply says.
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
// A plain no: an opt-out too, unless the reply also says yes or asks for something (then a person reads it).
const NEGATIVE = [
  /^\s*(no|nope|nah)\W*$/m, /\bno,? thanks?\b/, /\bno thank you\b/, /\b(we're|we are|i'm|i am) (all set|good|fine|ok)\b/,
  /\ball set\b/, /\bnot (right )?now\b/, /\bnot at this time\b/, /\balready (have|use|work with|got)\b/,
  /\b(don't|do not|dont|doesn't|does not) need\b/, /\bno need\b/, /\b(i'll|we'll|i will|we will) pass\b/,
  /(\bnot\b|\bnever\b|n't\b)[^.!?\n]{0,25}\binterest/, /\bwrong (person|email|address)\b/, /\bno longer\b/,
  /\bretired\b/, /\bout of business\b/, /\bno,? gracias\b/, /\bya tenemos\b/, /\bno (lo |la )?necesit/,
];
const AMBIGUOUS = [
  /\bwho (is this|are you)\b/, /\bhow did you get (my|this|our)\b/, /\bwhat is this( about)?\b/, /\bqui[eé]n (es|eres|habla)\b/,
  /\bmaybe\b/, /\bperhaps\b/, /\bnot sure\b/, /\b(rather|prefer)\b/, /\bnext (week|month|year|season|quarter)\b/, /\bcheck back\b/, /\bquiz[aá]/,
];
// Only an explicit "call me": a phone number in a signature is not an agreement to be called.
const CALL = [
  /\b(call|ring|phone) (me|us)\b/, /\bgive (me|us) a (call|ring)\b/, /\b(you can|feel free to|go ahead and|please) call\b/,
  /\b(my|our) (cell|cell phone|phone|number|phone number|direct line) is\b/, /\bhere'?s my (cell|number|phone|direct)\b/,
  /\b(hop|jump|get) on a (quick )?call\b/, /\b(set up|schedule|book) a (quick )?(phone )?call\b/,
  /\bll[aá]m(ame|enme|eme|enos|anos)\b/, /\b(me|nos) (puede|pueden) llamar\b/, /\bmi (n[uú]mero|tel[eé]fono|celular|cel) es\b/,
];
const DEMO = [/\bdemo\b/, /\bdemonstrat/, /\bdemostraci[oó]n\b/, /\bwalk ?(me |us )?through\b/, /\bshow (me|us)\b/];
const INTERESTED = [
  /\b(yes|yeah|yep|yup|absolutely|definitely)\b/, /(?<!not )\bsure\b/, /(?<!(\bnot\b|\bnever\b|n't\b)[^.!?\n]{0,25})\binterest(ed|ing)\b/, /\btell me more\b/,
  /\b(more|some) (info|information|details)\b/, /\bsend (me|us|over)\b/, /\bhow (much|does (it|this|that) work)\b/,
  /\b(price|prices|pricing|cost|costs|rates|quote)\b/, /\bsounds (good|great)\b/, /\blet'?s (talk|chat|do it)\b/, /\bme interesa\b/, /\bm[aá]s informaci[oó]n\b/,
  /\bcu[aá]nto (cuesta|cobran|vale)\b/, /^\s*s[ií](\W|$)/m,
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

function categorize(words) {
  const found = (list) => list.find((re) => re.test(words));
  const hard = found(OPT_OUT);
  if (hard) return ['optout', hard];
  const asks = found(CALL) || found(DEMO) || found(INTERESTED);
  const no = found(NEGATIVE);
  if (no) return asks ? ['ambiguous', null] : ['optout', no];
  if (found(AMBIGUOUS)) return ['ambiguous', null];
  if (found(CALL)) return ['call', null];
  if (found(DEMO)) return ['demo', null];
  return asks ? ['interested', null] : ['reply', null];
}

return $input.all().map(({ json }) => {
  const e = json.body && typeof json.body === 'object' ? json.body : json; // straight from a Webhook node, or already unwrapped
  const subject = String(e.reply_subject ?? '').replace(/^\s*((re|fwd?|rv)\s*:\s*)+/i, '');
  // Our own subject names the business ("Quick question about Sure Plumbing"): only a subject they wrote counts.
  const words = [/^\s*quick question about\b/i.test(subject) ? '' : ownWords(subject),
    ownWords(e.reply_text || e.reply_text_snippet)].join('\n');
  const ours = e.event_type === 'reply_received' && e.campaign_id === CAMPAIGN_ID;
  const [category, hit] = ours ? categorize(words) : ['reply', null];
  const optout = category === 'optout';
  const email = String(e.lead_email ?? '').trim().toLowerCase();
  const time = Date.parse(e.timestamp);
  const usable = EMAIL.test(email) && email.length <= 254 && Number.isFinite(time);
  const request = optout && usable
    ? { event_type: 'reply_optout', campaign_id: CAMPAIGN_ID, email, event_timestamp: new Date(time).toISOString() }
    : null;
  return {
    json: {
      ...json,
      category,
      optout,
      matched: hit ? hit.source : null,
      request,
      needs_person: optout && !usable,
      summary: !optout
        ? `No opt-out request found (${category}); normal reply handling.`
        : usable
          ? `Reply asked to stop or said no (${email}); recording the opt-out.`
          : 'Reply asked to stop but has no usable lead email or time: use Record opt-out in Outreach Manager.',
    },
  };
});
