import { useRef, useState } from 'react';
import { Check, X } from 'lucide-react';
import { useAsync } from '@/app/useAsync';
import { Badge } from '@/components/ui/Badge';
import { Button } from '@/components/ui/Button';
import { Dialog } from '@/components/ui/Dialog';
import { Panel } from '@/components/ui/Panel';
import { TextField } from '@/components/ui/TextField';
import {
  ConfirmButton,
  ConsentDialog,
  ErrorLine,
  Loaded,
  Pager,
  RevokeDialog,
  SafeLink,
  TextArea,
} from '@/features/outreach/components/shared';
import { fmt, useWrite, words } from '@/features/outreach/outreachHelpers';
import {
  outreachAdmin,
  type LeadContact,
  type LeadDetail,
} from '@/features/outreach/services/outreachAdminService';

const CONDITION_LABELS: Record<string, string> = {
  status_pending_review: 'Lead is pending review and not yet qualified',
  score_at_least_60: 'Lead score is 60 or higher',
  exactly_one_primary_contact: 'Exactly one primary contact',
  contact_receiving: 'Primary contact email is RECEIVING',
  contact_verified: 'Primary contact email is verified',
  email_domain_matches: 'Email is on the business domain',
  not_opted_out: 'Contact has not opted out',
  not_suppressed: 'Address is not on the suppression list',
  not_internal_test: 'Not an internal test record',
};

// The database's email decision (email_outreach.email_eligibility). Consent is shown, not required:
// either documented consent or the B2B policy basis is enough, and every requirement must be verified.
const EMAIL_LABELS: Record<string, string> = {
  lead_qualified: 'Lead is qualified',
  not_internal_test: 'Not an internal test record',
  single_primary_contact: 'The only primary contact',
  contact_verified: 'Email is RECEIVING and verified',
  email_domain_matches: 'Email is on the business domain',
  not_suppressed: 'Not suppressed',
  not_opted_out: 'Not opted out',
  policy_requirements_verified: 'Every provider and legal requirement verified (Compliance)',
  documented_consent: 'Documented consent on file (optional basis)',
  lead_source_permitted: 'Lead source verified (B2B basis)',
  contact_source_permitted: 'Contact source verified (B2B basis)',
  us_business: 'US business (B2B basis)',
  eligibility_basis: 'Has a basis: documented consent, or all three B2B checks',
};
const PHONE_LABELS: Record<string, string> = {
  has_valid_us_phone: 'Valid US phone number',
  us_business: 'US business',
  not_internal_test: 'Not an internal test record',
  not_on_do_not_call: 'Not on the do-not-call list',
};

function Checklist({ label, checks, labels }: { label: string; checks: { key: string; ok: boolean }[]; labels: Record<string, string> }) {
  return (
    <ul className="mt-2 flex flex-col gap-1" aria-label={label}>
      {checks.map((check) => (
        <li key={check.key} className="flex items-center gap-2">
          {check.ok ? (
            <Check size={16} className="text-success-600" aria-label="met" />
          ) : (
            <X size={16} className="text-danger-600" aria-label="not met" />
          )}
          <span>{labels[check.key] ?? check.key}</span>
        </li>
      ))}
    </ul>
  );
}

