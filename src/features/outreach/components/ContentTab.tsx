import { useState } from 'react';
import { useAsync } from '@/app/useAsync';
import { Badge } from '@/components/ui/Badge';
import { Button } from '@/components/ui/Button';
import { Dialog } from '@/components/ui/Dialog';
import { Panel } from '@/components/ui/Panel';
import { TextField } from '@/components/ui/TextField';
import { BatchesPanel, CreateBatchDialog, MAX_BATCH_ITEMS } from '@/features/outreach/components/ImportBatches';
import { Select } from '@/features/outreach/components/LeadsTab';
import {
  ConfirmButton,
  ErrorLine,
  Loaded,
  Pager,
  SafeLink,
  TextArea,
} from '@/features/outreach/components/shared';
import { fmt, useWrite, words } from '@/features/outreach/outreachHelpers';
import {
  outreachAdmin,
  type ContentPreview,
  type ContentReview,
  type ImportView,
} from '@/features/outreach/services/outreachAdminService';

export const MAX_OPENING_WORDS = 25;
// The automated content rules (email_outreach.content_rule_failures, rules v1), as the reviewer reads them.
const RULE_LABELS: Record<string, string> = {
  empty: 'The opening is empty',
  too_many_words: 'Over 25 words',
  repeated_pitch: 'Repeats the PLW pitch',
  disallowed_content: 'Contains a link, address, markup or line break',
  promotional_language: 'Promotional language (free, guarantee, discount, !, %, $ …)',
  evidence_missing: 'No supporting evidence',
  has_warnings: 'The workflow raised a warning or asked for manual review',
  unsupported_number: 'A number that does not appear in the evidence',
};
// Same rule as the database: the campaign template already introduces PLW.
const PITCH = /\bPLW\b|professional\s+latino/i;
const asText = (item: unknown) => (typeof item === 'string' ? item : JSON.stringify(item));
const list = (value: unknown) => (Array.isArray(value) ? value : []);

export function ContentTab() {
  const [reviewStatus, setReviewStatus] = useState('pending_review');
  const [page, setPage] = useState(1);
  const [open, setOpen] = useState<ContentReview | null>(null);
  const { state, reload } = useAsync(
    () => outreachAdmin.listContent({ reviewStatus, page }),
    [reviewStatus, page]
  );

  return (
    <Panel className="overflow-hidden">
      <div className="flex flex-wrap items-end gap-3 border-b border-neutral-200 p-4">
        <Select
          label="Review status"
          value={reviewStatus}
          onChange={(value) => {
            setReviewStatus(value);
            setPage(1);
          }}
          options={['pending_review', 'approved', 'rejected']}
        />
      </div>
      <Loaded state={state}>
        {(data) => (
          <>
            <ul className="divide-y divide-neutral-200">
              {data.rows.length === 0 ? (
                <li className="px-4 py-8 text-center text-neutral-500">Nothing to review.</li>
              ) : null}
              {data.rows.map((review) => (
                <li
                  key={review.id}
                  className="flex flex-wrap items-center justify-between gap-x-4 gap-y-2 px-4 py-3 text-sm"
                >
                  <div className="min-w-[min(100%,16rem)] flex-1">
                    <div className="font-medium text-plw-ink">{review.business_name ?? '—'}</div>
                    <div className="line-clamp-2 text-neutral-600 sm:line-clamp-1">
                      {review.personalized_opening}
                    </div>
                  </div>
                  <div className="flex flex-wrap items-center gap-2">
                    <Badge
                      tone={review.recounted_words > MAX_OPENING_WORDS ? 'danger' : 'neutral'}
                    >
                      {review.recounted_words} words
                    </Badge>
                    <Badge>{words(review.review_status)}</Badge>
                    {review.auto_approved ? <Badge tone="navy">automatic</Badge> : null}
                    {review.review_status === 'pending_review' && review.rule_failures.length ? (
                      <Badge tone="warning">{review.rule_failures.length} flagged</Badge>
                    ) : null}
                    <Button size="sm" variant="secondary" onClick={() => setOpen(review)}>
                      Review
                    </Button>
                  </div>
                </li>
              ))}
            </ul>
            <Pager page={page} total={data.total} onPage={setPage} />
          </>
        )}
      </Loaded>
      <Dialog
        open={open !== null}
        title="AI opening review"
        widthClass="max-w-3xl"
        onClose={() => setOpen(null)}
      >
        {open ? (
          <ReviewPanel
            key={open.id}
            review={open}
            onDone={() => {
              setOpen(null);
              reload();
            }}
            onSettled={reload}
          />
        ) : null}
      </Dialog>
    </Panel>
  );
}

