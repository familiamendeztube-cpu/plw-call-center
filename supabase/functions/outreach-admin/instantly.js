// Read-only Instantly access for the Outreach Manager: the campaign template (preview) and one lead
// (import reconciliation). Only GET is ever sent. The key needs just campaigns:read + leads:read.
// Pure module (no Deno APIs) so scripts/lib/outreachAdminHandlers.test.mjs can test it with a fake fetch.

const BASE_URL = 'https://api.instantly.ai/api/v2';

// The custom variables Workflow 03 puts on every imported Instantly lead.
export const INSTANTLY_PAYLOAD_FIELDS = Object.freeze({
  reviewId: 'plw_review_id',
  opening: 'personalizedOpening',
});

/** null while INSTANTLY_READ_API_KEY is not set. */
export function createInstantlyReader({ apiKey, fetchImpl = globalThis.fetch, timeoutMs = 8000 }) {
  if (!apiKey) return null;

  async function get(path) {
    let response;
    try {
      response = await fetchImpl(`${BASE_URL}${path}`, {
        method: 'GET',
        headers: { Authorization: `Bearer ${apiKey}`, Accept: 'application/json' },
        redirect: 'error',
        signal: AbortSignal.timeout(timeoutMs),
      });
    } catch (error) {
      return { ok: false, code: error?.name === 'TimeoutError' ? 'instantly_timeout' : 'instantly_unreachable' };
    }
    if (!response.ok) return { ok: false, code: `instantly_http_${response.status}`, status: response.status };
    try {
      return { ok: true, data: await response.json() };
    } catch {
      return { ok: false, code: 'instantly_bad_json' };
    }
  }

  return {
    getLead: (id) => get(`/leads/${encodeURIComponent(id)}`),
    getCampaign: (id) => get(`/campaigns/${encodeURIComponent(id)}`),
  };
}

/**
 * Field names (never values) that differ between the Instantly lead and the review. An empty list
 * is the only "verified" answer; anything missing counts as a mismatch.
 */
export function verifyInstantlyLead(lead, requestedId, review, campaignId) {
  const mismatched = [];
  const payload = lead && typeof lead.payload === 'object' && lead.payload !== null ? lead.payload : {};
  const text = (value) => (typeof value === 'string' ? value : null);
  if (!lead || text(lead.id) === null || text(lead.id).toLowerCase() !== requestedId.toLowerCase()) mismatched.push('lead_id');
  if (text(lead?.campaign) === null || text(lead.campaign).toLowerCase() !== campaignId || review.campaign_id !== campaignId) {
    mismatched.push('campaign');
  }
  if (text(lead?.email) === null || text(lead.email).trim().toLowerCase() !== review.email) mismatched.push('email');
  if (text(payload[INSTANTLY_PAYLOAD_FIELDS.reviewId]) === null
      || payload[INSTANTLY_PAYLOAD_FIELDS.reviewId].toLowerCase() !== review.id) {
    mismatched.push('plw_review_id');
  }
  if (text(payload[INSTANTLY_PAYLOAD_FIELDS.opening]) !== review.personalized_opening) mismatched.push('personalized_opening');
  return mismatched;
}

const ENTITIES = {
  amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: ' ', '#39': "'",
  ldquo: '“', rdquo: '”', lsquo: '‘', rsquo: '’', mdash: '—', ndash: '–', hellip: '…',
};

/**
 * The template body as plain text. Tags (and with them every src, href, form and script) are
 * removed, so nothing in a preview can load or run; the browser only ever renders the text.
 * Whitespace collapses as in HTML, so source indentation and line breaks don't show.
 */
