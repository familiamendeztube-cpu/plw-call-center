// Outreach Manager (/admin/outreach): the human steps of the email outreach engine. In English
// (owner, 12-14). Nothing here sends email, launches or resumes a campaign, or runs a workflow.
import { useState } from 'react';
import { useSearchParams } from 'react-router-dom';
import {
  Ban,
  CheckCircle2,
  FileCheck2,
  Inbox,
  Mail,
  Phone,
  Scale,
  ShieldCheck,
  Store,
  UserCheck,
  Users,
  Wrench,
} from 'lucide-react';
import { IS_DEMO_MODE } from '@/app/appConfig';
import { useAsync } from '@/app/useAsync';
import { Badge } from '@/components/ui/Badge';
import { Button } from '@/components/ui/Button';
import { PageHeader } from '@/components/ui/PageHeader';
import { Panel } from '@/components/ui/Panel';
import { StatusMessage } from '@/components/ui/StatusMessage';
import { TextField } from '@/components/ui/TextField';
import { MetricCard } from '@/features/admin/components/MetricCard';
import { ComplianceTab } from '@/features/outreach/components/ComplianceTab';
import { ContentTab, ImportsTab } from '@/features/outreach/components/ContentTab';
import { FunnelTab } from '@/features/outreach/components/FunnelTab';
import { LeadsTab, Select } from '@/features/outreach/components/LeadsTab';
import {
  ConsentDialog,
  Loaded,
  Pager,
  RevokeDialog,
  SYNC_NOTE,
} from '@/features/outreach/components/shared';
import { fmt, plural, words } from '@/features/outreach/outreachHelpers';
import {
  outreachAdmin,
  type AuditKind,
  type ContactRow,
} from '@/features/outreach/services/outreachAdminService';

const TABS = [
  { id: 'overview', label: 'Overview' },
  { id: 'compliance', label: 'Compliance' },
  { id: 'leads', label: 'Leads' },
  { id: 'consent', label: 'Consent' },
  { id: 'content', label: 'AI content' },
  { id: 'imports', label: 'Imports' },
  { id: 'funnel', label: 'Funnel' },
  { id: 'suppressions', label: 'Suppressions' },
  { id: 'audit', label: 'Audit' },
] as const;
type TabId = (typeof TABS)[number]['id'];

export function OutreachManagerPage() {
  const [params, setParams] = useSearchParams();
  const requested = params.get('tab');
  const tab: TabId = TABS.some((item) => item.id === requested) ? (requested as TabId) : 'overview';

  return (
    <div className="flex flex-col gap-6 p-4 sm:p-6 lg:p-8" lang="en">
      <PageHeader
        title="Outreach Manager"
        description="US B2B email outreach: verify policies, qualify leads, check AI openings, authorize small import batches and work the replies. Nothing here sends email or launches a campaign."
      />
      <div role="tablist" aria-label="Outreach Manager sections" className="flex flex-wrap gap-2">
        {TABS.map((item) => (
          <Button
            key={item.id}
            role="tab"
            aria-selected={tab === item.id}
            variant={tab === item.id ? 'primary' : 'secondary'}
            size="sm"
            onClick={() => setParams({ tab: item.id }, { replace: true })}
          >
            {item.label}
          </Button>
        ))}
      </div>
      {IS_DEMO_MODE ? (
        <StatusMessage
          tone="info"
          title="Not available in demo mode"
          description="The Outreach Manager shows live data only; there is no demo data for it."
        />
      ) : (
        <div role="tabpanel">
          {tab === 'overview' ? <OverviewTab /> : null}
          {tab === 'compliance' ? <ComplianceTab /> : null}
          {tab === 'leads' ? <LeadsTab /> : null}
          {tab === 'consent' ? <ConsentTab /> : null}
          {tab === 'content' ? <ContentTab /> : null}
          {tab === 'imports' ? <ImportsTab /> : null}
          {tab === 'funnel' ? <FunnelTab /> : null}
          {tab === 'suppressions' ? <SuppressionsTab /> : null}
          {tab === 'audit' ? <AuditTab /> : null}
        </div>
      )}
    </div>
  );
}