function ReviewPanel({
  review,
  onDone,
  onSettled,
}: {
  review: ContentReview;
  onDone: () => void;
  onSettled: () => void;
}) {
  const [checks, setChecks] = useState({
    evidenceGrounded: false,
    noUnsupportedClaims: false,
    noRepeatedPitch: false,
  });
  const [notes, setNotes] = useState('');
  const write = useWrite(onSettled);
  const tooLong = review.recounted_words > MAX_OPENING_WORDS;
  const pitch = PITCH.test(review.personalized_opening);
  const evidence = list(review.evidence_used);
  const warnings = list(review.validation_warnings);
  const pending = review.review_status === 'pending_review';
  const notesOk = notes.trim().length >= 3;
  const canApprove =
    pending &&
    notesOk &&
    !tooLong &&
    !pitch &&
    evidence.length > 0 &&
    Object.values(checks).every(Boolean);

  const decide = async (decision: 'approved' | 'rejected') => {
    const done = await write.run(() =>
      outreachAdmin.reviewContent({
        reviewId: review.id,
        decision,
        notes,
        expectedOpening: review.personalized_opening,
        ...checks,
      })
    );
    if (done) onDone();
  };

  return (
    <div className="flex flex-col gap-6 text-sm">
      <section>
        <h3 className="text-lg font-semibold text-plw-ink">{review.business_name ?? '—'}</h3>
        {review.is_internal_test ? (
          <Badge tone="warning" className="mt-2">
            Internal test record
          </Badge>
        ) : null}
        <p className="mt-1 text-neutral-600 [overflow-wrap:anywhere]">
          {[review.contact_name, review.job_title, review.email].filter(Boolean).join(' · ')}
        </p>
        <p className="text-neutral-600">
          {[review.business_category, [review.city, review.state].filter(Boolean).join(', ')]
            .filter(Boolean)
            .join(' · ')}
          {review.rating !== null
            ? ` · ${review.rating}★ (${review.review_count ?? 0} reviews)`
            : ''}
          {review.lead_score !== null ? ` · score ${review.lead_score}` : ''}
        </p>
        <SafeLink href={review.website} />
        <p className="mt-1">
          {review.email_eligible ? (
            <Badge tone="success">email-eligible: {words(review.email_basis ?? '')}</Badge>
          ) : (
            <Badge tone="danger">contact not email-eligible now</Badge>
          )}
        </p>
      </section>

      <section>
        <h4 className="font-semibold text-plw-ink">Automated validation (rules v1)</h4>
        {review.auto_approved ? (
          <p className="mt-1 text-neutral-600">Passed every rule and was approved automatically.</p>
        ) : review.rule_failures.length ? (
          <ul className="mt-1 list-disc pl-5 text-warning-700" aria-label="Why this needs a person">
            {review.rule_failures.map((failure) => (
              <li key={failure}>{RULE_LABELS[failure] ?? words(failure)}</li>
            ))}
          </ul>
        ) : (
          <p className="mt-1 text-neutral-600">
            Passes the rules{review.email_eligible ? '' : ', but the contact was not email-eligible when it was checked'}.
          </p>
        )}
      </section>

      <section>
        <h4 className="font-semibold text-plw-ink">Personalized opening</h4>
        <blockquote className="mt-2 whitespace-pre-wrap rounded-lg border border-neutral-200 bg-white/[0.04] p-3 text-plw-ink">
          {review.personalized_opening}
        </blockquote>
        <p className={tooLong ? 'mt-1 text-danger-700' : 'mt-1 text-neutral-500'}>
          {review.recounted_words} words (maximum {MAX_OPENING_WORDS})
        </p>
        {pitch ? (
          <p className="text-danger-700">
            Mentions PLW: the template already has the pitch, so this cannot be approved.
          </p>
        ) : null}
        {warnings.length ? (
          <ul className="mt-2 list-disc pl-5 text-warning-700" aria-label="Validation warnings">
            {warnings.map((warning, index) => (
              <li key={index}>{asText(warning)}</li>
            ))}
          </ul>
        ) : null}
      </section>

      <section>
        <h4 className="font-semibold text-plw-ink">Evidence the AI used</h4>
        {evidence.length === 0 ? (
          <p className="text-danger-700">No evidence recorded: this opening cannot be approved.</p>
        ) : null}
        <ul className="mt-2 list-disc pl-5">
          {evidence.map((item, index) => (
            <li key={index} className="break-words">
              {asText(item)}
            </li>
          ))}
        </ul>
        <p className="mt-1 text-xs text-neutral-500">
          Compare each item with the business data above before attesting.
        </p>
      </section>

      <EmailPreview reviewId={review.id} />

      {pending ? (
        <section className="flex flex-col gap-3">
          <h4 className="font-semibold text-plw-ink">Decision</h4>
          {(
            [
              [
                'evidenceGrounded',
                'Every claim is grounded in the evidence and the real business data',
              ],
              ['noUnsupportedClaims', 'No unsupported claims, numbers or promises'],
              ['noRepeatedPitch', 'Does not repeat the PLW pitch'],
            ] as const
          ).map(([key, label]) => (
            <label key={key} className="flex items-start gap-2">
              <input
                type="checkbox"
                className="mt-0.5 h-4 w-4 shrink-0"
                checked={checks[key]}
                onChange={(event) =>
                  setChecks((current) => ({ ...current, [key]: event.target.checked }))
                }
              />
              <span>{label}</span>
            </label>
          ))}
          <TextArea
            label="Review notes"
            hint="Required for approval and rejection."
            value={notes}
            maxLength={2000}
            onChange={(event) => setNotes(event.target.value)}
          />
          <div className="flex flex-wrap gap-3">
            <ConfirmButton
              variant="success"
              label="Approve opening"
              confirmLabel="Confirm: approve opening"
              disabled={!canApprove || write.busy}
              onConfirm={() => decide('approved')}
            />
            <ConfirmButton
              variant="danger"
              label="Reject opening"
              confirmLabel="Confirm: reject opening"
              disabled={!notesOk || write.busy}
              onConfirm={() => decide('rejected')}
            />
          </div>
          <p className="text-xs text-neutral-500">
            Approving does not send anything. Import to the paused campaign is done by Workflow 03.
          </p>
          <ErrorLine message={write.error} />
        </section>
      ) : (
        <section>
          <h4 className="font-semibold text-plw-ink">Decision</h4>
          <p>
            {review.review_status} by {review.reviewed_by ?? '—'} on {fmt(review.reviewed_at)}
          </p>
          <p className="text-neutral-600">{review.review_notes}</p>
        </section>
      )}
    </div>
  );
}