export function htmlToText(html) {
  return String(html ?? '')
    .replace(/<!--[\s\S]*?-->/g, '')
    .replace(/<(script|style|head|title|template|noscript|iframe|object|embed|svg|math|form)\b[\s\S]*?<\/\1\s*>/gi, '')
    .replace(/\s+/g, ' ')
    .replace(/<br\s*\/?>/gi, '\n')
    .replace(/<\/(p|div|li|tr|h[1-6]|blockquote|table|section)\s*>/gi, '\n')
    .replace(/<\/t[dh]\s*>/gi, ' ')
    .replace(/<[^>]*>?/g, '')
    .replace(/&(#x[0-9a-f]+|#[0-9]+|[a-z0-9]+);/gi, (match, name) => {
      const lower = name.toLowerCase();
      if (lower.startsWith('#x')) return String.fromCodePoint(parseInt(lower.slice(2), 16) || 32);
      if (lower.startsWith('#') && lower !== '#39') return String.fromCodePoint(Number(lower.slice(1)) || 32);
      return ENTITIES[lower] ?? match;
    })
    .replace(/[ \t]+\n/g, '\n')
    .replace(/\n[ \t]+/g, '\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

const CAMPAIGN_STATUS = { 0: 'draft', 1: 'active', 2: 'paused', 3: 'completed', 4: 'running_subsequences', '-1': 'accounts_unhealthy', '-2': 'bounce_protect', '-99': 'suspended' };
const MAX_STEPS = 10;
const MAX_VARIANTS = 5;

const stepsOf = (campaign) => (Array.isArray(campaign?.sequences?.[0]?.steps) ? campaign.sequences[0].steps : []).slice(0, MAX_STEPS);
const variantsOf = (step) => (Array.isArray(step?.variants) ? step.variants : []).slice(0, MAX_VARIANTS);

/**
 * The campaign's emails. `variants` (first step, plain text) is what the dashboard showed before
 * follow-ups and HTML were added; it stays so a dashboard published before this server keeps working.
 * `steps` holds every step with the body HTML exactly as Instantly stores it: the browser sanitizes it
 * and renders it in a sandboxed frame (src/features/outreach/emailHtml.ts).
 */
export function campaignTemplate(campaign) {
  const steps = stepsOf(campaign);
  return {
    campaignStatus: CAMPAIGN_STATUS[String(campaign?.status)] ?? 'unknown',
    variants: variantsOf(steps[0]).map((variant) => ({
      subject: htmlToText(variant?.subject),
      body: htmlToText(variant?.body),
      disabled: variant?.v_disabled === true,
    })),
    steps: steps.map((step) => ({
      delay: Number.isFinite(step?.delay) ? step.delay : null,
      delayUnit: typeof step?.delay_unit === 'string' ? step.delay_unit.slice(0, 20) : 'days',
      variants: variantsOf(step).map((variant) => ({
        subject: htmlToText(variant?.subject),
        html: String(variant?.body ?? ''),
        disabled: variant?.v_disabled === true,
      })),
    })),
  };
}

const ESCAPES = { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' };

/**
 * Fills the variables we know; any other {{variable}} becomes [unavailable: name]. With html, values
 * are escaped (a business name can never become markup) and the marker is highlighted.
 */
export function fillTemplate(text, values, { html = false } = {}) {
  const unavailable = new Set();
  const filled = String(text).replace(/\{\{\s*([A-Za-z0-9_.]+)\s*\}\}/g, (_, name) => {
    const value = values[name];
    if (typeof value === 'string' && value.trim()) return html ? value.replace(/[&<>"']/g, (c) => ESCAPES[c]) : value;
    unavailable.add(name);
    return html ? `<mark>[unavailable: ${name}]</mark>` : `[unavailable: ${name}]`;
  });
  return { text: filled, unavailable: [...unavailable] };
}

/** The variables Instantly holds for an imported lead: what it will really put in the email. */
export function leadTemplateValues(lead) {
  const payload = lead && typeof lead.payload === 'object' && lead.payload !== null ? lead.payload : {};
  const values = Object.fromEntries(Object.entries(payload).filter(([, value]) => typeof value === 'string'));
  const standard = { firstName: 'first_name', lastName: 'last_name', companyName: 'company_name', jobTitle: 'job_title', website: 'website', phone: 'phone', personalization: 'personalization' };
  for (const [name, field] of Object.entries(standard)) {
    if (typeof values[name] !== 'string' && typeof lead?.[field] === 'string') values[name] = lead[field];
  }
  if (typeof lead?.email === 'string') values.email = lead.email;
  return values;
}

// The placeholder in instantly/*.html that the owner replaces with Instantly's own unsubscribe link.
export const UNSUBSCRIBE_PLACEHOLDER = '[INSERT UNSUBSCRIBE LINK]';
// Pilot plan, docs/OUTREACH-PRODUCTION-READINESS.md section 7.
export const PILOT_DAILY_LIMIT = 5;
// Gmail shows "[Message clipped]" past about 102 KB and hides the rest, footer and unsubscribe included.
const GMAIL_CLIP_BYTES = 102 * 1024;

const hasUnsubscribeLink = (html) => !html.includes(UNSUBSCRIBE_PLACEHOLDER) && (
  /<a\b[^>]*>(?:(?!<\/a>)[\s\S])*unsubscri/i.test(html)
  || /<a\b[^>]*href\s*=\s*["']?[^"'\s>]*unsub/i.test(html)
  || /\{\{\s*[A-Za-z_]*unsub/i.test(html));

/**
 * Read-only launch checks of the campaign settings. 'attention' must be fixed before any email goes out;
 * 'advice' is recommended. Only the campaign object is read: Instantly is never changed from here.
 */
export function campaignChecks(campaign) {
  const c = campaign ?? {};
  const bodies = stepsOf(c).flatMap((step) => variantsOf(step).filter((v) => v?.v_disabled !== true).map((v) => String(v?.body ?? '')));
  const accounts = Array.isArray(c.email_list) ? c.email_list.filter((a) => typeof a === 'string') : [];
  const yesNo = (value) => (value === true ? 'on' : value === false ? 'off' : 'not set');
  const check = (key, label, pass, value, failState = 'attention') => ({ key, label, value, state: pass ? 'ok' : failState });
  return [
    check('not_sending', 'Campaign is paused (it stays paused until the owner approves sending)', c.status === 2 || c.status === 0, CAMPAIGN_STATUS[String(c.status)] ?? 'unknown'),
    check('sending_accounts', 'A sending account is connected', accounts.length > 0,
      accounts.length ? accounts.slice(0, 5).join(', ') + (accounts.length > 5 ? ` and ${accounts.length - 5} more` : '') : 'none'),
    check('daily_limit', `Daily limit within the pilot plan (${PILOT_DAILY_LIMIT} a day)`,
      Number.isInteger(c.daily_limit) && c.daily_limit > 0 && c.daily_limit <= PILOT_DAILY_LIMIT, c.daily_limit == null ? 'not set' : String(c.daily_limit)),
    check('stop_on_reply', 'Follow-ups stop when the lead replies', c.stop_on_reply === true, yesNo(c.stop_on_reply)),
    check('stop_for_company', 'Follow-ups stop for the whole company when anyone there replies', c.stop_for_company === true, yesNo(c.stop_for_company), 'advice'),
    check('unsubscribe_header', 'One-click unsubscribe header', c.insert_unsubscribe_header === true, yesNo(c.insert_unsubscribe_header)),
    check('unsubscribe_link', 'Unsubscribe link in every email', bodies.length > 0 && bodies.every(hasUnsubscribeLink),
      bodies.some((b) => b.includes(UNSUBSCRIBE_PLACEHOLDER)) ? 'placeholder not replaced' : `${bodies.filter(hasUnsubscribeLink).length} of ${bodies.length} emails`),
    check('html_sent', 'HTML design is sent (text-only off)', c.text_only !== true && c.first_email_text_only !== true,
      c.text_only === true ? 'all emails text-only' : c.first_email_text_only === true ? 'first email text-only' : 'off'),
    check('bounce_protect', 'Bounce protection on', c.disable_bounce_protect !== true, c.disable_bounce_protect === true ? 'disabled' : 'on'),
    check('risky_contacts', 'Risky contacts not allowed', c.allow_risky_contacts !== true, yesNo(c.allow_risky_contacts)),
    check('size', 'Every email under Gmail\'s clipping size, with no embedded images',
      bodies.every((b) => new TextEncoder().encode(b).length < GMAIL_CLIP_BYTES && !/\bsrc\s*=\s*["']?\s*data:/i.test(b)),
      `largest ${Math.ceil(Math.max(0, ...bodies.map((b) => new TextEncoder().encode(b).length)) / 1024)} KB`),
    check('open_tracking', 'Open tracking off (no tracking pixel)', c.open_tracking !== true, yesNo(c.open_tracking), 'advice'),
    check('link_tracking', 'Link tracking off (links are not rewritten)', c.link_tracking !== true, yesNo(c.link_tracking), 'advice'),
  ];
}
