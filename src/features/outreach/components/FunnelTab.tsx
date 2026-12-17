// Funnel: replies from contacts this engine emailed (stored by Workflow 07). A person reads each one and
// decides: continue qualifying by email, stop (an email opt-out), or hand a call to Alejandro. The callback
// is created only when the prospect agreed to a call and the number passes phone eligibility, checked by
// the database. Email first: a reply Workflow 07 reads as an explicit agreement to a call is handed to Alejandro by
// the database itself (decided by system:reply_rules); demo requests (a priority), interest and anything it could not
// hand over wait here for a person.
// Nothing here sends email.
import { useState } from 'react';
import { useAsync } from '@/app/useAsync';
import { appLocalInputToIso } from '@/app/dates';
import { Badge } from '@/components/ui/Badge';
import { Button } from '@/components/ui/Button';
import { Dialog } from '@/components/ui/Dialog';
import { Panel } from '@/components/ui/Panel';
import { StatusMessage } from '@/components/ui/StatusMessage';
import { TextField } from '@/components/ui/TextField';
import {
  ConfirmButton,
  ErrorLine,
  Loaded,
  Pager,
  SYNC_NOTE,
  TextArea,
} from '@/features/outreach/components/shared';
import { fmt, useWrite, words } from '@/features/outreach/outreachHelpers';
import {
  outreachAdmin,
  type FunnelDecisionStage,
  type FunnelReply,
  type FunnelRow,
  type FunnelView,
} from '@/features/outreach/services/outreachAdminService';

const VIEWS: FunnelView[] = ['needs_decision', 'replied', 'interested', 'qualifying', 'call_agreed', 'not_interested'];
const STAGE_TONE = {
  replied: 'navy',
  interested: 'gold',
  qualifying: 'gold',
  call_agreed: 'success',
  not_interested: 'neutral',
} as const;
const phone = (digits: string | null) =>
  digits && /^\d{10}$/.test(digits) ? `(${digits.slice(0, 3)}) ${digits.slice(3, 6)}-${digits.slice(6)}` : '—';

export function FunnelTab() {
  const [view, setView] = useState<FunnelView | ''>('needs_decision');
  const [page, setPage] = useState(1);
  const { state, reload } = useAsync(() => outreachAdmin.listFunnel({ stage: view, page }), [view, page]);
  const [deciding, setDeciding] = useState<{ row: FunnelRow; stage: FunnelDecisionStage } | null>(null);
  const [calling, setCalling] = useState<FunnelRow | null>(null);
  return (
    <div className="flex flex-col gap-4">
      <StatusMessage
        tone="info"
        title="Email first"
        description="Read each reply, then continue by email, stop, or — only when the prospect agreed to a call — create a callback for Alejandro. Opt-out replies never reach this list: Workflow 07 suppresses them automatically."
      />
      <Loaded state={state}>
        {(data) => (
          <>
            <div role="group" aria-label="Funnel stage" className="flex flex-wrap gap-2">
              {[...VIEWS, '' as const].map((value) => (
                <Button
                  key={value || 'all'}
                  size="sm"
                  aria-pressed={view === value}
                  variant={view === value ? 'primary' : 'secondary'}
                  onClick={() => {
                    setView(value);
                    setPage(1);
                  }}
                >
                  {value ? `${words(value)} (${data.counts[value] ?? 0})` : 'All'}
                </Button>
              ))}
            </div>
            <Panel className="overflow-hidden">
              {data.rows.length === 0 ? (
                <p className="p-4 text-sm text-neutral-600">No replies here.</p>
              ) : (
                <ul className="divide-y divide-neutral-200">
                  {data.rows.map((row) => (
                    <FunnelItem
                      key={row.contact_id}
                      row={row}
                      onDecide={(stage) => setDeciding({ row, stage })}
                      onCall={() => setCalling(row)}
                    />
                  ))}
                </ul>
              )}
              <Pager page={page} total={data.total} onPage={setPage} />
            </Panel>
            {data.unmatched.length ? (
              <Panel className="overflow-hidden">
                <h2 className="border-b border-neutral-200 p-4 font-semibold text-plw-ink">
                  Replies from addresses not in the outreach database
                </h2>
                <p className="px-4 pt-3 text-xs text-neutral-600">
                  Read them in Instantly. They cannot enter the funnel; if one asks to stop, block the address in Instantly.
                </p>
                <ul className="divide-y divide-neutral-200">
                  {data.unmatched.map((reply) => (
                    <li key={`${reply.email}-${reply.received_at}`} className="px-4 py-3 text-sm">
                      <div className="font-medium text-plw-ink [overflow-wrap:anywhere]">{reply.email}</div>
                      <ReplyText reply={reply} />
                    </li>
                  ))}
                </ul>
              </Panel>
            ) : null}
          </>
        )}
      </Loaded>
      <StageDialog
        key={deciding ? `${deciding.row.contact_id}-${deciding.stage}` : 'closed'}
        target={deciding}
        onClose={() => setDeciding(null)}
        onSaved={reload}
      />
      <CallbackDialog key={calling?.contact_id ?? 'closed'} row={calling} onClose={() => setCalling(null)} onSaved={reload} />
    </div>
  );
}