/** The server turns the template into plain text; it is shown as text, so nothing in it can load or run. */
export function EmailPreview({ reviewId }: { reviewId: string }) {
  const [preview, setPreview] = useState<ContentPreview | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [loading, setLoading] = useState(false);
  const load = async () => {
    setLoading(true);
    setError(null);
    try {
      setPreview(await outreachAdmin.preview(reviewId));
    } catch (failure) {
      setError(failure instanceof Error ? failure.message : 'Could not load the preview.');
    } finally {
      setLoading(false);
    }
  };
  const template = preview?.template;

  return (
    <section aria-label="Email preview">
      <div className="flex items-center justify-between gap-3">
        <h4 className="font-semibold text-plw-ink">Email preview</h4>
        <Button size="sm" variant="secondary" disabled={loading} onClick={load}>
          {preview ? 'Reload preview' : 'Show preview'}
        </Button>
      </div>
      <ErrorLine message={error} />
      {template?.status === 'not_configured' ? (
        <p className="mt-2 text-neutral-500">
          The campaign template is not available: the Instantly read key is not configured on the
          server.
        </p>
      ) : null}
      {template?.status === 'unavailable' ? (
        <p className="mt-2 text-neutral-500">
          Instantly could not be reached, so the template is not shown.
        </p>
      ) : null}
      {template?.status === 'empty' ? (
        <p className="mt-2 text-neutral-500">The campaign has no first-step email.</p>
      ) : null}
      {template && 'variants' in template
        ? template.variants.map((variant, index) => (
            <div
              key={index}
              className="mt-3 rounded-lg border border-dashed border-neutral-300 p-3"
            >
              <p className="text-xs font-semibold uppercase text-warning-700">
                Preview only — not sent · campaign {template.campaignStatus}
                {template.variants.length > 1 ? ` · variant ${index + 1}` : ''}
                {variant.disabled ? ' (disabled)' : ''}
              </p>
              <p className="mt-2 font-medium">Subject: {variant.subject}</p>
              <pre className="mt-2 whitespace-pre-wrap break-words font-sans text-plw-ink">
                {variant.body}
              </pre>
              {variant.unavailable.length ? (
                <p className="mt-2 text-xs text-neutral-500">
                  Not available in this preview: {variant.unavailable.join(', ')}
                </p>
              ) : null}
            </div>
          ))
        : null}
    </section>
  );
}