function OverviewTab() {
  const { state, reload } = useAsync(() => outreachAdmin.overview(), []);
  return (
    <Loaded state={state}>
      {(o) => (
        <div className="flex flex-col gap-6">
          <div className="grid grid-cols-2 gap-3 sm:gap-4 lg:grid-cols-5">
            <MetricCard
              label="Businesses"
              value={o.businesses}
              hint="Leads collected"
              icon={<Store size={18} />}
            />
            <MetricCard
              label="Contacts"
              value={o.contacts}
              hint="Email contacts found"
              icon={<Users size={18} />}
            />
            <MetricCard
              label="Verified contacts"
              value={o.verified_contacts}
              hint="RECEIVING and verified"
              icon={<CheckCircle2 size={18} />}
            />
            <MetricCard
              label="Pending review"
              value={o.leads_pending_review}
              hint="Leads waiting for a decision"
              icon={<Inbox size={18} />}
            />
            <MetricCard
              label="Active consent"
              value={o.contacts_with_active_consent}
              hint="Contacts with documented consent"
              icon={<ShieldCheck size={18} />}
            />
            <MetricCard
              label="Qualified leads"
              value={o.approved_leads}
              hint="Pass the business rules"
              icon={<UserCheck size={18} />}
            />
            <MetricCard
              label="Policy checks"
              value={`${o.policy.verified}/${o.policy.required}`}
              hint={o.policy.ready ? 'All verified' : 'Email blocked until all verified'}
              icon={<Scale size={18} />}
            />
            <MetricCard
              label="Email-eligible"
              value={o.email_eligible}
              hint={`${o.eligible_by_basis.b2b_policy} B2B policy · ${o.eligible_by_basis.documented_consent} consent`}
              icon={<Mail size={18} />}
            />
            <MetricCard
              label="Callable (manual)"
              value={o.phone_eligible_leads}
              hint="Valid US phone, not do-not-call"
              icon={<Phone size={18} />}
            />
            <MetricCard
              label="Openings to review"
              value={o.content_pending}
              hint={`${o.content_approved} approved (${o.content_auto_approved} automatic) · ${o.content_rejected} rejected`}
              icon={<FileCheck2 size={18} />}
            />
            <MetricCard
              label="Imported"
              value={o.imported}
              hint={`${o.awaiting_import} awaiting · ${o.importing} importing`}
              icon={<Mail size={18} />}
            />
            <MetricCard
              label="Needs reconciliation"
              value={o.needs_reconciliation}
              hint={plural(o.import_failed, 'failed import')}
              icon={<Wrench size={18} />}
            />
            <MetricCard
              label="Suppressed"
              value={o.suppressed}
              hint="Addresses never to email"
              icon={<Ban size={18} />}
            />
          </div>
          <Panel className="p-4">
            <h2 className="font-semibold text-plw-ink">Pipeline</h2>
            <ol className="mt-3 flex flex-wrap items-center gap-2 text-sm" aria-label="Pipeline">
              {(
                [
                  ['Collected', o.businesses],
                  ['Pending review', o.leads_pending_review],
                  ['Qualified', o.approved_leads],
                  ['Email-eligible', o.email_eligible],
                  ['Openings approved', o.content_approved],
                  ['Imported (campaign paused)', o.imported],
                ] as const
              ).map(([label, value], index) => (
                <li key={label} className="flex items-center gap-2">
                  {index ? <span aria-hidden="true">→</span> : null}
                  <Badge tone="navy">
                    {label}: {value}
                  </Badge>
                </li>
              ))}
            </ol>
            <p className="mt-3 text-xs text-neutral-500">
              Import batch:{' '}
              {o.active_batch
                ? `${plural(o.active_batch.items, 'opening')} authorized by ${o.active_batch.created_by} until ${fmt(o.active_batch.expires_at)}`
                : 'none active (Workflow 03 imports nothing)'}
              . Lead statuses:{' '}
              {Object.entries(o.lead_status)
                .map(([status, count]) => `${words(status)} ${count}`)
                .join(' · ') || 'none'}
              . Internal test records left out: {plural(o.excluded_internal_test.leads, 'lead')},{' '}
              {plural(o.excluded_internal_test.suppressions, 'suppression')} (still kept and visible in
              Suppressions and Audit). Updated {fmt(o.generated_at)}.
            </p>
            <Button className="mt-3" size="sm" variant="secondary" onClick={reload}>
              Refresh
            </Button>
          </Panel>
        </div>
      )}
    </Loaded>
  );
}

