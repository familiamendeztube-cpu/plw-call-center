// Small pieces shared by the Outreach Manager tabs. The module is in English (owner, 12-14).
import { useId, useState, type ReactNode, type TextareaHTMLAttributes } from 'react';
import type { AsyncState } from '@/app/useAsync';
import { appLocalInputToIso } from '@/app/dates';
import { useWrite } from '@/features/outreach/outreachHelpers';
import { Button } from '@/components/ui/Button';
import { Dialog } from '@/components/ui/Dialog';
import { StatusMessage } from '@/components/ui/StatusMessage';
import { TextField } from '@/components/ui/TextField';
import {
  outreachAdmin,
  type ConsentChannel,
} from '@/features/outreach/services/outreachAdminService';

export const PAGE_SIZE = 25;
export const SYNC_NOTE =
  'The suppression is recorded immediately. Instantly is updated by the scheduled suppression sync (Workflow 04), normally within 15 minutes; until then Instantly may not block the address yet.';

/** Scraped addresses become links only when they are plain web addresses. */
export function SafeLink({ href }: { href: string | null }) {
  if (!href) return <span>—</span>;
  if (!/^https?:\/\//i.test(href)) return <span className="break-all">{href}</span>;
  return (
    <a
      href={href}
      target="_blank"
      rel="noopener noreferrer nofollow"
      className="break-all text-plw-navy underline"
    >
      {href}
    </a>
  );
}

export function TextArea({
  label,
  hint,
  ...rest
}: TextareaHTMLAttributes<HTMLTextAreaElement> & { label: string; hint?: string }) {
  const id = useId();
  return (
    <div>
      <label htmlFor={id} className="mb-1.5 block text-sm font-medium text-neutral-700">
        {label}
      </label>
      <textarea
        id={id}
        rows={3}
        className="w-full rounded-lg border border-white/10 bg-white/[0.04] px-3 py-2 text-sm text-plw-ink focus:border-plw-gold focus:outline-none focus:ring-2 focus:ring-plw-gold/30"
        {...rest}
      />
      {hint ? <p className="mt-1.5 text-xs text-neutral-500">{hint}</p> : null}
    </div>
  );
}

export function Loaded<T>({
  state,
  children,
}: {
  state: AsyncState<T>;
  children: (data: T) => ReactNode;
}) {
  if (state.status === 'loading') return <StatusMessage tone="loading" title="Loading…" />;
  if (state.status === 'error')
    return <StatusMessage tone="error" title="Could not load" description={state.message} />;
  return <>{children(state.data)}</>;
}

export function Pager({
  page,
  total,
  onPage,
}: {
  page: number;
  total: number;
  onPage: (page: number) => void;
}) {
  const pages = Math.max(1, Math.ceil(total / PAGE_SIZE));
  return (
    <div className="flex items-center justify-between gap-3 px-4 py-3 text-sm text-neutral-600">
      <span>
        {total} total · page {page} of {pages}
      </span>
      <div className="flex gap-2">
        <Button variant="secondary" size="sm" disabled={page <= 1} onClick={() => onPage(page - 1)}>
          Previous
        </Button>
        <Button
          variant="secondary"
          size="sm"
          disabled={page >= pages}
          onClick={() => onPage(page + 1)}
        >
          Next
        </Button>
      </div>
    </div>
  );
}

export function ErrorLine({ message }: { message: string | null }) {
  return message ? (
    <p role="alert" className="text-sm text-danger-700">
      {message}
    </p>
  ) : null;
}

/** A consequential button asks once more before it acts. */
export function ConfirmButton({
  label,
  confirmLabel,
  disabled,
  variant = 'primary',
  onConfirm,
}: {
  label: string;
  confirmLabel: string;
  disabled?: boolean;
  variant?: 'primary' | 'danger' | 'success';
  onConfirm: () => void;
}) {
  const [asking, setAsking] = useState(false);
  if (!asking) {
    return (
      <Button variant={variant} disabled={disabled} onClick={() => setAsking(true)}>
        {label}
      </Button>
    );
  }
  return (
    <span className="flex flex-wrap items-center gap-2">
      <Button variant="secondary" onClick={() => setAsking(false)}>
        Cancel
      </Button>
      <Button
        variant={variant}
        disabled={disabled}
        onClick={() => {
          setAsking(false);
          onConfirm();
        }}
      >
        {confirmLabel}
      </Button>
    </span>
  );
}

const CHANNELS: { value: ConsentChannel; label: string }[] = [
  { value: 'website_form', label: 'Website form' },
  { value: 'phone_call', label: 'Phone call' },
  { value: 'email_request', label: 'Email request' },
  { value: 'written_agreement', label: 'Written agreement' },
  { value: 'other', label: 'Other' },
];

/** Consent is entered by hand for one contact, from evidence the administrator holds. Nothing is pre-filled. */
function ConsentForm({
  contact,
  onClose,
  onSaved,
}: {
  contact: { id: string; email: string } | null;
  onClose: () => void;
  onSaved: () => void;
}) {
  const [channel, setChannel] = useState<ConsentChannel | ''>('');
  const [statement, setStatement] = useState('');
  const [reference, setReference] = useState('');
  const [givenAt, setGivenAt] = useState('');
  const write = useWrite(onSaved);
  const channelId = useId();
  const ready =
    channel !== '' &&
    statement.trim().length >= 10 &&
    reference.trim().length >= 3 &&
    givenAt !== '';

  const save = async () => {
    if (!contact || channel === '') return;
    const done = await write.run(() =>
      outreachAdmin.recordConsent({
        contactId: contact.id,
        channel,
        statement,
        evidenceReference: reference,
        consentGivenAt: appLocalInputToIso(givenAt),
      })
    );
    if (done) onClose();
  };

  return (
    <Dialog
      open={contact !== null}
      title="Record email consent"
      description={
        contact
          ? `For ${contact.email} only. Record only consent you can prove; never infer it.`
          : undefined
      }
      onClose={onClose}
      footer={
        <>
          <Button variant="secondary" onClick={onClose}>
            Cancel
          </Button>
          <ConfirmButton
            label="Record consent"
            confirmLabel="Confirm: record consent"
            disabled={!ready || write.busy}
            onConfirm={save}
          />
        </>
      }
    >
      <div className="flex flex-col gap-4">
        <div>
          <label htmlFor={channelId} className="mb-1.5 block text-sm font-medium text-neutral-700">
            How consent was given
          </label>
          <select
            id={channelId}
            value={channel}
            onChange={(event) => setChannel(event.target.value as ConsentChannel | '')}
            className="h-10 w-full rounded-lg border border-white/10 bg-white/[0.04] px-3 text-sm text-plw-ink"
          >
            <option value="">Choose…</option>
            {CHANNELS.map((option) => (
              <option key={option.value} value={option.value}>
                {option.label}
              </option>
            ))}
          </select>
        </div>
        <TextArea
          label="Consent statement"
          hint="What the person agreed to, in their words or the form's words (10+ characters)."
          value={statement}
          maxLength={2000}
          onChange={(event) => setStatement(event.target.value)}
        />
        <TextField
          label="Evidence reference"
          hint="Where the proof is kept: form submission ID, call recording, signed document…"
          value={reference}
          maxLength={500}
          onChange={(event) => setReference(event.target.value)}
        />
        <TextField
          label="Date and time consent was given (US Pacific)"
          type="datetime-local"
          value={givenAt}
          onChange={(event) => setGivenAt(event.target.value)}
        />
        <ErrorLine message={write.error} />
      </div>
    </Dialog>
  );
}

function RevokeForm({
  contact,
  onClose,
  onSaved,
}: {
  contact: { id: string; email: string } | null;
  onClose: () => void;
  onSaved: () => void;
}) {
  const [reason, setReason] = useState('');
  const write = useWrite(onSaved);
  const save = async () => {
    if (!contact) return;
    if (await write.run(() => outreachAdmin.revokeConsent(contact.id, reason))) onClose();
  };
  return (
    <Dialog
      open={contact !== null}
      title="Record opt-out"
      description={
        contact
          ? `${contact.email} will be opted out and added to the suppression list, and any consent on file revoked. Use this for unsubscribe requests and replies asking to stop.`
          : undefined
      }
      onClose={onClose}
      footer={
        <>
          <Button variant="secondary" onClick={onClose}>
            Cancel
          </Button>
          <ConfirmButton
            variant="danger"
            label="Record opt-out"
            confirmLabel="Confirm: opt out and suppress"
            disabled={reason.trim().length < 3 || write.busy}
            onConfirm={save}
          />
        </>
      }
    >
      <div className="flex flex-col gap-4">
        <TextArea
          label="Reason"
          hint="Required. Kept in the audit history."
          value={reason}
          maxLength={1000}
          onChange={(event) => setReason(event.target.value)}
        />
        <p className="text-sm text-warning-700">{SYNC_NOTE}</p>
        <ErrorLine message={write.error} />
      </div>
    </Dialog>
  );
}

type ContactDialogProps = {
  contact: { id: string; email: string } | null;
  onClose: () => void;
  onSaved: () => void;
};

// Keyed by contact: the form always opens empty, never carrying another contact's answers.
export function ConsentDialog(props: ContactDialogProps) {
  return <ConsentForm key={props.contact?.id ?? 'closed'} {...props} />;
}

export function RevokeDialog(props: ContactDialogProps) {
  return <RevokeForm key={props.contact?.id ?? 'closed'} {...props} />;
}