const IMPORT_VIEWS: { value: ImportView; label: string }[] = [
  { value: 'awaiting', label: 'Awaiting batch' },
  { value: 'authorized', label: 'Authorized' },
  { value: 'reserved', label: 'Reserved' },
  { value: 'imported', label: 'Imported' },
  { value: 'failed', label: 'Failed' },
  { value: 'reconciliation', label: 'Needs reconciliation' },
];

export function ImportsTab() {
  const [view, setView] = useState<ImportView>('reconciliation');
  const [page, setPage] = useState(1);
  const [reconcile, setReconcile] = useState<ContentReview | null>(null);
  const [recover, setRecover] = useState<ContentReview | null>(null);
  const [selected, setSelected] = useState<string[]>([]);
  const [authorizing, setAuthorizing] = useState(false);
  const [batchKey, setBatchKey] = useState(0);
  const { state, reload } = useAsync(
    () => outreachAdmin.listContent({ importView: view, page }),
    [view, page, batchKey]
  );
  const batchChanged = () => {
    setSelected([]);
    setBatchKey((key) => key + 1);
  };
  const toggle = (id: string) =>
    setSelected((current) => (current.includes(id) ? current.filter((x) => x !== id) : [...current, id].slice(0, MAX_BATCH_ITEMS)));
  const counts = state.status === 'ready' ? state.data.counts : null;

  return (
    <Panel className="overflow-hidden">
      <div className="border-b border-neutral-200 p-4">
        {/* A segmented filter, so it does not read as a second row of page tabs. */}
        <div
          role="tablist"
          aria-label="Import status"
          className="flex w-fit max-w-full flex-wrap gap-1 rounded-lg bg-neutral-100 p-1"
        >
          {IMPORT_VIEWS.map((option) => (
            <button
              key={option.value}
              type="button"
              role="tab"
              aria-selected={view === option.value}
              onClick={() => {
                setView(option.value);
                setPage(1);
                setSelected([]);
              }}
              className={`whitespace-nowrap rounded-md px-3 py-1.5 text-sm font-medium transition-colors ${
                view === option.value
                  ? 'bg-white text-plw-ink shadow-sm'
                  : 'text-neutral-500 hover:text-plw-ink'
              }`}
            >
              {option.label}
              {counts ? (
                <span className="ml-1.5 tabular-nums text-neutral-500">
                  ({counts[option.value]})
                </span>
              ) : null}
            </button>
          ))}
        </div>
        <p className="mt-3 text-xs text-neutral-500">
          Imports are done by Workflow 03 into the paused campaign, only for openings in an active
          batch. This screen never retries, imports or launches anything.
        </p>
        {view === 'awaiting' ? (
          <div className="mt-3 flex flex-wrap items-center gap-3">
            <Button size="sm" disabled={selected.length === 0} onClick={() => setAuthorizing(true)}>
              Authorize batch ({selected.length}/{MAX_BATCH_ITEMS})
            </Button>
            <span className="text-xs text-neutral-500">Select approved openings whose contact is email-eligible.</span>
          </div>
        ) : null}
      </div>
      <BatchesPanel refreshKey={batchKey} onChanged={batchChanged} />
      <Loaded state={state}>
        {(data) => (
          <>
            <ul className="divide-y divide-neutral-200">
              {data.rows.length === 0 ? (
                <li className="px-4 py-8 text-center text-neutral-500">Nothing here.</li>
              ) : null}
              {data.rows.map((review) => {
                const canRecover = recoveryEligible(review);
                return (
                  <li key={review.id} className="flex flex-col gap-3 px-4 py-4 text-sm">
                    <div className="flex flex-wrap items-center gap-x-2 gap-y-1">
                      {view === 'awaiting' ? (
                        <input
                          type="checkbox"
                          className="h-4 w-4"
                          aria-label={`Select ${review.business_name ?? review.email} for the batch`}
                          disabled={!review.email_eligible || (!selected.includes(review.id) && selected.length >= MAX_BATCH_ITEMS)}
                          checked={selected.includes(review.id)}
                          onChange={() => toggle(review.id)}
                        />
                      ) : null}
                      <span className="font-medium text-plw-ink">
                        {review.business_name ?? '—'}
                      </span>
                      <span className="text-neutral-500 [overflow-wrap:anywhere]">
                        {review.email}
                      </span>
                      <Badge tone={review.import_status === 'import_failed' ? 'danger' : 'neutral'}>
                        {words(review.import_status)}
                      </Badge>
                      {review.batch_id ? <Badge tone="success">in active batch</Badge> : null}
                      {review.import_status === 'not_imported' && !review.email_eligible ? (
                        <Badge tone="danger">not email-eligible</Badge>
                      ) : null}
                    </div>
                    <dl className="grid grid-cols-[auto_minmax(0,1fr)] gap-x-4 gap-y-1 text-neutral-600">
                      <dt className="text-neutral-500">Review ID</dt>
                      <dd className="break-all font-mono text-xs leading-5">{review.id}</dd>
                      <dt className="text-neutral-500">Reservation ID</dt>
                      <dd className="break-all font-mono text-xs leading-5">
                        {review.import_reservation_id ?? '—'}
                      </dd>
                      <dt className="text-neutral-500">Reserved</dt>
                      <dd>
                        {fmt(review.import_reserved_at)} · age{' '}
                        {reservationAge(review.import_reserved_at)}
                      </dd>
                      <dt className="text-neutral-500">Imported</dt>
                      <dd>{fmt(review.imported_at)}</dd>
                      {review.instantly_lead_id ? (
                        <>
                          <dt className="text-neutral-500">Instantly lead</dt>
                          <dd className="break-all font-mono text-xs leading-5">
                            {review.instantly_lead_id}
                          </dd>
                        </>
                      ) : null}
                    </dl>
                    {review.import_error ? (
                      <p className="text-danger-700 [overflow-wrap:anywhere]">
                        Error: {review.import_error}
                      </p>
                    ) : null}
                    <p className="text-neutral-600">
                      {canRecover
                        ? 'Recovery eligible. Check the original n8n execution before proceeding.'
                        : review.reconcilable
                          ? 'Eligible for verification against Instantly.'
                          : 'No recovery action available.'}
                    </p>
                    {review.reconcilable || canRecover ? (
                      <div className="flex flex-wrap gap-2">
                        {review.reconcilable ? (
                          <Button size="sm" variant="secondary" onClick={() => setReconcile(review)}>
                            Reconcile with Instantly…
                          </Button>
                        ) : null}
                        {canRecover ? (
                          <Button size="sm" variant="secondary" onClick={() => setRecover(review)}>
                            Mark for Reconciliation
                          </Button>
                        ) : null}
                      </div>
                    ) : null}
                  </li>
                );
              })}
            </ul>
            <Pager page={page} total={data.total} onPage={setPage} />
          </>
        )}
      </Loaded>
      {recover ? (
        <RecoveryDialog review={recover} onClose={() => setRecover(null)} onSettled={reload} />
      ) : null}
      <ReconcileDialog review={reconcile} onClose={() => setReconcile(null)} onSettled={reload} />
      {authorizing ? (
        <CreateBatchDialog
          open
          reviewIds={selected}
          onClose={() => setAuthorizing(false)}
          onSaved={batchChanged}
        />
      ) : null}
    </Panel>
  );
}

