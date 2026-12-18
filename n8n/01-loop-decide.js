// n8n Code node "Decide" (PLW - 01 - Lead Generation Loop, mode: Run Once for All Items), after "Search One Slot".
// Input: Workflow 01's "Count Approved" item; an empty item when that search stopped early (no new business: Search One
// Slot has Always Output Data on); an item with `error` when it failed (On Error: continue).
// Adds the search to the counts in this workflow's static data (see Start Loop), moves the rotation on by one slot,
// and searches again while this hour is under per_hour, the day under per_day and the day's lookup budget, the run is
// before Start Loop's deadline (max_minutes) and under the runaway guard max_searches_per_hour. A failure ends this
// hour's run (Workflow 01's error workflow alerts); the next hour starts again. Output → "Again?" (IF on {{ $json.again }}) → Search One Slot, which passes it to Workflow 01.
const start = $('Start Loop').first().json;
const T = start.targets;
const answer = $input.first()?.json ?? {};
const mem = $getWorkflowStaticData('global');
if (mem.day !== start.day) {
  mem.day = start.day;
  mem.approved_day = 0;
  mem.lookups_day = 0;
}
if (!mem.run || mem.run.key !== start.run_key) mem.run = { key: start.run_key, approved: 0, searches: 0 };

const failed = Boolean(answer.error);
const searched = answer.searched === true;
const approved = searched ? Math.max(0, Number(answer.approved) || 0) : 0;
const lookedUp = searched ? Math.max(0, Number(answer.looked_up) || 0) : 0;
mem.approved_day = (mem.approved_day || 0) + approved;
mem.lookups_day = (mem.lookups_day || 0) + lookedUp;
mem.run.approved += approved;
mem.run.searches += 1;
mem.slot_cursor = (Number.isInteger(mem.slot_cursor) ? mem.slot_cursor : start.slot) + 1;

const hourMet = mem.run.approved >= T.per_hour;
const dayMet = mem.approved_day >= T.per_day;
const budgetSpent = mem.lookups_day >= T.max_lookups_per_day;
const timeUp = Date.now() >= start.deadline;
const capped = mem.run.searches >= T.max_searches_per_hour;
const again = !failed && !hourMet && !dayMet && !budgetSpent && !timeUp && !capped;

return [{
  json: {
    loop: true,
    slot: mem.slot_cursor,
    max_new: Math.max(0, Math.min(T.max_new_per_search, T.max_lookups_per_day - mem.lookups_day)),
    again,
    run_key: start.run_key,
    day: start.day,
    approved_now: approved,
    approved_hour: mem.run.approved,
    approved_day: mem.approved_day,
    lookups_day: mem.lookups_day,
    searches: mem.run.searches,
    last_search: answer.search ?? null,
    stop_reason: again ? null
      : failed ? 'search_failed'
        : hourMet ? 'hour_target_met'
          : dayMet ? 'day_target_met'
            : budgetSpent ? 'day_lookups_spent'
              : timeUp ? 'time_up'
                : 'max_searches',
  },
}];
