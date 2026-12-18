// n8n Code node "Start Loop" (PLW - 01 - Lead Generation Loop, mode: Run Once for All Items), after the Schedule
// Trigger (every hour at minute 5) or the Manual Trigger. 2026-12-18 (owner: 30 approved businesses an hour, enough
// for 100 emails a day).
// The loop: Start Loop → Go? → Search One Slot (Execute Workflow: Workflow 01, wait for completion, Always Output Data,
// On Error: continue) → Decide → Again? (true) → Search One Slot. Each call of Workflow 01 searches one slot of its
// rotation and reports what it looked up and what the database qualified.
// The counts live here, in this workflow's static data, which n8n saves after each scheduled run (a manual run reads
// them but does not save them): the rotation cursor and, per US Eastern day, the approved leads and contact lookups.
// per_day is above 100 because about one qualified lead in five fails a later email check (for example the US-business
// basis), and 100 emails a day needs about 100 openings. Change the targets here; Decide reads them from this node.
// 2026-12-18 (owner: the goal is 30 approved an hour, not a number of searches): a run searches until 30 are approved,
// or until max_minutes have passed so it ends before the next hour starts. max_searches_per_hour is only a guard
// against a runaway run (each Outscraper search is billed per result, even when every business is already stored).
const TARGETS = { per_hour: 30, per_day: 150, max_minutes: 50, max_searches_per_hour: 100, max_lookups_per_day: 500,
  max_new_per_search: 10 };

const stamp = Date.parse($input.first()?.json?.timestamp ?? '');
const at = new Date(Number.isFinite(stamp) ? stamp : Date.now());
const p = Object.fromEntries(new Intl.DateTimeFormat('en-CA', { timeZone: 'America/New_York', year: 'numeric',
  month: '2-digit', day: '2-digit', hour: '2-digit', hourCycle: 'h23' }).formatToParts(at).map((x) => [x.type, x.value]));
const day = `${p.year}-${p.month}-${p.day}`;
const runKey = `${day}T${p.hour}`;

const mem = $getWorkflowStaticData('global');
if (mem.day !== day) {
  mem.day = day;
  mem.approved_day = 0;
  mem.lookups_day = 0;
}
if (!Number.isInteger(mem.slot_cursor) || mem.slot_cursor < 0) mem.slot_cursor = Math.floor(at.getTime() / 3600000);
mem.run = { key: runKey, approved: 0, searches: 0 };

const dayMet = mem.approved_day >= TARGETS.per_day;
const budgetSpent = mem.lookups_day >= TARGETS.max_lookups_per_day;
const go = !dayMet && !budgetSpent;
return [{
  json: {
    loop: true,
    slot: mem.slot_cursor,
    max_new: Math.max(0, Math.min(TARGETS.max_new_per_search, TARGETS.max_lookups_per_day - mem.lookups_day)),
    go,
    run_key: runKey,
    day,
    approved_hour: 0,
    approved_day: mem.approved_day,
    lookups_day: mem.lookups_day,
    searches: 0,
    targets: TARGETS,
    deadline: Date.now() + TARGETS.max_minutes * 60000, // the real clock, not the trigger time
    stop_reason: go ? null : dayMet ? 'day_target_met' : 'day_lookups_spent',
  },
}];
