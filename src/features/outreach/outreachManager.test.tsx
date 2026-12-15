import { render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter } from 'react-router-dom';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { ContentTab, EmailPreview, ImportsTab } from '@/features/outreach/components/ContentTab';
import { LeadsTab } from '@/features/outreach/components/LeadsTab';
import { ConsentDialog, RevokeDialog } from '@/features/outreach/components/shared';
import { OutreachManagerPage } from '@/features/outreach/pages/OutreachManagerPage';
import type { ContentReview, LeadDetail } from '@/features/outreach/services/outreachAdminService';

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
  'active_consent',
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
        evidence: [],
      },
    ],
    approvals: [],
    content: [],
    eligibility: {
      primary_contact_id: CONTACT,
      conditions: KEYS.map((key) => ({ key, ok: !failing.includes(key) })),
    },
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
  reserved: 0,
  imported: 0,
  failed: 1,
  reconciliation: 2,
};

beforeEach(() => {
  for (const fn of Object.values(api)) fn.mockReset();
  api.overview.mockResolvedValue({ lead_status: { pending_review: 1 } });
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

describe('lead approval', () => {
  it('stays disabled while any condition fails, even with notes', async () => {
    const user = userEvent.setup();
    api.leadDetail.mockResolvedValue(detail(['active_consent']));
    const drawer = await openLead(user);
    await user.type(within(drawer).getByLabelText('Review notes'), 'Checked everything.');
    expect(within(drawer).getByRole('button', { name: 'Approve lead' })).toHaveProperty(
      'disabled',
      true
    );
    expect(within(drawer).getByText('Active, documented email marketing consent')).toBeTruthy();
  });

  it('needs notes and a confirmation, then sends only the lead, the primary contact and the notes', async () => {
    const user = userEvent.setup();
    api.leadDetail.mockResolvedValue(detail());
    api.approveLead.mockResolvedValue({ status: 'success' });
    const drawer = await openLead(user);
    const approve = within(drawer).getByRole('button', { name: 'Approve lead' });
    expect(approve).toHaveProperty('disabled', true);
    await user.type(within(drawer).getByLabelText('Review notes'), 'Consent form on file.');
    await user.click(approve);
    expect(api.approveLead).not.toHaveBeenCalled();
    await user.click(
      within(drawer).getByRole('button', { name: 'Confirm: approve lead for outreach' })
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
    await user.click(within(drawer).getByRole('button', { name: 'Approve lead' }));
    await user.click(
      within(drawer).getByRole('button', { name: 'Confirm: approve lead for outreach' })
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

describe('consent revocation', () => {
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
    const revoke = screen.getByRole('button', { name: 'Revoke consent' });
    expect(revoke).toHaveProperty('disabled', true);
    await user.type(screen.getByLabelText('Reason'), 'Asked us to stop on the phone.');
    await user.click(revoke);
    await user.click(screen.getByRole('button', { name: 'Confirm: revoke and suppress' }));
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
      document.body.innerHTML = '';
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