function recoveryEligible(review: ContentReview) {
  return (
    review.import_status === 'importing' &&
    review.needs_reconciliation &&
    review.review_status === 'approved' &&
    Boolean(review.import_reservation_id) &&
    !review.instantly_lead_id &&
    !review.imported_at
  );
}

function reservationAge(timestamp: string | null) {
  const reserved = timestamp ? Date.parse(timestamp) : NaN;
  return Number.isFinite(reserved)
    ? `${Math.max(0, Math.floor((Date.now() - reserved) / 60_000))} min`
    : '—';
}

function RecoveryDialog({
  review,
  onClose,
  onSettled,
}: {
  review: ContentReview;
  onClose: () => void;
  onSettled: () => void;
}) {
  const [executionId, setExecutionId] = useState('');
  const [reason, setReason] = useState('');
  const [executionStopped, setExecutionStopped] = useState(false);
  const write = useWrite(onSettled);
  const reservationId = review.import_reservation_id;
  const valid =
    Boolean(reservationId) &&
    /^[0-9]{1,40}$/.test(executionId.trim()) &&
    reason.trim().length >= 3 &&
    executionStopped;

  async function save() {
    if (!valid || !reservationId || write.busy) return;
    if (
      await write.run(() =>
        outreachAdmin.markForReconciliation({
          reviewId: review.id,
          reservationId,
          executionId: executionId.trim(),
          reason: reason.trim(),
          executionStopped,
        })
      )
    )
      onClose();
  }

  return (
    <Dialog
      open
      title="Mark for Reconciliation"
      description={`Review ${review.id} · Reservation ${reservationId}`}
      onClose={write.busy ? () => undefined : onClose}
      footer={
        <>
          <Button variant="secondary" disabled={write.busy} onClick={onClose}>
            Cancel
          </Button>
          <Button disabled={!valid || write.busy} onClick={save}>
            Confirm recovery
          </Button>
        </>
      }
    >
      <div className="flex flex-col gap-3 text-sm">
        <p>
          This records the original import outcome as unknown. Marking this reservation does not
          retry the import or establish whether Instantly received it.
        </p>
        <TextField
          label="Original n8n execution ID"
          inputMode="numeric"
          maxLength={40}
          value={executionId}
          onChange={(event) => setExecutionId(event.target.value)}
        />
        <TextArea
          label="Recovery reason"
          maxLength={1000}
          value={reason}
          onChange={(event) => setReason(event.target.value)}
        />
        <label className="flex items-start gap-2">
          <input
            type="checkbox"
            className="mt-0.5 h-4 w-4 shrink-0"
            checked={executionStopped}
            onChange={(event) => setExecutionStopped(event.target.checked)}
          />
          I confirmed that the original n8n execution is no longer running.
        </label>
        <ErrorLine message={write.error} />
      </div>
    </Dialog>
  );
}

