import { useState } from 'react';
import { Badge } from '@/components/ui/Badge';
import { Button } from '@/components/ui/Button';
import { ErrorLine } from '@/features/outreach/components/shared';
import { emailFrameDocument } from '@/features/outreach/emailHtml';
import {
  outreachAdmin,
  type CampaignCheck,
  type ContentPreview,
  type PreviewStep,
} from '@/features/outreach/services/outreachAdminService';

// Frame widths: a 600px email plus the frame's 16px padding on each side; a common phone width.
const WIDTHS = { desktop: 632, mobile: 375 } as const;
type Device = keyof typeof WIDTHS;
type View = 'email' | 'text';

const VALUES_FROM: Record<string, string> = {
  instantly_lead: "Filled with this lead's variables as stored in Instantly.",
  database: "Filled with this lead's data as Workflow 03 maps it at import (not imported yet).",
  database_lead_unreadable:
    "Instantly's copy of this lead could not be read, so this is filled from the database.",
};

const CHECK_TONE = { ok: 'success', attention: 'danger', advice: 'warning' } as const;
const CHECK_WORD = { ok: 'OK', attention: 'Fix before sending', advice: 'Recommended' } as const;

function Segmented<T extends string>({
  label,
  options,
  value,
  onChange,
}: {
  label: string;
  options: [T, string][];
  value: T;
  onChange: (value: T) => void;
}) {
  return (
    <div
      role="group"
      aria-label={label}
      className="flex w-fit max-w-full flex-wrap gap-1 rounded-lg bg-neutral-100 p-1"
    >
      {options.map(([option, text]) => (
        <button
          key={option}
          type="button"
          aria-pressed={value === option}
          onClick={() => onChange(option)}
          className={`whitespace-nowrap rounded-md px-3 py-1.5 text-sm font-medium transition-colors ${
            value === option
              ? 'bg-white text-plw-ink shadow-sm'
              : 'text-neutral-500 hover:text-plw-ink'
          }`}
        >
          {text}
        </button>
      ))}
    </div>
  );
}

/** The sanitized email in a sandboxed frame, as tall as its content so nothing is cut off. */
function EmailFrame({ html, width }: { html: string; width: number }) {
  const [height, setHeight] = useState(320);
  return (
    <iframe
      key={width}
      title="Email as the recipient sees it"
      // No allow-scripts, forms or popups: nothing in the frame runs, submits or opens. allow-same-origin
      // only lets this page read the frame's height, so the whole email, footer included, is visible.
      sandbox="allow-same-origin"
      srcDoc={emailFrameDocument(html)}
      // Measured from the body (the root's scrollHeight never drops below the frame, so it could not
      // shrink), plus the frame's border, with scrolling off until the frame has its new height: a
      // scrollbar narrows the text, which then wraps taller and keeps the scrollbar.
      onLoad={(event) => {
        const frame = event.currentTarget;
        const doc = frame.contentDocument;
        if (!doc) return;
        doc.documentElement.style.overflow = 'hidden';
        const next =
          Math.ceil(doc.body.getBoundingClientRect().height) +
          frame.offsetHeight -
          frame.clientHeight;
        frame.style.height = `${next}px`;
        doc.documentElement.style.overflow = '';
        setHeight(next);
      }}
      className="block max-w-full rounded-md border border-neutral-200 bg-white"
      style={{ width, height }}
    />
  );
}

function Unresolved({ names }: { names: string[] }) {
  if (!names.length) return null;
  const sender = names.filter((name) => name.startsWith('sendingAccount'));
  const missing = names.filter((name) => !name.startsWith('sendingAccount'));
  return (
    <ul className="mt-2 list-disc pl-5 text-xs text-neutral-600" aria-label="Unresolved variables">
      {sender.length ? (
        <li>Filled by Instantly from the sending account's Sender Name: {sender.join(', ')}</li>
      ) : null}
      {missing.length ? (
        <li className="text-danger-700">No value for this lead: {missing.join(', ')}</li>
      ) : null}
    </ul>
  );
}

