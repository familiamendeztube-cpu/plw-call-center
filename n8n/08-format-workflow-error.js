// n8n Code node "Format Workflow Error" (Workflow 08 "Outreach Alerts", mode: Run Once for All Items), right after
// its Error Trigger. Set Workflow 08 as the Error Workflow (Workflow Settings) of Workflows 01, 02, 03, 04 and 07.
// Follow it with your notification node using {{ $json.subject }} and {{ $json.text }}.
// A failed run of 04 (unsubscribe sync) or 07 (reply opt-outs) may mean an opt-out is missing: urgent.
const URGENT = /\b0?(4|7)\b|unsubscrib|opt-?out|repl(y|ies)|suppress/i;

return $input.all().map(({ json }) => {
  const run = json.execution ?? json.trigger ?? {}; // "trigger" when the trigger node itself failed
  const name = String(json.workflow?.name ?? 'unknown workflow');
  const urgent = URGENT.test(name);
  const message = String(run.error?.message ?? 'no error message').slice(0, 500);
  return {
    json: {
      urgent,
      workflow: name,
      subject: `${urgent ? '[URGENT] ' : ''}Outreach workflow failed: ${name}`,
      text: [
        urgent
          ? 'An opt-out may be missing. Open the run, find the lead email, and use Record opt-out in Outreach Manager.'
          : 'Open the run and fix the cause. Nothing was sent by this alert.',
        `Workflow: ${name}`,
        `Failed node: ${run.lastNodeExecuted ?? (json.trigger ? 'the trigger' : 'unknown')}`,
        `Error: ${message}`,
        run.url ? `Run: ${run.url}` : 'Run: not saved (turn on saving failed executions in the workflow settings).',
        run.retryOf ? `Retry of run ${run.retryOf}` : '',
      ].filter(Boolean).join('\n'),
    },
  };
});
