// n8n Code node "Check Failed Webhooks" (Workflow 08 "Outreach Alerts", mode: Run Once for All Items).
// A Schedule Trigger (every morning) → HTTP Request GET https://api.instantly.ai/api/v2/webhook-events
// with query success=false, from=<yesterday, YYYY-MM-DD>, limit=100 and an Instantly key that can read webhook
// events → this node → your notification node ({{ $json.subject }}, {{ $json.text }}).
// Catches what the Error Workflow cannot see: an event n8n never received (n8n down, wrong webhook auth), so no
// run exists to fail. Returns nothing when every delivery succeeded or a retry succeeded.
return $input.all().flatMap(({ json }) => {
  const events = Array.isArray(json.items) ? json.items : null;
  if (!events) {
    return [{ json: { urgent: true, subject: '[URGENT] Instantly webhook check failed',
      text: 'The webhook-events answer had no items list. Check the Instantly key and the request in Workflow 08.' } }];
  }
  const failed = events.filter((ev) => ev && ev.success !== true && ev.retry_successful !== true);
  if (failed.length === 0) return [];
  const lines = failed.slice(0, 20).map((ev) =>
    `- ${ev.timestamp_created ?? '?'} ${ev.lead_email ?? '(no lead)'} → HTTP ${ev.status_code ?? '?'}${ev.will_retry ? ' (will retry)' : ''}: ${String(ev.error_message ?? '').slice(0, 120)}`);
  return [{
    json: {
      urgent: true,
      failed: failed.length,
      subject: `[URGENT] ${failed.length}${json.next_starting_after && events.length >= 100 ? '+' : ''} Instantly webhook deliveries failed`,
      text: [
        'Instantly could not deliver these events to n8n. A reply or unsubscribe among them may be an opt-out that is not',
        'recorded: check each lead in the Instantly Unibox and use Record opt-out in Outreach Manager where needed.',
        '',
        ...lines,
        failed.length > 20 ? `…and ${failed.length - 20} more.` : '',
      ].join('\n').trimEnd(),
    },
  }];
});
