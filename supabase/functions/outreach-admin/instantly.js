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

const ENTITIES = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: ' ', '#39': "'" };

/**
 * The template body as plain text. Tags (and with them every src, href, form and script) are
 * removed, so nothing in a preview can load or run; the browser only ever renders the text.
 */
export function htmlToText(html) {
  return String(html ?? '')
    .replace(/<!--[\s\S]*?-->/g, '')
    .replace(/<(script|style|head|title|template|noscript|iframe|object|embed|svg|math|form)\b[\s\S]*?<\/\1\s*>/gi, '')
    .replace(/<br\s*\/?>/gi, '\n')
    .replace(/<\/(p|div|li|tr|h[1-6]|blockquote|table|section)\s*>/gi, '\n')
    .replace(/<[^>]*>?/g, '')
    .replace(/&(#x[0-9a-f]+|#[0-9]+|[a-z0-9]+);/gi, (match, name) => {
      const lower = name.toLowerCase();
      if (lower.startsWith('#x')) return String.fromCodePoint(parseInt(lower.slice(2), 16) || 32);
      if (lower.startsWith('#') && lower !== '#39') return String.fromCodePoint(Number(lower.slice(1)) || 32);
      return ENTITIES[lower] ?? match;
    })
    .replace(/[ \t]+\n/g, '\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

const CAMPAIGN_STATUS = { 0: 'draft', 1: 'active', 2: 'paused', 3: 'completed', 4: 'running_subsequences', '-1': 'accounts_unhealthy', '-2': 'bounce_protect', '-99': 'suspended' };

/** First step of the campaign's first sequence, every variant as plain text. */
export function campaignTemplate(campaign) {
  const step = campaign?.sequences?.[0]?.steps?.[0];
  const variants = Array.isArray(step?.variants) ? step.variants : [];
  return {
    campaignStatus: CAMPAIGN_STATUS[String(campaign?.status)] ?? 'unknown',
    variants: variants.slice(0, 5).map((variant) => ({
      subject: htmlToText(variant?.subject),
      body: htmlToText(variant?.body),
      disabled: variant?.v_disabled === true,
    })),
  };
}

/** Fills the variables we know; any other {{variable}} becomes [unavailable: name]. */
export function fillTemplate(text, values) {
  const unavailable = new Set();
  const filled = String(text).replace(/\{\{\s*([A-Za-z0-9_.]+)\s*\}\}/g, (_, name) => {
    const value = values[name];
    if (typeof value === 'string' && value.trim()) return value;
    unavailable.add(name);
    return `[unavailable: ${name}]`;
  });
  return { text: filled, unavailable: [...unavailable] };
}
