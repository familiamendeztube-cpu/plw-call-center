// Compliance: the provider requirements and contact sources the database checks before any contact is
// email-eligible. Every requirement starts unverified and nothing can be emailed until all are verified
// (fail closed). Setting one back to unverified stops imports at once.
import { useState } from 'react';
import { useAsync } from '@/app/useAsync';
import { Badge } from '@/components/ui/Badge';
import { Button } from '@/components/ui/Button';
import { Dialog } from '@/components/ui/Dialog';
import { Panel } from '@/components/ui/Panel';
import { StatusMessage } from '@/components/ui/StatusMessage';
import { TextField } from '@/components/ui/TextField';
import { ConfirmButton, ErrorLine, Loaded, TextArea } from '@/features/outreach/components/shared';
import { fmt, useWrite, words } from '@/features/outreach/outreachHelpers';
import {
  outreachAdmin,
  type PolicyCheck,
  type PolicyStatus,
} from '@/features/outreach/services/outreachAdminService';

const KIND_TITLES: Record<PolicyCheck['kind'], string> = {
  requirement: 'Provider and legal requirements (all required)',
  lead_source: 'Lead sources',
  contact_source: 'Where contact addresses were found',
};
const STATUS_TONE = { verified: 'success', rejected: 'danger', unverified: 'warning' } as const;

export function ComplianceTab() {
  const { state, reload } = useAsync(() => outreachAdmin.policyChecks(), []);
  const [deciding, setDeciding] = useState<PolicyCheck | null>(null);
  return (
    <Loaded state={state}>
      {(data) => (
        <div className="flex flex-col gap-4">
          <StatusMessage
            tone={data.ready ? 'info' : 'error'}
            title={data.ready ? 'All requirements verified' : 'Email outreach is blocked'}
            description={
              data.ready
                ? 'Contacts can be email-eligible when every other rule passes. Instantly stays paused until the owner approves a campaign.'
                : 'No contact is email-eligible, on any basis, until every requirement below is verified with evidence.'
            }
          />
          {(['requirement', 'lead_source', 'contact_source'] as const).map((kind) => (
            <Panel key={kind} className="overflow-hidden">
              <h2 className="border-b border-neutral-200 p-4 font-semibold text-plw-ink">
                {KIND_TITLES[kind]}
              </h2>
              <ul className="divide-y divide-neutral-200">
                {data.rows
                  .filter((row) => row.kind === kind)
                  .map((row) => (
                    <li key={row.key} className="flex flex-wrap items-start justify-between gap-3 px-4 py-3 text-sm">
                      <div className="min-w-[min(100%,18rem)] flex-1">
                        <div className="font-medium text-plw-ink">{row.label}</div>
                        <div className="text-xs text-neutral-500">
                          {row.key}
                          {kind === 'requirement' ? '' : ` · ${row.records} record${row.records === 1 ? '' : 's'}`}
                        </div>
                        {row.decided_at ? (
                          <div className="mt-1 text-xs text-neutral-600 [overflow-wrap:anywhere]">
                            {words(row.status)} by {row.decided_by} on {fmt(row.decided_at)}
                            {row.evidence_reference ? ` · evidence “${row.evidence_reference}”` : ''}
                            {row.notes ? ` · ${row.notes}` : ''}
                          </div>
                        ) : null}
                      </div>
                      <div className="flex items-center gap-2">
                        <Badge tone={STATUS_TONE[row.status]}>{row.status}</Badge>
                        {row.decidable ? (
                          <Button size="sm" variant="secondary" onClick={() => setDeciding(row)}>
                            Decide
                          </Button>
                        ) : (
                          <span className="text-xs text-neutral-500">Never allowed</span>
                        )}
                      </div>
                    </li>
                  ))}
              </ul>
            </Panel>
          ))}
          <DecideDialog key={deciding?.key ?? 'closed'} check={deciding} onClose={() => setDeciding(null)} onSaved={reload} />
        </div>
      )}
    </Loaded>
  );
}

function DecideDialog({
  check,
  onClose,
  onSaved,
}: {
  check: PolicyCheck | null;
  onClose: () => void;
  onSaved: () => void;
}) {
  const [status, setStatus] = useState<PolicyStatus>('verified');
  const [evidence, setEvidence] = useState('');
  const [notes, setNotes] = useState('');
  const write = useWrite(onSaved);
  const needsEvidence = status !== 'unverified';
  const save = async () => {
    if (!check) return;
    const done = await write.run(() =>
      outreachAdmin.decidePolicy({ key: check.key, status, evidenceReference: evidence.trim(), notes })
    );
    if (done) onClose();
  };
  return (
    <Dialog
      open={check !== null}
      title="Policy decision"
      description={check ? `${check.label} (${check.key}), now ${check.status}.` : undefined}
      onClose={onClose}
      footer={
        <>
          <Button variant="secondary" onClick={onClose}>
            Cancel
          </Button>
          <ConfirmButton
            variant={status === 'verified' ? 'success' : 'danger'}
            label="Save decision"
            confirmLabel={`Confirm: mark ${status}`}
            disabled={notes.trim().length < 3 || (needsEvidence && evidence.trim().length < 3) || write.busy}
            onConfirm={save}
          />
        </>
      }
    >
      <div className="flex flex-col gap-4 text-sm">
        <fieldset className="flex flex-wrap gap-4">
          <legend className="mb-1.5 font-medium text-neutral-700">Decision</legend>
          {(['verified', 'rejected', 'unverified'] as const).map((value) => (
            <label key={value} className="flex items-center gap-2">
              <input type="radio" name="policy-status" checked={status === value} onChange={() => setStatus(value)} />
              {value === 'unverified' ? 'unverified (stops outreach now)' : value}
            </label>
          ))}
        </fieldset>
        <TextField
          label="Evidence reference"
          hint={needsEvidence ? 'Required: the policy page and date, ticket, or test record you checked.' : 'Optional.'}
          value={evidence}
          maxLength={500}
          onChange={(event) => setEvidence(event.target.value)}
        />
        <TextArea
          label="Notes"
          hint="Required. Kept in the audit history."
          value={notes}
          maxLength={2000}
          onChange={(event) => setNotes(event.target.value)}
        />
        <ErrorLine message={write.error} />
      </div>
    </Dialog>
  );
}
