// Import batches: Workflow 03 imports only openings an administrator put in an active batch (1–25
// openings, 1–24 hours, one batch at a time). Revoking stops new reservations and final checks at once.
import { useState } from 'react';
import { useAsync } from '@/app/useAsync';
import { Badge } from '@/components/ui/Badge';
import { Button } from '@/components/ui/Button';
import { Dialog } from '@/components/ui/Dialog';
import { TextField } from '@/components/ui/TextField';
import { ConfirmButton, ErrorLine, Loaded, TextArea } from '@/features/outreach/components/shared';
import { fmt, plural, useWrite, words } from '@/features/outreach/outreachHelpers';
import { outreachAdmin, type ImportBatch } from '@/features/outreach/services/outreachAdminService';

export const MAX_BATCH_ITEMS = 25;

export function BatchesPanel({ refreshKey, onChanged }: { refreshKey: number; onChanged: () => void }) {
  const { state, reload } = useAsync(() => outreachAdmin.listBatches(), [refreshKey]);
  const [revoking, setRevoking] = useState<ImportBatch | null>(null);
  return (
    <div className="border-b border-neutral-200 p-4 text-sm">
      <h3 className="font-semibold text-plw-ink">Import batches</h3>
      <Loaded state={state}>
        {(batches) =>
          batches.length === 0 ? (
            <p className="mt-1 text-neutral-500">
              No batches yet. Workflow 03 imports nothing until you authorize one.
            </p>
          ) : (
            <ul className="mt-2 flex flex-col gap-2" aria-label="Import batches">
              {batches.slice(0, 5).map((batch) => (
                <li key={batch.id} className="rounded-lg border border-neutral-200 p-3">
                  <div className="flex flex-wrap items-center gap-2">
                    <Badge tone={batch.state === 'active' ? 'success' : batch.state === 'revoked' ? 'danger' : 'neutral'}>
                      {batch.state}
                    </Badge>
                    <span>
                      {plural(batch.items.length, 'opening')} · by {batch.created_by} · {fmt(batch.created_at)} → expires{' '}
                      {fmt(batch.expires_at)}
                    </span>
                    {batch.state === 'active' ? (
                      <Button size="sm" variant="ghost" onClick={() => setRevoking(batch)}>
                        Revoke batch
                      </Button>
                    ) : null}
                  </div>
                  <p className="mt-1 text-neutral-600 [overflow-wrap:anywhere]">{batch.notes}</p>
                  {batch.revoked_at ? (
                    <p className="text-danger-700 [overflow-wrap:anywhere]">
                      Revoked by {batch.revoked_by} on {fmt(batch.revoked_at)}: {batch.revoke_reason}
                    </p>
                  ) : null}
                  <ul className="mt-1 text-xs text-neutral-500">
                    {batch.items.map((item) => (
                      <li key={item.review_id} className="[overflow-wrap:anywhere]">
                        {item.business_name ?? '—'} · {item.email} · {words(item.import_status)}
                      </li>
                    ))}
                  </ul>
                </li>
              ))}
            </ul>
          )
        }
      </Loaded>
      <RevokeBatchDialog
        key={revoking?.id ?? 'closed'}
        batch={revoking}
        onClose={() => setRevoking(null)}
        onSaved={() => {
          reload();
          onChanged();
        }}
      />
    </div>
  );
}

function RevokeBatchDialog({ batch, onClose, onSaved }: { batch: ImportBatch | null; onClose: () => void; onSaved: () => void }) {
  const [reason, setReason] = useState('');
  const write = useWrite(onSaved);
  const save = async () => {
    if (batch && (await write.run(() => outreachAdmin.revokeBatch(batch.id, reason)))) onClose();
  };
  return (
    <Dialog
      open={batch !== null}
      title="Revoke import batch"
      description="No opening in this batch can be reserved or pass the final check after this. Imports already in Instantly stay there (the campaign stays paused)."
      onClose={onClose}
      footer={
        <>
          <Button variant="secondary" onClick={onClose}>
            Cancel
          </Button>
          <ConfirmButton
            variant="danger"
            label="Revoke batch"
            confirmLabel="Confirm: stop this batch now"
            disabled={reason.trim().length < 3 || write.busy}
            onConfirm={save}
          />
        </>
      }
    >
      <div className="flex flex-col gap-4">
        <TextArea label="Reason" hint="Required. Kept in the audit history." value={reason} maxLength={1000} onChange={(event) => setReason(event.target.value)} />
        <ErrorLine message={write.error} />
      </div>
    </Dialog>
  );
}

export function CreateBatchDialog({
  reviewIds,
  open,
  onClose,
  onSaved,
}: {
  reviewIds: string[];
  open: boolean;
  onClose: () => void;
  onSaved: () => void;
}) {
  const [hours, setHours] = useState('4');
  const [notes, setNotes] = useState('');
  const write = useWrite(onSaved);
  const expiresHours = Number(hours);
  const hoursOk = Number.isInteger(expiresHours) && expiresHours >= 1 && expiresHours <= 24;
  const save = async () => {
    if (await write.run(() => outreachAdmin.createBatch({ reviewIds, expiresHours, notes }))) onClose();
  };
  return (
    <Dialog
      open={open}
      title="Authorize import batch"
      description={`${plural(reviewIds.length, 'approved opening')} may be imported by Workflow 03 into the paused campaign until the batch expires or you revoke it. This sends no email.`}
      onClose={onClose}
      footer={
        <>
          <Button variant="secondary" onClick={onClose}>
            Cancel
          </Button>
          <ConfirmButton
            variant="success"
            label="Authorize batch"
            confirmLabel={`Confirm: authorize ${plural(reviewIds.length, 'opening')}`}
            disabled={!hoursOk || notes.trim().length < 3 || reviewIds.length === 0 || write.busy}
            onConfirm={save}
          />
        </>
      }
    >
      <div className="flex flex-col gap-4">
        <TextField
          label="Hours until it expires"
          hint="1 to 24."
          type="number"
          min={1}
          max={24}
          step={1}
          value={hours}
          onChange={(event) => setHours(event.target.value)}
        />
        <TextArea label="Notes" hint="Required. Why these openings, and who approved the batch." value={notes} maxLength={2000} onChange={(event) => setNotes(event.target.value)} />
        <ErrorLine message={write.error} />
      </div>
    </Dialog>
  );
}