function Checks({ checks }: { checks: CampaignCheck[] }) {
  return (
    <div className="mt-4">
      <h5 className="font-semibold text-plw-ink">Campaign settings (read from Instantly)</h5>
      <ul className="mt-2 divide-y divide-neutral-200 rounded-lg border border-neutral-200">
        {checks.map((check) => (
          <li key={check.key} className="flex flex-wrap items-center gap-x-3 gap-y-1 px-3 py-2">
            <Badge tone={CHECK_TONE[check.state]}>{CHECK_WORD[check.state]}</Badge>
            <span className="min-w-0 flex-1">{check.label}</span>
            <span className="text-neutral-500 [overflow-wrap:anywhere]">{check.value}</span>
          </li>
        ))}
      </ul>
      <p className="mt-1 text-xs text-neutral-500">
        Change these in Instantly (campaign → Options). This screen never changes the campaign.
      </p>
    </div>
  );
}

function Steps({ steps, valuesFrom }: { steps: PreviewStep[]; valuesFrom?: string }) {
  const [stepIndex, setStepIndex] = useState('0');
  const [view, setView] = useState<View>('email');
  const [device, setDevice] = useState<Device>('desktop');
  const step = steps[Number(stepIndex)] ?? steps[0];
  return (
    <div className="mt-3 flex flex-col gap-3">
      <div className="flex flex-wrap gap-2">
        <Segmented
          label="Sequence step"
          options={steps.map((_, index) => [
            String(index),
            index === 0 ? 'Initial email' : `Follow-up ${index}`,
          ])}
          value={stepIndex}
          onChange={setStepIndex}
        />
        <Segmented
          label="Format"
          options={[
            ['email', 'Email'],
            ['text', 'Plain text'],
          ]}
          value={view}
          onChange={setView}
        />
        {view === 'email' ? (
          <Segmented
            label="Screen"
            options={[
              ['desktop', 'Desktop'],
              ['mobile', 'Mobile'],
            ]}
            value={device}
            onChange={setDevice}
          />
        ) : null}
      </div>
      <p className="text-xs text-neutral-500">
        {valuesFrom ? VALUES_FROM[valuesFrom] : null}
        {step.delay !== null
          ? ` Instantly delay setting for this step: ${step.delay} ${step.delayUnit}.`
          : ''}
      </p>
      {step.variants.length === 0 ? (
        <p className="text-neutral-500">This step has no email.</p>
      ) : null}
      {step.variants.map((variant, index) => (
        <div key={index} className="rounded-lg border border-dashed border-neutral-300 p-3">
          {step.variants.length > 1 || variant.disabled ? (
            <p className="text-xs font-semibold uppercase text-neutral-500">
              Variant {index + 1}
              {variant.disabled ? ' (disabled)' : ''}
            </p>
          ) : null}
          <p className="font-medium [overflow-wrap:anywhere]">
            Subject:{' '}
            {variant.subject || (
              <span className="font-normal text-neutral-500">
                (empty: Instantly reuses the previous step's subject and keeps the thread)
              </span>
            )}
          </p>
          <div className="mt-2 overflow-x-auto">
            {view === 'email' ? (
              <EmailFrame html={variant.html} width={WIDTHS[device]} />
            ) : (
              <pre className="whitespace-pre-wrap break-words font-sans text-plw-ink">
                {variant.text}
              </pre>
            )}
          </div>
          <Unresolved names={variant.unavailable} />
        </div>
      ))}
    </div>
  );
}

/**
 * The campaign's real emails, read from Instantly and filled with this lead's values. The HTML is
 * sanitized and shown in a sandboxed frame (emailHtml.ts); nothing in it can run, submit or navigate.
 */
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
      {template && 'variants' in template ? (
        <p className="mt-2 text-xs font-semibold uppercase text-warning-700">
          Preview only — not sent · campaign {template.campaignStatus}
        </p>
      ) : null}
      {template && 'variants' in template && template.steps?.length ? (
        <>
          <Steps steps={template.steps} valuesFrom={template.valuesFrom} />
          {template.checks ? <Checks checks={template.checks} /> : null}
        </>
      ) : null}
      {/* A server deployed before follow-ups and HTML sends only the first step as text. */}
      {template && 'variants' in template && !template.steps
        ? template.variants.map((variant, index) => (
            <div
              key={index}
              className="mt-3 rounded-lg border border-dashed border-neutral-300 p-3"
            >
              {template.variants.length > 1 || variant.disabled ? (
                <p className="text-xs font-semibold uppercase text-neutral-500">
                  Variant {index + 1}
                  {variant.disabled ? ' (disabled)' : ''}
                </p>
              ) : null}
              <p className="font-medium">Subject: {variant.subject}</p>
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
