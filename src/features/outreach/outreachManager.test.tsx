import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter } from 'react-router-dom';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { ComplianceTab } from '@/features/outreach/components/ComplianceTab';
import { ContentTab, ImportsTab } from '@/features/outreach/components/ContentTab';
import { EmailPreview } from '@/features/outreach/components/EmailPreview';
import { EMAIL_FRAME_CSP, emailFrameDocument, sanitizeEmailHtml } from '@/features/outreach/emailHtml';
import { FunnelTab } from '@/features/outreach/components/FunnelTab';
import { LeadsTab } from '@/features/outreach/components/LeadsTab';
import { ConsentDialog, RevokeDialog } from '@/features/outreach/components/shared';
import { OutreachManagerPage } from '@/features/outreach/pages/OutreachManagerPage';
import type { ContentReview, FunnelRow, LeadDetail } from '@/features/outreach/services/outreachAdminService';

const api = vi.hoisted(() => ({
  overview: vi.fn(),
  listLeads: vi.fn(),
  leadDetail: vi.fn(),
  listContacts: vi.fn(),
  listContent: vi.fn(),
  preview: vi.fn(),
  listSuppressions: vi.fn(),
  audit: vi.fn(),
  approveLead: vi.fn(),
  recordConsent: vi.fn(),
  revokeConsent: vi.fn(),
  reviewContent: vi.fn(),
  reconcileImport: vi.fn(),
  markForReconciliation: vi.fn(),
  policyChecks: vi.fn(),
  decidePolicy: vi.fn(),
  runQualification: vi.fn(),
  listBatches: vi.fn(),
  createBatch: vi.fn(),
  revokeBatch: vi.fn(),
  recordDoNotCall: vi.fn(),
  listFunnel: vi.fn(),
  setFunnelStage: vi.fn(),
  createCallback: vi.fn(),
}));
vi.mock('@/features/outreach/services/outreachAdminService', () => ({ outreachAdmin: api }));

const LEAD = 'aaaaaaaa-0000-4000-8000-000000000001';
const CONTACT = 'cccccccc-0000-4000-8000-000000000001';
const KEYS = [
  'status_pending_review',
  'score_at_least_60',
  'exactly_one_primary_contact',
  'contact_receiving',
  'contact_verified',
  'email_domain_matches',
  'not_opted_out',
  'not_suppressed',
  'not_internal_test',
];

function detail(failing: string[] = []): LeadDetail {
  return {
    lead: {
      id: LEAD,
      business_name: 'Fixture Roofing',
      status: 'pending_review',
      approved_for_outreach: false,
      is_internal_test: false,
      website: 'javascript:alert(1)',
    },
    contacts: [
      {
        id: CONTACT,
        email: 'owner@fixture-roofing.test',
        full_name: 'Dana',
        job_title: 'Owner',
        is_primary: true,
        verification_status: 'RECEIVING',
        verification_details: 'verified',
        consent_status: 'opted_in',
        active_consent: true,
        suppressed: false,
        is_internal_test: false,
        email_basis: 'documented_consent',
        source_class: 'business_website',
        evidence: [],
      },
    ],
    approvals: [],
    content: [],
    eligibility: {
      primary_contact_id: CONTACT,
      conditions: KEYS.map((key) => ({ key, ok: !failing.includes(key) })),
      email: {
        eligible: false,
        basis: null,
        contact_source_class: 'business_website',
        checks: [
          { key: 'lead_qualified', ok: false },
          { key: 'policy_requirements_verified', ok: false },
        ],
      },
      phone: {
        eligible: true,
        channel: 'manual_call_only',
        checks: [
          { key: 'has_valid_us_phone', ok: true },
          { key: 'not_on_do_not_call', ok: true },
        ],
      },
    },
    phone_do_not_call: false,
  };
}

const OPENING = 'Saw your crew handles 24/7 emergency roof repairs across Tampa.';
function review(overrides: Partial<ContentReview> = {}): ContentReview {
  return {
    id: 'rrrrrrrr-0000-4000-8000-000000000001',
    campaign_id: 'camp',
    contact_id: CONTACT,
    lead_id: LEAD,
    business_name: 'Fixture Roofing',
    business_category: 'Roofer',
    city: 'Tampa',
    state: 'FL',
    website: null,
    rating: 4.8,
    review_count: 120,
    lead_score: 80,
    contact_name: 'Dana',
    job_title: 'Owner',
    email: 'owner@fixture-roofing.test',
    domain: 'fixture-roofing.test',
    personalized_opening: OPENING,
    evidence_used: ['Google profile: 24/7 emergency roof repair'],
    validation_warnings: [],
    word_count: 10,
    recounted_words: 10,
    review_status: 'pending_review',
    reviewed_by: null,
    reviewed_at: null,
    review_notes: null,
    auto_approved: false,
    rule_failures: [],
    email_eligible: true,
    email_basis: 'b2b_policy',
    batch_id: null,
    import_status: 'not_imported',
    instantly_lead_id: null,
    imported_at: null,
    import_error: null,
    import_reserved_at: null,
    needs_reconciliation: false,
    reconcilable: false,
    created_at: '2026-12-10T10:00:00Z',
    is_internal_test: false,
    ...overrides,
  };
}