function FunnelItem({
  row,
  onDecide,
  onCall,
}: {
  row: FunnelRow;
  onDecide: (stage: FunnelDecisionStage) => void;
  onCall: () => void;
}) {
  const blocked = row.suppressed || row.opted_out;
  const qualifying = row.stage === 'interested' || row.stage === 'qualifying';
  const openCallback = row.callback && !row.callback.completed ? row.callback : null;
  const failing = row.call.checks.filter((check) => !check.ok).map((check) => words(check.key));
  return (
    <li className="flex flex-col gap-3 px-4 py-4 text-sm">
      <div className="flex flex-wrap items-start justify-between gap-2">
        <div>
          <div className="font-medium text-plw-ink">{row.business_name ?? '—'}</div>
          <div className="text-xs text-neutral-500 [overflow-wrap:anywhere]">
            {[row.full_name, row.email, [row.city, row.state].filter(Boolean).join(', ')].filter(Boolean).join(' · ')}
          </div>
        </div>
        <div className="flex flex-wrap gap-1.5">
          <Badge tone={STAGE_TONE[row.stage]}>{words(row.stage)}</Badge>
          {row.needs_decision ? <Badge tone="warning">new reply</Badge> : null}
          {blocked ? <Badge tone="danger">opted out of email</Badge> : null}
          {row.is_internal_test ? <Badge>internal test</Badge> : null}
        </div>
      </div>
      <ul className="flex flex-col gap-2">
        {row.replies.map((reply) => (
          <li key={reply.received_at} className="rounded-lg border border-neutral-200 p-3">
            <ReplyText reply={reply} />
          </li>
        ))}
        {row.reply_count > row.replies.length ? (
          <li className="text-xs text-neutral-500">{row.reply_count - row.replies.length} older replies in Instantly.</li>
        ) : null}
      </ul>
      {row.decisions.length ? (
        <ul className="text-xs text-neutral-600">
          {row.decisions.map((decision) => (
            <li key={`${decision.decided_at}-${decision.stage}`} className="[overflow-wrap:anywhere]">
              {fmt(decision.decided_at)} · {words(decision.stage)} by {decision.decided_by}: {decision.notes}
            </li>
          ))}
        </ul>
      ) : null}
      <div className="text-xs text-neutral-600">
        {openCallback
          ? `Callback for Alejandro: ${fmt(openCallback.due_at)} · ${openCallback.phone} (open).`
          : row.call.eligible
            ? `Listed number ${phone(row.call.phone)} can be called by Alejandro.`
            : `Listed number cannot be called (${failing.join(', ')}). A number the prospect gives is checked the same way.`}
      </div>
      <div className="flex flex-wrap gap-2">
        <Button size="sm" variant="secondary" disabled={blocked || qualifying} onClick={() => onDecide('interested')}>
          Interested
        </Button>
        <Button size="sm" variant="secondary" disabled={blocked || !qualifying} onClick={() => onDecide('qualifying')}>
          Add qualification note
        </Button>
        <Button size="sm" variant="secondary" disabled={row.stage === 'not_interested'} onClick={() => onDecide('not_interested')}>
          Not interested
        </Button>
        <Button size="sm" disabled={openCallback !== null} onClick={onCall}>
          Agreed to a call
        </Button>
      </div>
    </li>
  );
}

function ReplyText({ reply }: { reply: FunnelReply }) {
  return (
    <div className="flex flex-col gap-1">
      <div className="flex flex-wrap items-center gap-2 text-xs text-neutral-500">
        <span>{fmt(reply.received_at)}</span>
        {reply.signal === 'ambiguous' ? <Badge tone="warning">may be a no</Badge> : null}
        {reply.signal === 'call' ? <Badge tone="success">agreed to a call</Badge> : null}
        {reply.signal === 'demo' ? <Badge tone="gold">demo request · priority</Badge> : null}
        {reply.signal === 'interested' ? <Badge tone="navy">interested</Badge> : null}
        {reply.unibox_url?.startsWith('https://app.instantly.ai/') ? (
          <a href={reply.unibox_url} target="_blank" rel="noopener noreferrer nofollow" className="text-plw-navy underline">
            Open in Instantly
          </a>
        ) : null}
      </div>
      {reply.subject ? <div className="font-medium text-plw-ink [overflow-wrap:anywhere]">{reply.subject}</div> : null}
      <p className="whitespace-pre-wrap text-neutral-700 [overflow-wrap:anywhere]">{reply.snippet || '(no text)'}</p>
    </div>
  );
}