function ReconcileDialog({
  review,
  onClose,
  onSettled,
}: {
  review: ContentReview | null;
  onClose: () => void;
  onSettled: () => void;
}) {
  const [leadId, setLeadId] = useState('');
  const write = useWrite(onSettled);
  const valid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(
    leadId.trim()
  );
  const close = () => {
    setLeadId('');
    write.clearError();
    onClose();
  };
  const save = async () => {
    if (review && (await write.run(() => outreachAdmin.reconcileImport(review.id, leadId))))
      close();
  };
  return (
    <Dialog
      open={review !== null}
      title="Reconcile a failed import"
      description={review ? `${review.business_name ?? ''} · ${review.email}` : undefined}
      onClose={close}
      footer={
        <>
          <Button variant="secondary" onClick={close}>
            Cancel
          </Button>
          <ConfirmButton
            label="Verify and reconcile"
            confirmLabel="Confirm: mark as imported"
            disabled={!valid || write.busy}
            onConfirm={save}
          />
        </>
      }
    >
      <div className="flex flex-col gap-3 text-sm">
        <p>
          Use this only when the lead was created in Instantly but the workflow recorded a failure.
          The server reads the lead from Instantly and requires its lead ID, campaign, email,{' '}
          <code>plw_review_id</code> and <code>personalizedOpening</code> to match this review
          exactly. Any mismatch changes nothing.
        </p>
        {review?.import_error ? (
          <p className="text-danger-700">Recorded error: {review.import_error}</p>
        ) : null}
        <TextField
          label="Instantly lead ID"
          value={leadId}
          maxLength={36}
          onChange={(event) => setLeadId(event.target.value)}
        />
        <ErrorLine message={write.error} />
      </div>
    </Dialog>
  );
}