const counts = {
  pending_review: 1,
  awaiting: 0,
  authorized: 0,
  reserved: 0,
  imported: 0,
  failed: 1,
  reconciliation: 2,
};

beforeEach(() => {
  for (const fn of Object.values(api)) fn.mockReset();
  api.overview.mockResolvedValue({ lead_status: { pending_review: 1 } });
  api.listBatches.mockResolvedValue([]);
  api.listLeads.mockResolvedValue({
    total: 1,
    rows: [
      {
        id: LEAD,
        business_name: 'Fixture Roofing',
        status: 'pending_review',
        approved_for_outreach: false,
        primary_count: 1,
        contact_count: 1,
        primary_contact: null,
      },
    ],
  });
});

async function openLead(user: ReturnType<typeof userEvent.setup>) {
  render(<LeadsTab />);
  await user.click(await screen.findByRole('button', { name: 'Fixture Roofing' }));
  return screen.findByRole('dialog', { name: 'Lead' });
}

describe('lead qualification', () => {
  it('stays disabled while any condition fails, even with notes', async () => {
    const user = userEvent.setup();
    api.leadDetail.mockResolvedValue(detail(['not_opted_out']));
    const drawer = await openLead(user);
    await user.type(within(drawer).getByLabelText('Review notes'), 'Checked everything.');
    expect(within(drawer).getByRole('button', { name: 'Qualify lead' })).toHaveProperty(
      'disabled',
      true
    );
    expect(within(drawer).getByText('Contact has not opted out')).toBeTruthy();
  });

  it('needs notes and a confirmation, then sends only the lead, the primary contact and the notes', async () => {
    const user = userEvent.setup();
    api.leadDetail.mockResolvedValue(detail());
    api.approveLead.mockResolvedValue({ status: 'success' });
    const drawer = await openLead(user);
    const approve = within(drawer).getByRole('button', { name: 'Qualify lead' });
    expect(approve).toHaveProperty('disabled', true);
    await user.type(within(drawer).getByLabelText('Review notes'), 'Consent form on file.');
    await user.click(approve);
    expect(api.approveLead).not.toHaveBeenCalled();
    await user.click(
      within(drawer).getByRole('button', { name: 'Confirm: qualify this business' })
    );
    expect(api.approveLead).toHaveBeenCalledWith(LEAD, CONTACT, 'Consent form on file.');
    await waitFor(() => expect(api.leadDetail).toHaveBeenCalledTimes(2));
    expect(api.listLeads).toHaveBeenCalledTimes(2);
  });

  it('shows the server refusal and reloads the lead', async () => {
    const user = userEvent.setup();
    api.leadDetail.mockResolvedValue(detail());
    api.approveLead.mockRejectedValue(new Error('This lead was already approved.'));
    const drawer = await openLead(user);
    await user.type(within(drawer).getByLabelText('Review notes'), 'Second try.');
    await user.click(within(drawer).getByRole('button', { name: 'Qualify lead' }));
    await user.click(
      within(drawer).getByRole('button', { name: 'Confirm: qualify this business' })
    );
    expect(await within(drawer).findByRole('alert')).toHaveProperty(
      'textContent',
      'This lead was already approved.'
    );
    await waitFor(() => expect(api.leadDetail).toHaveBeenCalledTimes(2));
  });

  it('never turns a scraped javascript: address into a link', async () => {
    const user = userEvent.setup();
    api.leadDetail.mockResolvedValue(detail());
    const drawer = await openLead(user);
    expect(within(drawer).getByText('javascript:alert(1)').closest('a')).toBeNull();
  });
});

describe('consent recording', () => {
  it('opens empty for every contact: nothing typed for one contact carries over to another', async () => {
    const user = userEvent.setup();
    const props = { onClose: () => {}, onSaved: () => {} };
    const { rerender } = render(
      <ConsentDialog contact={{ id: CONTACT, email: 'a@fixture.test' }} {...props} />
    );
    await user.type(
      screen.getByLabelText('Consent statement'),
      'Agreed on the phone to marketing email.'
    );
    await user.type(screen.getByLabelText('Evidence reference'), 'Call 17');
    rerender(<ConsentDialog contact={{ id: LEAD, email: 'b@fixture.test' }} {...props} />);
    expect(screen.getByLabelText('Consent statement')).toHaveProperty('value', '');
    expect(screen.getByLabelText('Evidence reference')).toHaveProperty('value', '');
    expect(screen.getByLabelText('How consent was given')).toHaveProperty('value', '');
    expect(screen.getByRole('button', { name: 'Record consent' })).toHaveProperty('disabled', true);
  });
});