function ConsentTab() {
  const [search, setSearch] = useState('');
  const [consent, setConsent] = useState('');
  const [page, setPage] = useState(1);
  const [recordFor, setRecordFor] = useState<ContactRow | null>(null);
  const [revokeFor, setRevokeFor] = useState<ContactRow | null>(null);
  const { state, reload } = useAsync(
    () => outreachAdmin.listContacts({ search: search.trim(), consent, page }),
    [search, consent, page]
  );

  return (
    <Panel className="overflow-hidden">
      <div className="border-b border-neutral-200 p-4">
        <div className="flex flex-wrap items-end gap-3">
          <TextField
            label="Search"
            placeholder="Email, name, business…"
            value={search}
            maxLength={100}
            onChange={(event) => {
              setSearch(event.target.value);
              setPage(1);
            }}
            className="min-w-[min(100%,16rem)] flex-1"
          />
          <Select
            label="Consent"
            value={consent}
            onChange={(value) => {
              setConsent(value);
              setPage(1);
            }}
            options={['active', 'opted_in', 'opted_out', 'unknown']}
          />
        </div>
        <p className="mt-3 text-xs text-neutral-500">
          Consent is recorded one contact at a time, only from evidence you hold. It is never
          inferred from scraped data, and the B2B policy basis never creates it. Record an opt-out
          for every unsubscribe or reply asking to stop.
        </p>
      </div>
      <Loaded state={state}>
        {(data) => (
          <>
            <ul className="divide-y divide-neutral-200">
              {data.rows.length === 0 ? (
                <li className="px-4 py-8 text-center text-neutral-500">No contacts match.</li>
              ) : null}
              {data.rows.map((contact) => (
                <li
                  key={contact.id}
                  className="flex flex-wrap items-center justify-between gap-x-4 gap-y-2 px-4 py-3 text-sm"
                >
                  {/* Keeps a readable width: on a narrow screen the badges and actions wrap below. */}
                  <div className="min-w-[min(100%,16rem)] flex-1">
                    <div className="font-medium text-plw-ink [overflow-wrap:anywhere]">
                      {contact.email}
                    </div>
                    <div className="text-neutral-500">
                      {[contact.full_name, contact.business_name, contact.verification_status]
                        .filter(Boolean)
                        .join(' · ')}
                      {contact.evidence_count
                        ? ` · ${plural(contact.evidence_count, 'evidence record')}, last ${fmt(contact.last_evidence_at)}`
                        : ''}
                    </div>
                  </div>
                  <div className="flex flex-wrap items-center gap-2">
                    {contact.is_primary ? <Badge tone="navy">primary</Badge> : null}
                    {contact.active_consent ? (
                      <Badge tone="success">active consent</Badge>
                    ) : (
                      <Badge>{words(contact.consent_status)}</Badge>
                    )}
                    {contact.suppressed ? <Badge tone="danger">suppressed</Badge> : null}
                    {contact.email_basis ? (
                      <Badge tone="success">email: {words(contact.email_basis)}</Badge>
                    ) : null}
                    <Badge>source: {words(contact.source_class)}</Badge>
                    {!contact.active_consent && !contact.suppressed ? (
                      <Button size="sm" variant="secondary" onClick={() => setRecordFor(contact)}>
                        Record consent
                      </Button>
                    ) : null}
                    {contact.consent_status !== 'opted_out' || !contact.suppressed ? (
                      <Button size="sm" variant="ghost" onClick={() => setRevokeFor(contact)}>
                        Record opt-out
                      </Button>
                    ) : null}
                  </div>
                </li>
              ))}
            </ul>
            <Pager page={page} total={data.total} onPage={setPage} />
          </>
        )}
      </Loaded>
      <ConsentDialog contact={recordFor} onClose={() => setRecordFor(null)} onSaved={reload} />
      <RevokeDialog contact={revokeFor} onClose={() => setRevokeFor(null)} onSaved={reload} />
    </Panel>
  );
}

