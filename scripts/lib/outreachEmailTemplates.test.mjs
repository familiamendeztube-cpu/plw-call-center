// The Instantly email templates in instantly/, which the owner pastes into the campaign, and the read-only
// campaign checks the Outreach Manager shows. No network, no email.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { UNSUBSCRIBE_PLACEHOLDER, campaignChecks, htmlToText } from '../../supabase/functions/outreach-admin/instantly.js';

const read = (name) => readFileSync(new URL(`../../instantly/${name}`, import.meta.url), 'utf8');
const TEMPLATES = { initial: read('step-1-initial.html'), followUp: read('step-2-follow-up.html') };
const ADDRESS = 'Professional Latino Workers (PLW), 6725 Sunset Blvd, Los Angeles, CA 90028';
// Instantly variables: a lead field, Workflow 03's two custom variables (the opening, and since 2026-12-30 the trade
// paragraph), and two sending-account system variables.
const KNOWN_VARIABLES = ['companyName', 'personalizedOpening', 'tradeLine', 'sendingAccountFirstName', 'sendingAccountName'];

test('both templates carry the advertisement notice, postal address, both opt-outs and only known variables', () => {
  for (const [name, html] of Object.entries(TEMPLATES)) {
    const text = htmlToText(html);
    assert.ok(text.includes(`This email is an advertisement from ${ADDRESS}.`), name);
    assert.equal(html.split(UNSUBSCRIBE_PLACEHOLDER).length, 2, `${name}: one placeholder for Instantly's unsubscribe link`);
    assert.ok(text.includes('or reply “unsubscribe”.'), name);
    const variables = [...html.matchAll(/\{\{\s*([^}]*?)\s*\}\}/g)].map((m) => m[1]);
    assert.deepEqual(variables.filter((v) => !KNOWN_VARIABLES.includes(v)), [], name);
    assert.ok(variables.includes('sendingAccountFirstName') && variables.includes('sendingAccountName'), name);
  }
  assert.ok(TEMPLATES.initial.includes('{{personalizedOpening}}'));
  assert.ok(TEMPLATES.initial.indexOf('{{personalizedOpening}}') < TEMPLATES.initial.indexOf('{{tradeLine}}'), 'the trade paragraph follows the opening');
});

test('email-safe markup: inline styles only, one hosted logo, no scripts or embedded images, far below Gmail clipping', () => {
  for (const [name, html] of Object.entries(TEMPLATES)) {
    assert.doesNotMatch(html, /<(script|style|form|iframe|link|meta|video|svg|head|body)\b/i, name);
    assert.doesNotMatch(html, /data:|javascript:|\bclass=/i, name);
    assert.ok(Buffer.byteLength(html) < 20 * 1024, `${name}: ${Buffer.byteLength(html)} bytes`);
    assert.match(html, /max-width:600px/, name);
    const images = [...html.matchAll(/<img\b[^>]*>/gi)].map((m) => m[0]);
    assert.equal(images.length, 1, name);
    assert.match(images[0], /src="https:\/\/professionallatinoworkers\.com\/plw-logo\.png"/);
    assert.match(images[0], /width="88" height="79" alt="Professional Latino Workers \(PLW\)"/);
    const hrefs = [...html.matchAll(/href="([^"]*)"/g)].map((m) => m[1]);
    assert.deepEqual([...new Set(hrefs)], ['https://professionallatinoworkers.com/'], name);
  }
});

test('the initial email names every included service and asks for a demo; the follow-up is shorter', () => {
  const initial = htmlToText(TEMPLATES.initial);
  const followUp = htmlToText(TEMPLATES.followUp);
  for (const phrase of ['24/7 bilingual AI receptionist in English and Spanish', "Answers your customers' calls",
    'Schedules appointments', 'A professional business website, included at no additional cost',
    'Two promotional videos per week, also included']) {
    assert.ok(initial.includes(phrase), phrase);
  }
  assert.ok(initial.includes('Would a short demo be helpful? Just reply “Demo”'));
  assert.ok(followUp.includes('website at no additional cost, plus two promotional videos per week'));
  assert.ok(followUp.length < initial.length * 0.8, `${followUp.length} vs ${initial.length}`);
  // No prices, discounts, guarantees or urgency: none of it is verified.
  assert.doesNotMatch(initial + followUp, /\$|%|\bfree\b|guarantee|discount|limited time|\bnever miss\b/i);
});