describe('opt-out', () => {
  it('needs a reason and a confirmation, and says Instantly sync is scheduled, not immediate', async () => {
    const user = userEvent.setup();
    const saved = vi.fn();
    api.revokeConsent.mockResolvedValue({ status: 'success' });
    render(
      <RevokeDialog
        contact={{ id: CONTACT, email: 'owner@fixture-roofing.test' }}
        onClose={() => {}}
        onSaved={saved}
      />
    );
    expect(screen.getByText(/normally within 15 minutes/)).toBeTruthy();
    const revoke = screen.getByRole('button', { name: 'Record opt-out' });
    expect(revoke).toHaveProperty('disabled', true);
    await user.type(screen.getByLabelText('Reason'), 'Asked us to stop on the phone.');
    await user.click(revoke);
    await user.click(screen.getByRole('button', { name: 'Confirm: opt out and suppress' }));
    expect(api.revokeConsent).toHaveBeenCalledWith(CONTACT, 'Asked us to stop on the phone.');
    await waitFor(() => expect(saved).toHaveBeenCalled());
  });
});

describe('AI content review', () => {
  async function openReview(user: ReturnType<typeof userEvent.setup>, row: ContentReview) {
    api.listContent.mockResolvedValue({ total: 1, counts, rows: [row] });
    render(<ContentTab />);
    await user.click(await screen.findByRole('button', { name: 'Review' }));
    return screen.findByRole('dialog', { name: 'AI opening review' });
  }

  it('approval needs all three checks and notes, and sends the exact opening that was shown', async () => {
    const user = userEvent.setup();
    api.reviewContent.mockResolvedValue({ status: 'success' });
    const drawer = await openReview(user, review());
    const approve = within(drawer).getByRole('button', { name: 'Approve opening' });
    await user.type(within(drawer).getByLabelText('Review notes'), 'Evidence matches the profile.');
    await user.click(within(drawer).getByLabelText(/grounded in the evidence/));
    await user.click(within(drawer).getByLabelText(/No unsupported claims/));
    expect(approve).toHaveProperty('disabled', true);
    await user.click(within(drawer).getByLabelText(/Does not repeat the PLW pitch/));
    expect(approve).toHaveProperty('disabled', false);
    await user.click(approve);
    await user.click(within(drawer).getByRole('button', { name: 'Confirm: approve opening' }));
    expect(api.reviewContent).toHaveBeenCalledWith({
      reviewId: review().id,
      decision: 'approved',
      notes: 'Evidence matches the profile.',
      expectedOpening: OPENING,
      evidenceGrounded: true,
      noUnsupportedClaims: true,
      noRepeatedPitch: true,
    });
  });

  it('an opening over 25 words or mentioning PLW can only be rejected', async () => {
    const user = userEvent.setup();
    const long = Array.from({ length: 26 }, (_, i) => `word${i}`).join(' ');
    for (const row of [
      review({ personalized_opening: long, recounted_words: 26 }),
      review({ personalized_opening: 'PLW helps roofers like you.' }),
    ]) {
      const drawer = await openReview(user, row);
      await user.type(within(drawer).getByLabelText('Review notes'), 'Not usable.');
      for (const box of within(drawer).getAllByRole('checkbox')) await user.click(box);
      expect(within(drawer).getByRole('button', { name: 'Approve opening' })).toHaveProperty(
        'disabled',
        true
      );
      expect(within(drawer).getByRole('button', { name: 'Reject opening' })).toHaveProperty(
        'disabled',
        false
      );
      cleanup();
    }
  });
});