function SuppressionsTab() {
  const [search, setSearch] = useState('');
  const [page, setPage] = useState(1);
  const { state } = useAsync(
    () => outreachAdmin.listSuppressions({ search: search.trim(), page }),
    [search, page]
  );
  return (
    <Panel className="overflow-hidden">
      <div className="border-b border-neutral-200 p-4">
        <TextField
          label="Search"
          placeholder="Email, reason, source…"
          value={search}
          maxLength={100}
          onChange={(event) => {
            setSearch(event.target.value);
            setPage(1);
          }}
        />
        <p className="mt-3 text-xs text-neutral-500">
          Read-only: suppressions are never removed. Whether a row has reached Instantly is not
          recorded in the database, so no sync status is shown. {SYNC_NOTE}
        </p>
      </div>
      <Loaded state={state}>
        {(data) => (
          <>
            <ul className="divide-y divide-neutral-200">
              {data.rows.length === 0 ? (
                <li className="px-4 py-8 text-center text-neutral-500">No suppressions.</li>
              ) : null}
              {data.rows.map((row) => (
                <li key={row.email} className="px-4 py-3 text-sm">
                  <div className="flex flex-wrap items-center gap-2">
                    <span className="font-medium text-plw-ink [overflow-wrap:anywhere]">
                      {row.email}
                    </span>
                    <Badge>{row.reason ? words(row.reason) : '—'}</Badge>
                    <span className="text-neutral-500">
                      {row.source ? words(row.source) : '—'} · {fmt(row.created_at)}
                      {row.business_name ? ` · ${row.business_name}` : ''}
                    </span>
                    {row.is_internal_test ? (
                      <Badge tone="warning">test record — not counted</Badge>
                    ) : null}
                  </div>
                  {row.revoked_consent.map((evidence, index) => (
                    <div key={index} className="mt-1 text-xs text-neutral-600">
                      Consent ({words(evidence.consent_channel)}) revoked {fmt(evidence.revoked_at)}:{' '}
                      {evidence.revocation_reason}
                    </div>
                  ))}
                </li>
              ))}
            </ul>
            <Pager page={page} total={data.total} onPage={setPage} />
          </>
        )}
      </Loaded>
    </Panel>
  );
}

const AUDIT_KINDS: AuditKind[] = [
  'lead_approval',
  'content_review',
  'consent_recorded',
  'consent_revoked',
  'import',
  'suppression',
  'admin_event',
];

function AuditTab() {
  const [kind, setKind] = useState('');
  const { state } = useAsync(
    () => outreachAdmin.audit((kind || undefined) as AuditKind | undefined),
    [kind]
  );
  return (
    <Panel className="overflow-hidden">
      <div className="border-b border-neutral-200 p-4">
        <Select label="Kind" value={kind} onChange={setKind} options={AUDIT_KINDS} />
        <p className="mt-3 text-xs text-neutral-500">
          Built from the outreach records and this screen&apos;s own log (latest 200). n8n execution
          logs are not available here; check them in n8n.
        </p>
      </div>
      <Loaded state={state}>
        {(rows) => (
          <ul className="divide-y divide-neutral-200">
            {rows.length === 0 ? (
              <li className="px-4 py-8 text-center text-neutral-500">No history yet.</li>
            ) : null}
            {rows.map((row, index) => (
              <li key={index} className="px-4 py-3 text-sm">
                <div className="flex flex-wrap items-center gap-2">
                  <span className="text-neutral-500">{fmt(row.at)}</span>
                  <Badge tone="navy">{words(row.kind)}</Badge>
                  <span className="font-medium text-plw-ink [overflow-wrap:anywhere]">
                    {row.label ?? '—'}
                  </span>
                  <Badge tone={row.outcome === 'rejected' ? 'danger' : 'neutral'}>
                    {row.outcome ? words(row.outcome) : '—'}
                  </Badge>
                  <span className="text-neutral-500">{row.actor ?? ''}</span>
                  {row.is_internal_test ? <Badge tone="warning">test</Badge> : null}
                </div>
                {Object.keys(row.detail).length ? (
                  <pre className="mt-1 whitespace-pre-wrap break-words font-sans text-xs text-neutral-600">
                    {Object.entries(row.detail)
                      .filter(([, value]) => value !== null && value !== '')
                      .map(
                        ([key, value]) =>
                          `${key}: ${typeof value === 'string' ? value : JSON.stringify(value)}`
                      )
                      .join('\n')}
                  </pre>
                ) : null}
              </li>
            ))}
          </ul>
        )}
      </Loaded>
    </Panel>
  );
}