export function LeadsTab() {
  const [search, setSearch] = useState('');
  const [status, setStatus] = useState('');
  const [approval, setApproval] = useState('');
  const [consent, setConsent] = useState('');
  const [page, setPage] = useState(1);
  const [openLead, setOpenLead] = useState<string | null>(null);
  const { state, reload } = useAsync(
    () => outreachAdmin.listLeads({ search: search.trim(), status, approval, consent, page }),
    [search, status, approval, consent, page]
  );
  // Lead statuses are free text set by the workflows: offer the ones that exist.
  const statuses = useAsync(
    () => outreachAdmin.overview().then((overview) => Object.keys(overview.lead_status)),
    []
  );
  const filter = (set: (value: string) => void) => (value: string) => {
    set(value);
    setPage(1);
  };
  const [qualified, setQualified] = useState<string | null>(null);
  const qualify = useWrite(reload);
  const runQualification = () =>
    qualify.run(async () => {
      const result = await outreachAdmin.runQualification();
      setQualified(`Checked ${result.checked} waiting leads; ${result.qualified} qualified.`);
    });

  return (
    <Panel className="overflow-hidden">
      <div className="flex flex-wrap items-end gap-3 border-b border-neutral-200 p-4">
        <TextField
          label="Search"
          placeholder="Business, city, domain, contact…"
          value={search}
          maxLength={100}
          onChange={(event) => filter(setSearch)(event.target.value)}
          className="min-w-[min(100%,16rem)] flex-1"
        />
        <Select
          label="Status"
          value={status}
          onChange={filter(setStatus)}
          options={statuses.state.status === 'ready' ? statuses.state.data : []}
        />
        <Select
          label="Approval"
          value={approval}
          onChange={filter(setApproval)}
          options={['approved', 'not_approved']}
        />
        <Select
          label="Consent"
          value={consent}
          onChange={filter(setConsent)}
          options={['active', 'opted_in', 'opted_out', 'unknown']}
        />
        <div className="flex flex-col gap-1">
          <Button variant="secondary" disabled={qualify.busy} onClick={runQualification}>
            Run qualification
          </Button>
        </div>
      </div>
      {qualified || qualify.error ? (
        <div className="border-b border-neutral-200 px-4 py-2 text-sm">
          {qualified ? <p role="status">{qualified}</p> : null}
          <ErrorLine message={qualify.error} />
        </div>
      ) : null}
      <Loaded state={state}>
        {(data) => (
          <>
            {/* Same table treatment as Prospectos: a narrow screen scrolls it sideways. */}
            <div className="overflow-x-auto">
              <table className="w-full min-w-[56rem] text-left text-sm">
                <caption className="sr-only">Outreach leads</caption>
                <thead className="bg-plw-ivory text-xs uppercase tracking-wide text-neutral-600">
                  <tr>
                    {['Business', 'Location', 'Score', 'Status', 'Primary contact', 'Email', 'Phone'].map(
                      (heading) => (
                        <th key={heading} scope="col" className="px-4 py-3 font-semibold">
                          {heading}
                        </th>
                      )
                    )}
                  </tr>
                </thead>
                <tbody className="divide-y divide-neutral-200">
                  {data.rows.length === 0 ? (
                    <tr>
                      <td colSpan={7} className="px-4 py-8 text-center text-neutral-500">
                        No leads match.
                      </td>
                    </tr>
                  ) : null}
                  {data.rows.map((lead) => (
                    <tr key={lead.id}>
                      <td className="px-4 py-3">
                        <button
                          type="button"
                          className="text-left font-semibold text-plw-navy underline-offset-2 hover:underline"
                          onClick={() => setOpenLead(lead.id)}
                        >
                          {lead.business_name ?? '(no name)'}
                        </button>
                        <div className="text-xs text-neutral-500">
                          {lead.business_category ?? ''}
                        </div>
                      </td>
                      <td className="whitespace-nowrap px-4 py-3 text-neutral-700">
                        {[lead.city, lead.state].filter(Boolean).join(', ') || '—'}
                      </td>
                      <td className="px-4 py-3 tabular-nums">{lead.lead_score ?? '—'}</td>
                      <td className="px-4 py-3">
                        <Badge tone={lead.approved_for_outreach ? 'success' : 'neutral'}>
                          {lead.approved_for_outreach ? 'qualified' : words(lead.status)}
                        </Badge>
                      </td>
                      <td className="px-4 py-3">
                        {lead.primary_contact ? (
                          <>
                            <div className="[overflow-wrap:anywhere]">
                              {lead.primary_contact.email}
                            </div>
                            <div className="text-xs text-neutral-500">
                              {lead.primary_contact.verification_status ?? 'unverified'}
                            </div>
                          </>
                        ) : (
                          '—'
                        )}
                        {lead.primary_count > 1 ? (
                          <Badge tone="warning" className="mt-1">
                            {lead.primary_count} primaries
                          </Badge>
                        ) : null}
                      </td>
                      <td className="px-4 py-3">
                        {lead.email_basis ? (
                          <Badge tone="success">{words(lead.email_basis)}</Badge>
                        ) : (
                          <Badge tone="neutral">not eligible</Badge>
                        )}
                        {lead.primary_contact?.active_consent ? (
                          <div className="mt-1 text-xs text-neutral-500">consent on file</div>
                        ) : null}
                      </td>
                      <td className="px-4 py-3">
                        <Badge tone={lead.phone_eligible ? 'success' : 'neutral'}>
                          {lead.phone_eligible ? 'callable' : 'no'}
                        </Badge>
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
            <Pager page={page} total={data.total} onPage={setPage} />
          </>
        )}
      </Loaded>
      <LeadDialog leadId={openLead} onClose={() => setOpenLead(null)} onChanged={reload} />
    </Panel>
  );
}

export function Select({
  label,
  value,
  onChange,
  options,
}: {
  label: string;
  value: string;
  onChange: (value: string) => void;
  options: string[];
}) {
  return (
    <label className="text-sm font-medium text-neutral-700">
      <span className="mb-1.5 block">{label}</span>
      <select
        value={value}
        onChange={(event) => onChange(event.target.value)}
        className="h-10 rounded-lg border border-white/10 bg-white/[0.04] px-3 text-sm text-plw-ink"
      >
        <option value="">All</option>
        {options.map((option) => (
          <option key={option} value={option}>
            {option.replace(/_/g, ' ')}
          </option>
        ))}
      </select>
    </label>
  );
}

function LeadDialog({
  leadId,
  onClose,
  onChanged,
}: {
  leadId: string | null;
  onClose: () => void;
  onChanged: () => void;
}) {
  const { state, reload } = useAsync<LeadDetail | null>(
    () => (leadId ? outreachAdmin.leadDetail(leadId) : Promise.resolve(null)),
    [leadId]
  );
  const refresh = () => {
    reload();
    onChanged();
  };
  // While a reload runs, keep showing the lead so an open dialog or a refusal message stays put.
  const last = useRef<LeadDetail | null>(null);
  if (state.status === 'ready') last.current = state.data;
  const shown =
    state.status === 'loading' && last.current && last.current.lead.id === leadId
      ? { status: 'ready' as const, data: last.current }
      : state;
  return (
    <Dialog open={leadId !== null} title="Lead" widthClass="max-w-3xl" onClose={onClose}>
      <Loaded state={shown}>
        {(detail) =>
          detail ? (
            <LeadDetailView key={detail.lead.id} detail={detail} onChanged={refresh} />
          ) : null
        }
      </Loaded>
    </Dialog>
  );
}

function LeadDetailView({ detail, onChanged }: { detail: LeadDetail; onChanged: () => void }) {
  const { lead, contacts, approvals, content, eligibility } = detail;
  const [dncReason, setDncReason] = useState('');
  const [notes, setNotes] = useState('');
  const [consentFor, setConsentFor] = useState<LeadContact | null>(null);
  const [revokeFor, setRevokeFor] = useState<LeadContact | null>(null);
  const write = useWrite(onChanged);
  const eligible =
    eligibility.conditions.every((condition) => condition.ok) &&
    eligibility.primary_contact_id !== null;
  const approve = async () => {
    if (!eligibility.primary_contact_id) return;
    if (
      await write.run(() =>
        outreachAdmin.approveLead(lead.id, eligibility.primary_contact_id as string, notes)
      )
    )
      setNotes('');
  };

  return (
    <div className="flex flex-col gap-6 text-sm">
      <section>
        <h3 className="text-lg font-semibold text-plw-ink">{lead.business_name ?? '(no name)'}</h3>
        {lead.is_internal_test ? (
          <Badge tone="warning" className="mt-2">
            Internal test record — excluded from queues
          </Badge>
        ) : null}
        <dl className="mt-3 grid grid-cols-[7rem_minmax(0,1fr)] gap-x-4 gap-y-1 [overflow-wrap:anywhere] sm:grid-cols-[10rem_minmax(0,1fr)]">
          {(
            [
              ['Category', lead.business_category],
              ['City', [lead.city, lead.state].filter(Boolean).join(', ')],
              ['Domain', lead.domain],
              ['Score', lead.lead_score],
              [
                'Rating',
                lead.rating === null || lead.rating === undefined
                  ? null
                  : `${String(lead.rating)} (${String(lead.review_count ?? 0)} reviews)`,
              ],
              ['Status', lead.approved_for_outreach ? 'approved for outreach' : words(lead.status)],
              ['Source', lead.source],
            ] as [string, unknown][]
          ).map(([label, value]) => (
            <div key={label} className="contents">
              <dt className="text-neutral-500">{label}</dt>
              <dd>{value === null || value === undefined || value === '' ? '—' : String(value)}</dd>
            </div>
          ))}
          <dt className="text-neutral-500">Website</dt>
          <dd>
            <SafeLink href={typeof lead.website === 'string' ? lead.website : null} />
          </dd>
        </dl>
      </section>

      <section>
        <h4 className="font-semibold text-plw-ink">Business qualification</h4>
        <p className="text-xs text-neutral-500">
          Checked automatically when a lead is stored. Approve by hand only after reading the website.
        </p>
        <Checklist label="Approval checklist" checks={eligibility.conditions} labels={CONDITION_LABELS} />
        {lead.approved_for_outreach ? null : (
          <div className="mt-4 flex flex-col gap-3">
            <TextArea
              label="Review notes"
              hint="Required. Kept with the approval."
              value={notes}
              maxLength={2000}
              onChange={(event) => setNotes(event.target.value)}
            />
            <div>
              <ConfirmButton
                variant="success"
                label="Qualify lead"
                confirmLabel="Confirm: qualify this business"
                disabled={!eligible || notes.trim().length < 3 || write.busy}
                onConfirm={approve}
              />
            </div>
            {!eligible ? (
              <p className="text-neutral-500">Every condition above must be met before qualifying.</p>
            ) : null}
            <ErrorLine message={write.error} />
          </div>
        )}
      </section>

      <section>
        <h4 className="flex flex-wrap items-center gap-2 font-semibold text-plw-ink">
          Email eligibility
          {eligibility.email.eligible ? (
            <Badge tone="success">eligible: {words(eligibility.email.basis ?? '')}</Badge>
          ) : (
            <Badge tone="danger">not eligible</Badge>
          )}
        </h4>
        <Checklist label="Email eligibility" checks={eligibility.email.checks} labels={EMAIL_LABELS} />
      </section>

      <section>
        <h4 className="flex flex-wrap items-center gap-2 font-semibold text-plw-ink">
          Phone (manual calls only)
          <Badge tone={eligibility.phone.eligible ? 'success' : 'danger'}>
            {eligibility.phone.eligible ? 'callable' : 'do not call'}
          </Badge>
        </h4>
        <p className="text-xs text-neutral-500">
          Decided separately from email: an email opt-out does not stop calls, and a do-not-call does not stop email.
        </p>
        <Checklist label="Phone eligibility" checks={eligibility.phone.checks} labels={PHONE_LABELS} />
        {!detail.phone_do_not_call && eligibility.phone.checks.some((c) => c.key === 'has_valid_us_phone' && c.ok) ? (
          <div className="mt-3 flex flex-col gap-3">
            <TextArea
              label="Do-not-call reason"
              hint="Required. A do-not-call is permanent."
              value={dncReason}
              maxLength={1000}
              onChange={(event) => setDncReason(event.target.value)}
            />
            <div>
              <ConfirmButton
                variant="danger"
                label="Record do-not-call"
                confirmLabel="Confirm: never call this number"
                disabled={dncReason.trim().length < 3 || write.busy}
                onConfirm={() => void write.run(() => outreachAdmin.recordDoNotCall(lead.id, dncReason))}
              />
            </div>
          </div>
        ) : null}
      </section>

      <section>
        <h4 className="font-semibold text-plw-ink">Contacts</h4>
        <ul className="mt-2 flex flex-col gap-3">
          {contacts.map((contact) => (
            <li key={contact.id} className="rounded-lg border border-neutral-200 p-3">
              <div className="flex flex-wrap items-center gap-2">
                <span className="font-medium [overflow-wrap:anywhere]">{contact.email}</span>
                {contact.is_primary ? <Badge tone="navy">primary</Badge> : null}
                {contact.active_consent ? (
                  <Badge tone="success">active consent</Badge>
                ) : (
                  <Badge>{words(contact.consent_status)}</Badge>
                )}
                {contact.suppressed ? <Badge tone="danger">suppressed</Badge> : null}
                {contact.is_internal_test ? <Badge tone="warning">test</Badge> : null}
                {contact.email_basis ? <Badge tone="success">email: {words(contact.email_basis)}</Badge> : null}
                <Badge>source: {words(contact.source_class)}</Badge>
              </div>
              <div className="mt-1 text-neutral-500">
                {[
                  contact.full_name,
                  contact.job_title,
                  `${contact.verification_status ?? 'unverified'}${
                    contact.verification_details ? ` (${contact.verification_details})` : ''
                  }`,
                ]
                  .filter(Boolean)
                  .join(' · ')}
              </div>
              {contact.evidence.length ? (
                <ul className="mt-2 flex flex-col gap-1 text-xs text-neutral-600">
                  {contact.evidence.map((evidence) => (
                    <li key={evidence.id}>
                      {words(evidence.consent_channel)} · given {fmt(evidence.consent_given_at)} · recorded
                      by {evidence.recorded_by ?? '—'} · ref “{evidence.evidence_reference}”
                      {evidence.revoked_at
                        ? ` · revoked ${fmt(evidence.revoked_at)}: ${evidence.revocation_reason ?? ''}`
                        : ''}
                    </li>
                  ))}
                </ul>
              ) : null}
              <div className="mt-2 flex gap-2">
                {!contact.active_consent && !contact.suppressed ? (
                  <Button size="sm" variant="secondary" onClick={() => setConsentFor(contact)}>
                    Record consent
                  </Button>
                ) : null}
                {contact.consent_status !== 'opted_out' || !contact.suppressed ? (
                  <Button
                    size="sm"
                    variant="ghost"
                    className="first:-ml-3"
                    onClick={() => setRevokeFor(contact)}
                  >
                    Record opt-out
                  </Button>
                ) : null}
              </div>
            </li>
          ))}
        </ul>
      </section>

      <section>
        <h4 className="font-semibold text-plw-ink">Qualification history</h4>
        {approvals.length === 0 ? <p className="mt-1 text-neutral-500">Not qualified yet.</p> : null}
        <ul className="mt-2 flex flex-col gap-1">
          {approvals.map((approval) => (
            <li key={approval.id}>
              {fmt(approval.reviewed_at)} · {approval.reviewed_by} · {approval.review_notes ?? ''}
            </li>
          ))}
        </ul>
      </section>

      <section>
        <h4 className="font-semibold text-plw-ink">AI openings</h4>
        {content.length === 0 ? <p className="mt-1 text-neutral-500">None generated yet.</p> : null}
        <ul className="mt-2 flex flex-col gap-1">
          {content.map((row) => (
            <li key={row.id}>
              <Badge>{words(row.review_status)}</Badge>{' '}
              <Badge>{words(row.import_status)}</Badge>{' '}
              {row.personalized_opening}
            </li>
          ))}
        </ul>
      </section>

      <ConsentDialog contact={consentFor} onClose={() => setConsentFor(null)} onSaved={onChanged} />
      <RevokeDialog contact={revokeFor} onClose={() => setRevokeFor(null)} onSaved={onChanged} />
    </div>
  );
}