describe('email preview', () => {
  it('shows the template as inert text: no image, script, form, link, frame or style element is created', async () => {
    const user = userEvent.setup();
    api.preview.mockResolvedValue({
      previewOnly: true,
      template: {
        status: 'available',
        campaignStatus: 'paused',
        variants: [
          {
            subject: 'Quick idea <img src=x onerror=alert(1)>',
            body: `Hi Dana,\n<script>alert(1)</script><img src="https://t.example/p.gif"><a href="javascript:alert(1)">x</a><form></form><iframe></iframe><style>*{}</style>`,
            disabled: false,
            unavailable: ['accountSignature'],
          },
        ],
      },
    });
    const { container } = render(<EmailPreview reviewId={review().id} />);
    await user.click(screen.getByRole('button', { name: 'Show preview' }));
    expect(await screen.findByText(/Preview only — not sent · campaign paused/)).toBeTruthy();
    expect(
      container.querySelectorAll('img, script, a, form, iframe, style, link, object, embed')
    ).toHaveLength(0);
    expect(screen.getByText(/Not available in this preview: accountSignature/)).toBeTruthy();
  });

  it('sanitizes email HTML down to inert layout: no script, handler, form, frame, style or unsafe URL survives', () => {
    const clean = sanitizeEmailHtml(
      `<!--[if mso]><table><tr><td><![endif]-->
      <table role="presentation" width="100%" style="max-width:600px" onclick="alert(1)"><tr><td bgcolor="#fff">
      <p style="color:#0b2249">Hi <custom-tag>there</custom-tag> <o:p>friend</o:p></p>
      <script>alert(1)</script><style>*{}</style><iframe src="https://evil.example"></iframe>
      <form action="https://evil.example"><input name="x"></form><svg><script>alert(2)</script></svg>
      <img src="https://professionallatinoworkers.com/plw-logo.png" alt="PLW" width="76" onerror="alert(3)">
      <img src="data:image/png;base64,AAAA" alt="embedded"><img src="http://plain.example/x.png" alt="plain">
      <a href="javascript:alert(4)">bad</a> <a href=" JaVaScRiPt:alert(5)">bad2</a>
      <a href="https://professionallatinoworkers.com/">site</a> <a href="mailto:hi@plw.example">mail</a>
      <div style="background:url(https://evil.example/bg.png)">bg</div>
      </td></tr></table>`
    );
    const doc = new DOMParser().parseFromString(clean, 'text/html');
    expect(doc.querySelectorAll('script, style, iframe, form, input, svg, custom-tag')).toHaveLength(0);
    expect(clean).not.toMatch(/<!--|onclick|onerror|javascript:|data:|http:\/\/|url\(/i);
    expect(doc.body.textContent).toMatch(/Hi there friend/);
    const imgs = [...doc.querySelectorAll('img')];
    expect(imgs.map((img) => img.getAttribute('src'))).toEqual([
      'https://professionallatinoworkers.com/plw-logo.png',
      null,
      null,
    ]);
    const links = [...doc.querySelectorAll('a')];
    expect(links.map((a) => [a.getAttribute('href'), a.getAttribute('target')])).toEqual([
      [null, '_blank'],
      [null, '_blank'],
      ['https://professionallatinoworkers.com/', '_blank'],
      ['mailto:hi@plw.example', '_blank'],
    ]);
    expect(doc.querySelector('table')?.getAttribute('style')).toBe('max-width:600px');
    expect(doc.querySelector('td')?.getAttribute('bgcolor')).toBe('#fff');
    expect(doc.querySelectorAll('div')[0]?.hasAttribute('style')).toBe(false);
    expect(emailFrameDocument('<p>x</p>')).toContain(
      `<meta http-equiv="Content-Security-Policy" content="${EMAIL_FRAME_CSP}">`
    );
    expect(EMAIL_FRAME_CSP).toMatch(/default-src 'none'; img-src https:\/\/professionallatinoworkers\.com;/);
  });

  it('shows every step as the real email in a sandboxed frame, with plain text, unresolved variables and checks', async () => {
    const user = userEvent.setup();
    const step = (subject: string, html: string, unavailable: string[]) => ({
      delay: 3,
      delayUnit: 'days',
      variants: [{ subject, html, text: html.replace(/<[^>]+>/g, ''), disabled: false, unavailable }],
    });
    api.preview.mockResolvedValue({
      previewOnly: true,
      template: {
        status: 'available',
        campaignStatus: 'paused',
        variants: [],
        valuesFrom: 'instantly_lead',
        steps: [
          step('Quick question about Fixture Roofing', '<p>Hello,</p><script>alert(1)</script><p>Opening</p>', [
            'sendingAccountFirstName',
          ]),
          step('', '<p>Following up</p>', ['companyName']),
        ],
        checks: [
          { key: 'stop_on_reply', label: 'Follow-ups stop when the lead replies', value: 'on', state: 'ok' },
          { key: 'unsubscribe_link', label: 'Unsubscribe link in every email', value: 'placeholder not replaced', state: 'attention' },
          { key: 'open_tracking', label: 'Open tracking off (no tracking pixel)', value: 'on', state: 'advice' },
        ],
      },
    });
    const { container } = render(<EmailPreview reviewId={review().id} />);
    await user.click(screen.getByRole('button', { name: 'Show preview' }));

    const frame = await screen.findByTitle('Email as the recipient sees it');
    expect(frame.getAttribute('sandbox')).toBe('allow-same-origin');
    expect(frame.getAttribute('srcdoc')).toContain('<p>Opening</p>');
    expect(frame.getAttribute('srcdoc')).not.toContain('<script');
    expect(frame.style.width).toBe('632px');
    expect(container.querySelectorAll('script, iframe')).toHaveLength(1);
    expect(screen.getByText(/Subject: Quick question about Fixture Roofing/)).toBeTruthy();
    expect(screen.getByText(/variables as stored in Instantly\. Instantly delay setting for this step: 3 days\./)).toBeTruthy();
    expect(screen.getByText(/Filled by Instantly from the sending account's Sender Name: sendingAccountFirstName/)).toBeTruthy();

    await user.click(screen.getByRole('button', { name: 'Mobile' }));
    expect(screen.getByTitle('Email as the recipient sees it').style.width).toBe('375px');

    await user.click(screen.getByRole('button', { name: 'Follow-up 1' }));
    expect(screen.getByText(/empty: Instantly reuses the previous step's subject/)).toBeTruthy();
    expect(screen.getByText('No value for this lead: companyName')).toBeTruthy();

    await user.click(screen.getByRole('button', { name: 'Plain text' }));
    expect(screen.queryByTitle('Email as the recipient sees it')).toBeNull();
    expect(screen.getByText('Following up')).toBeTruthy();

    const checks = within(screen.getByText('Campaign settings (read from Instantly)').parentElement as HTMLElement);
    expect(checks.getByText('Fix before sending')).toBeTruthy();
    expect(checks.getByText('Recommended')).toBeTruthy();
    expect(checks.getByText('placeholder not replaced')).toBeTruthy();
  });
});

describe('imports', () => {
  it('requires operator confirmation before recovering a stale reservation', async () => {
    const user = userEvent.setup();
    const reservationId = '11111111-0000-4000-8000-000000000011';
    api.markForReconciliation.mockResolvedValue({});
    api.listContent.mockResolvedValue({
      total: 2,
      counts,
      rows: [
        review({
          id: 'rrrrrrrr-0000-4000-8000-000000000002',
          business_name: 'Failed Co',
          review_status: 'approved',
          import_status: 'import_failed',
          import_error: 'Instantly timeout',
          needs_reconciliation: true,
          reconcilable: true,
        }),
        review({
          id: 'rrrrrrrr-0000-4000-8000-000000000003',
          business_name: 'Stuck Co',
          review_status: 'approved',
          import_status: 'importing',
          import_reservation_id: reservationId,
          import_reserved_at: '2026-12-10T10:00:00Z',
          needs_reconciliation: true,
          reconcilable: false,
        }),
      ],
    });
    render(<ImportsTab />);
    expect(await screen.findByText('Failed Co')).toBeTruthy();
    expect(screen.getAllByRole('button', { name: 'Reconcile with Instantly…' })).toHaveLength(1);
    expect(screen.getByText(reservationId)).toBeTruthy();
    await user.click(screen.getByRole('button', { name: 'Mark for Reconciliation' }));
    const confirm = screen.getByRole('button', { name: 'Confirm recovery' });
    expect((confirm as HTMLButtonElement).disabled).toBe(true);
    await user.type(screen.getByLabelText('Original n8n execution ID'), '203');
    await user.type(screen.getByLabelText('Recovery reason'), 'Stopped after reservation');
    expect((confirm as HTMLButtonElement).disabled).toBe(true);
    await user.click(
      screen.getByRole('checkbox', {
        name: /original n8n execution is no longer running/,
      })
    );
    await user.click(confirm);
    expect(api.markForReconciliation).toHaveBeenCalledExactlyOnceWith({
      reviewId: 'rrrrrrrr-0000-4000-8000-000000000003',
      reservationId,
      executionId: '203',
      reason: 'Stopped after reservation',
      executionStopped: true,
    });
    expect(screen.queryByRole('button', { name: /retry|launch|resume|send/i })).toBeNull();
  });
});

describe('compliance', () => {
  const row = {
    key: 'requirement:instantly_policy',
    kind: 'requirement' as const,
    label: 'Instantly acceptable use and cold-email policy',
    status: 'unverified' as const,
    required: true,
    decidable: true,
    records: 0,
    evidence_reference: null,
    notes: null,
    decided_by: null,
    decided_at: null,
  };

  it('says outreach is blocked and verifying needs evidence, notes and a confirmation', async () => {
    const user = userEvent.setup();
    api.policyChecks.mockResolvedValue({
      ready: false,
      rows: [row, { ...row, key: 'contact_source:unknown', kind: 'contact_source', label: 'Unknown source', decidable: false, records: 3 }],
    });
    api.decidePolicy.mockResolvedValue({ requirements_ready: false });
    render(<ComplianceTab />);
    expect(await screen.findByText('Email outreach is blocked')).toBeTruthy();
    expect(screen.getByText('Never allowed')).toBeTruthy();
    await user.click(screen.getByRole('button', { name: 'Decide' }));
    const dialog = await screen.findByRole('dialog', { name: 'Policy decision' });
    const save = within(dialog).getByRole('button', { name: 'Save decision' });
    await user.type(within(dialog).getByLabelText('Notes'), 'Read the AUP.');
    expect(save).toHaveProperty('disabled', true);
    await user.type(within(dialog).getByLabelText('Evidence reference'), 'Instantly AUP, 2026-12-15');
    await user.click(save);
    expect(api.decidePolicy).not.toHaveBeenCalled();
    await user.click(within(dialog).getByRole('button', { name: 'Confirm: mark verified' }));
    expect(api.decidePolicy).toHaveBeenCalledExactlyOnceWith({
      key: 'requirement:instantly_policy',
      status: 'verified',
      evidenceReference: 'Instantly AUP, 2026-12-15',
      notes: 'Read the AUP.',
    });
  });

  it('un-verifying (the emergency stop) needs notes but no evidence', async () => {
    const user = userEvent.setup();
    api.policyChecks.mockResolvedValue({ ready: true, rows: [{ ...row, status: 'verified' }] });
    api.decidePolicy.mockResolvedValue({ requirements_ready: false });
    render(<ComplianceTab />);
    await user.click(await screen.findByRole('button', { name: 'Decide' }));
    const dialog = await screen.findByRole('dialog', { name: 'Policy decision' });
    await user.click(within(dialog).getByLabelText(/unverified/));
    await user.type(within(dialog).getByLabelText('Notes'), 'Provider changed terms.');
    await user.click(within(dialog).getByRole('button', { name: 'Save decision' }));
    await user.click(within(dialog).getByRole('button', { name: 'Confirm: mark unverified' }));
    expect(api.decidePolicy).toHaveBeenCalledWith(expect.objectContaining({ status: 'unverified', evidenceReference: '' }));
  });
});

describe('lead email and phone decisions', () => {
  it('shows the separate email and phone checklists and records a do-not-call only with a reason and confirmation', async () => {
    const user = userEvent.setup();
    api.leadDetail.mockResolvedValue(detail());
    api.recordDoNotCall.mockResolvedValue({ status: 'success' });
    const drawer = await openLead(user);
    expect(within(drawer).getByRole('list', { name: 'Email eligibility' })).toBeTruthy();
    expect(within(drawer).getByText(/Every provider and legal requirement verified/)).toBeTruthy();
    expect(within(drawer).getByRole('list', { name: 'Phone eligibility' })).toBeTruthy();
    const dnc = within(drawer).getByRole('button', { name: 'Record do-not-call' });
    expect(dnc).toHaveProperty('disabled', true);
    await user.type(within(drawer).getByLabelText('Do-not-call reason'), 'Asked not to be called.');
    await user.click(dnc);
    await user.click(within(drawer).getByRole('button', { name: 'Confirm: never call this number' }));
    expect(api.recordDoNotCall).toHaveBeenCalledExactlyOnceWith(LEAD, 'Asked not to be called.');
  });

  it('runs the automated qualification and reports the result', async () => {
    const user = userEvent.setup();
    api.runQualification.mockResolvedValue({ checked: 7, qualified: 4 });
    render(<LeadsTab />);
    await user.click(await screen.findByRole('button', { name: 'Run qualification' }));
    expect(await screen.findByText('Checked 7 waiting leads; 4 qualified.')).toBeTruthy();
  });
});

describe('content validation', () => {
  it('marks automatic approvals and explains why a flagged opening needs a person', async () => {
    const user = userEvent.setup();
    api.listContent.mockResolvedValue({
      total: 1,
      counts,
      rows: [review({ rule_failures: ['promotional_language', 'unsupported_number'] })],
    });
    render(<ContentTab />);
    expect(await screen.findByText('2 flagged')).toBeTruthy();
    await user.click(screen.getByRole('button', { name: 'Review' }));
    const drawer = await screen.findByRole('dialog', { name: 'AI opening review' });
    const reasons = within(drawer).getByRole('list', { name: 'Why this needs a person' });
    expect(within(reasons).getAllByRole('listitem')).toHaveLength(2);
  });
});

describe('import batches', () => {
  it('authorizes only selected, email-eligible openings, with hours, notes and a confirmation', async () => {
    const user = userEvent.setup();
    api.createBatch.mockResolvedValue({ batch_id: 'b', items: 1, expires_at: '2026-12-15T20:00:00Z' });
    api.listContent.mockResolvedValue({
      total: 2,
      counts,
      rows: [
        review({ review_status: 'approved' }),
        review({ id: 'rrrrrrrr-0000-4000-8000-000000000009', business_name: 'Opted Out Co', review_status: 'approved', email_eligible: false }),
      ],
    });
    render(<ImportsTab />);
    await user.click(await screen.findByRole('tab', { name: /Awaiting batch/ }));
    const authorize = await screen.findByRole('button', { name: /Authorize batch \(0\/25\)/ });
    expect(authorize).toHaveProperty('disabled', true);
    expect(screen.getByRole('checkbox', { name: /Opted Out Co/ })).toHaveProperty('disabled', true);
    await user.click(screen.getByRole('checkbox', { name: /Fixture Roofing/ }));
    await user.click(screen.getByRole('button', { name: /Authorize batch \(1\/25\)/ }));
    const dialog = await screen.findByRole('dialog', { name: 'Authorize import batch' });
    await user.type(within(dialog).getByLabelText('Notes'), 'First batch, owner approved.');
    await user.click(within(dialog).getByRole('button', { name: 'Authorize batch' }));
    await user.click(within(dialog).getByRole('button', { name: 'Confirm: authorize 1 opening' }));
    expect(api.createBatch).toHaveBeenCalledExactlyOnceWith({
      reviewIds: [review().id],
      expiresHours: 4,
      notes: 'First batch, owner approved.',
    });
  });

  it('revokes the active batch only with a reason and a confirmation', async () => {
    const user = userEvent.setup();
    api.listContent.mockResolvedValue({ total: 0, counts, rows: [] });
    api.revokeBatch.mockResolvedValue({ in_flight: 0, imported: 0 });
    api.listBatches.mockResolvedValue([
      {
        id: 'bbbbbbbb-0000-4000-8000-000000000001',
        created_by: 'admin-1',
        created_at: '2026-12-15T10:00:00Z',
        expires_at: '2026-12-15T14:00:00Z',
        notes: 'First batch.',
        revoked_by: null,
        revoked_at: null,
        revoke_reason: null,
        state: 'active',
        items: [{ review_id: review().id, business_name: 'Fixture Roofing', email: 'owner@fixture-roofing.test', review_status: 'approved', import_status: 'not_imported' }],
      },
    ]);
    render(<ImportsTab />);
    await user.click(await screen.findByRole('button', { name: 'Revoke batch' }));
    const dialog = await screen.findByRole('dialog', { name: 'Revoke import batch' });
    await user.type(within(dialog).getByLabelText('Reason'), 'A reply asked us to stop.');
    await user.click(within(dialog).getByRole('button', { name: 'Revoke batch' }));
    await user.click(within(dialog).getByRole('button', { name: 'Confirm: stop this batch now' }));
    expect(api.revokeBatch).toHaveBeenCalledExactlyOnceWith('bbbbbbbb-0000-4000-8000-000000000001', 'A reply asked us to stop.');
  });
});

describe('funnel', () => {
  const reply = { received_at: '2026-12-16T17:00:00Z', subject: 'Re: Quick question', snippet: 'Yes, call me tomorrow at 10.',
    unibox_url: 'https://app.instantly.ai/app/unibox?thread=1', signal: 'reply' as const };
  const checks = ['has_valid_us_phone', 'us_business', 'not_internal_test', 'not_on_do_not_call', 'not_on_call_center_do_not_call'];
  const funnelRow = (extra: Partial<FunnelRow> = {}): FunnelRow => ({
    contact_id: CONTACT, lead_id: LEAD, business_name: 'Fixture Roofing', email: 'owner@fixture-roofing.test', full_name: 'Dana',
    city: 'Tampa', state: 'FL', stage: 'replied', needs_decision: true, is_internal_test: false, emailed: true, suppressed: false,
    opted_out: false, reply_count: 1, replies: [reply], decisions: [],
    call: { eligible: true, phone: '8135550100', channel: 'manual_call_only', checks: checks.map((key) => ({ key, ok: true })) },
    callback: null, ...extra,
  });
  const page = (rows: FunnelRow[], unmatched: (typeof reply & { email: string })[] = []) => ({
    total: rows.length, rows, unmatched,
    counts: { needs_decision: 1, replied: 1, interested: 0, qualifying: 0, not_interested: 0, call_agreed: 0 },
  });

  it('shows replies with only Instantly links; "not interested" warns it is an email opt-out and needs a confirmation', async () => {
    const user = userEvent.setup();
    api.listFunnel.mockResolvedValue(page([funnelRow()], [{ ...reply, email: 'stranger@elsewhere.test', snippet: 'Who is this?',
      unibox_url: 'https://evil.test/?app.instantly.ai' }]));
    api.setFunnelStage.mockResolvedValue({ status: 'success' });
    render(<FunnelTab />);
    expect(await screen.findByText('Yes, call me tomorrow at 10.')).toBeTruthy();
    expect(api.listFunnel).toHaveBeenCalledWith({ stage: 'needs_decision', page: 1 });
    expect(screen.getAllByRole('link', { name: 'Open in Instantly' })).toHaveLength(1);
    expect(screen.getByText('stranger@elsewhere.test')).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Add qualification note' })).toHaveProperty('disabled', true);
    await user.click(screen.getByRole('button', { name: 'Not interested' }));
    const dialog = await screen.findByRole('dialog', { name: 'Not interested' });
    expect(within(dialog).getByText(/records an email opt-out/)).toBeTruthy();
    await user.type(within(dialog).getByLabelText('Notes'), 'Said they are all set.');
    await user.click(within(dialog).getByRole('button', { name: 'Save' }));
    expect(api.setFunnelStage).not.toHaveBeenCalled();
    await user.click(within(dialog).getByRole('button', { name: 'Confirm: opt out of email' }));
    expect(api.setFunnelStage).toHaveBeenCalledExactlyOnceWith(CONTACT, 'not_interested', 'Said they are all set.');
  });

  it('never continues by email with someone who opted out; an open callback cannot be doubled', async () => {
    api.listFunnel.mockResolvedValue(page([funnelRow({ stage: 'interested', suppressed: true,
      callback: { prospect_id: LEAD, followup_id: CONTACT, due_at: '2026-12-17T18:00:00Z', phone: '+18135550100', completed: false } })]));
    render(<FunnelTab />);
    expect(await screen.findByText('opted out of email')).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Interested' })).toHaveProperty('disabled', true);
    expect(screen.getByRole('button', { name: 'Add qualification note' })).toHaveProperty('disabled', true);
    expect(screen.getByRole('button', { name: 'Agreed to a call' })).toHaveProperty('disabled', true);
    expect(screen.getByText(/Callback for Alejandro: .* \+18135550100 \(open\)/)).toBeTruthy();
  });

  it('a callback needs the agreed Pacific time, notes and a confirmation; the server decides phone eligibility', async () => {
    const user = userEvent.setup();
    api.listFunnel.mockResolvedValue(page([funnelRow({
      call: { eligible: false, phone: null, channel: 'manual_call_only', checks: checks.map((key) => ({ key, ok: key !== 'has_valid_us_phone' })) },
    })]));
    api.createCallback.mockRejectedValue(new Error('This number cannot be called: it must be a valid US number of a US business, not an internal test, and on neither do-not-call list.'));
    render(<FunnelTab />);
    expect(await screen.findByText(/Listed number cannot be called \(has valid us phone\)/)).toBeTruthy();
    await user.click(screen.getByRole('button', { name: 'Agreed to a call' }));
    const dialog = await screen.findByRole('dialog', { name: 'Agreed to a call' });
    const create = within(dialog).getByRole('button', { name: 'Create callback' });
    await user.type(within(dialog).getByLabelText('Notes for Alejandro'), 'Wants a quote for a new website.');
    expect(create).toHaveProperty('disabled', true);
    fireEvent.change(within(dialog).getByLabelText('Agreed call time (US Pacific)'), { target: { value: '2026-12-20T10:00' } });
    await user.type(within(dialog).getByLabelText('Number the prospect gave (optional)'), '(813) 555-0104');
    await user.click(create);
    await user.click(within(dialog).getByRole('button', { name: 'Confirm: callback for Alejandro' }));
    expect(api.createCallback).toHaveBeenCalledExactlyOnceWith({ contactId: CONTACT, dueAt: '2026-12-20T18:00:00.000Z',
      phone: '(813) 555-0104', notes: 'Wants a quote for a new website.' });
    expect(await within(dialog).findByRole('alert')).toHaveProperty('textContent', expect.stringMatching(/cannot be called/));
  });
});

describe('page', () => {
  it('shows no data in demo mode and calls nothing', () => {
    render(
      <MemoryRouter initialEntries={['/admin/outreach?tab=leads']}>
        <OutreachManagerPage />
      </MemoryRouter>
    );
    expect(screen.getByText('Not available in demo mode')).toBeTruthy();
    expect(api.listLeads).not.toHaveBeenCalled();
    expect(screen.getByRole('tab', { name: 'Leads' })).toHaveProperty('ariaSelected', 'true');
  });
});