const READY = {
  status: 2, email_list: ['jordan@mail.plw-fixture.invalid'], daily_limit: 5, stop_on_reply: true, stop_for_company: true,
  insert_unsubscribe_header: true, text_only: false, first_email_text_only: false, disable_bounce_protect: false,
  allow_risky_contacts: false, open_tracking: false, link_tracking: false,
};
const sequence = (bodies) => [{ steps: bodies.map((body, i) => ({ type: 'email', delay: 3, delay_unit: 'days',
  variants: [{ subject: i ? '' : 'Quick question about {{companyName}}', body }] })) }];
const withLink = (html) => html.replace(UNSUBSCRIBE_PLACEHOLDER, '<a href="https://track.fixture.invalid/u/1">unsubscribe here</a>');

test("with Instantly's unsubscribe link in place and the planned settings, every campaign check passes", () => {
  const checks = campaignChecks({ ...READY, sequences: sequence([withLink(TEMPLATES.initial), withLink(TEMPLATES.followUp)]) });
  assert.deepEqual(checks.filter((c) => c.state !== 'ok'), []);
  assert.match(checks.find((c) => c.key === 'size').value, /^largest [1-9] KB$/);

  // Pasted as is, one placeholder is enough to block.
  const raw = campaignChecks({ ...READY, sequences: sequence([withLink(TEMPLATES.initial), TEMPLATES.followUp]) });
  assert.deepEqual(raw.filter((c) => c.state !== 'ok').map((c) => [c.key, c.value]), [['unsubscribe_link', 'placeholder not replaced']]);

  // A link inserted as a variable, or with markup inside the link, counts too; a disabled variant is ignored.
  const variants = campaignChecks({ ...READY, sequences: [{ steps: [{ variants: [
    { subject: 's', body: '<p>Bye: {{unsubscribe_url}}</p>' },
    { subject: 's', body: '<a href="https://x.invalid/q"><span>Unsubscribe</span></a>' },
    { subject: 's', body: 'no link at all', v_disabled: true },
  ] }] }] });
  assert.equal(variants.find((c) => c.key === 'unsubscribe_link').state, 'ok');
});

test('settings that break the launch plan are flagged; recommendations are only advice', () => {
  const states = Object.fromEntries(campaignChecks({
    status: 1, daily_limit: 100, stop_on_reply: false, text_only: true, disable_bounce_protect: true, allow_risky_contacts: true,
    open_tracking: true, link_tracking: true, insert_unsubscribe_header: false,
    sequences: [{ steps: [{ variants: [{ subject: 's', body: `<img src="data:image/png;base64,${'A'.repeat(1000)}">` }] }] }],
  }).map((c) => [c.key, c.state]));
  assert.deepEqual(states, {
    not_sending: 'attention', sending_accounts: 'attention', daily_limit: 'attention', stop_on_reply: 'attention',
    stop_for_company: 'advice', unsubscribe_header: 'attention', unsubscribe_link: 'attention', html_sent: 'attention',
    bounce_protect: 'attention', risky_contacts: 'attention', size: 'attention', open_tracking: 'advice', link_tracking: 'advice',
  });
  const empty = Object.fromEntries(campaignChecks({}).map((c) => [c.key, c.state]));
  assert.equal(empty.not_sending, 'attention', 'an unknown status never counts as paused');
  assert.equal(empty.unsubscribe_link, 'attention', 'no emails means no unsubscribe link');
});