const STAGE_COPY: Record<FunnelDecisionStage, { title: string; hint: string; confirm: string }> = {
  interested: {
    title: 'Mark interested',
    hint: 'What they said and what to ask next by email.',
    confirm: 'Confirm: interested',
  },
  qualifying: {
    title: 'Qualification note',
    hint: 'One step of the email qualification: need, budget, timing, who decides.',
    confirm: 'Confirm: add note',
  },
  not_interested: {
    title: 'Not interested',
    hint: 'What they said.',
    confirm: 'Confirm: opt out of email',
  },
};

function StageDialog({
  target,
  onClose,
  onSaved,
}: {
  target: { row: FunnelRow; stage: FunnelDecisionStage } | null;
  onClose: () => void;
  onSaved: () => void;
}) {
  const [notes, setNotes] = useState('');
  const write = useWrite(onSaved);
  const copy = target ? STAGE_COPY[target.stage] : STAGE_COPY.interested;
  const save = async () => {
    if (!target) return;
    const done = await write.run(() => outreachAdmin.setFunnelStage(target.row.contact_id, target.stage, notes));
    if (done) onClose();
  };
  return (
    <Dialog
      open={target !== null}
      title={copy.title}
      description={target ? `${target.row.business_name ?? target.row.email} · ${target.row.email}` : undefined}
      onClose={onClose}
      footer={
        <>
          <Button variant="secondary" onClick={onClose}>
            Cancel
          </Button>
          <ConfirmButton
            variant={target?.stage === 'not_interested' ? 'danger' : 'primary'}
            label="Save"
            confirmLabel={copy.confirm}
            disabled={notes.trim().length < 3 || write.busy}
            onConfirm={save}
          />
        </>
      }
    >
      <div className="flex flex-col gap-4 text-sm">
        {target?.stage === 'not_interested' ? (
          <p className="text-sm text-warning-700">
            This records an email opt-out: the address is suppressed and never emailed again. {SYNC_NOTE}
          </p>
        ) : null}
        <TextArea
          label="Notes"
          hint={`${copy.hint} Required; kept in the audit history.`}
          value={notes}
          maxLength={2000}
          onChange={(event) => setNotes(event.target.value)}
        />
        <ErrorLine message={write.error} />
      </div>
    </Dialog>
  );
}

function CallbackDialog({
  row,
  onClose,
  onSaved,
}: {
  row: FunnelRow | null;
  onClose: () => void;
  onSaved: () => void;
}) {
  const [dueAt, setDueAt] = useState('');
  const [number, setNumber] = useState('');
  const [notes, setNotes] = useState('');
  const write = useWrite(onSaved);
  const save = async () => {
    if (!row) return;
    const done = await write.run(() =>
      outreachAdmin.createCallback({ contactId: row.contact_id, dueAt: appLocalInputToIso(dueAt), phone: number.trim(), notes })
    );
    if (done) onClose();
  };
  return (
    <Dialog
      open={row !== null}
      title="Agreed to a call"
      description={row ? `${row.business_name ?? row.email} · ${row.email}` : undefined}
      onClose={onClose}
      footer={
        <>
          <Button variant="secondary" onClick={onClose}>
            Cancel
          </Button>
          <ConfirmButton
            label="Create callback"
            confirmLabel="Confirm: callback for Alejandro"
            disabled={dueAt === '' || notes.trim().length < 3 || write.busy}
            onConfirm={save}
          />
        </>
      }
    >
      <div className="flex flex-col gap-4 text-sm">
        <p className="text-neutral-700">
          Only when the prospect agreed to a call in their reply. Alejandro gets the customer, a briefing note and a callback
          at that time. The number is checked first: a valid US number of a US business, not an internal test, and on neither
          do-not-call list. No AI dialer calls it.
        </p>
        <TextField
          label="Agreed call time (US Pacific)"
          type="datetime-local"
          value={dueAt}
          onChange={(event) => setDueAt(event.target.value)}
        />
        <TextField
          label="Number the prospect gave (optional)"
          hint={`Leave empty to use the listed number ${phone(row?.call.phone ?? null)}.`}
          value={number}
          maxLength={40}
          inputMode="tel"
          onChange={(event) => setNumber(event.target.value)}
        />
        <TextArea
          label="Notes for Alejandro"
          hint="What they want and what was agreed. Required; Alejandro sees it with the callback."
          value={notes}
          maxLength={2000}
          onChange={(event) => setNotes(event.target.value)}
        />
        <ErrorLine message={write.error} />
      </div>
    </Dialog>
  );
}
