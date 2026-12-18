// The lead loop (2026-12-18, owner: 30 approved businesses an hour, enough for 100 emails a day):
// "PLW - 01 - Lead Generation Loop" holds every count in its static data and calls Workflow 01 once per search with
// { loop: true, slot, max_new }; Workflow 01's Pick Search Target searches that slot and Count Approved reports what the
// database qualified. The n8n/ Code nodes run as n8n runs them; the searches themselves are fictional.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

const AsyncFunction = (async () => {}).constructor;
const source = (file) => readFileSync(new URL(`../../n8n/${file}`, import.meta.url), 'utf8');

/** One Code node: `input` items, `nodes` what other nodes produced ($('Name')), `staticData`. */
function codeNode(file) {
  const run = new AsyncFunction('$input', '$', '$getWorkflowStaticData', source(file));
  return (input, nodes = {}, staticData) =>
    run({ all: () => input, first: () => input[0] }, (name) => {
      if (!nodes[name]) throw new Error(`${file} read node "${name}", which the test did not provide`);
      return { all: () => nodes[name], first: () => nodes[name][0] };
    }, staticData ? () => staticData : undefined);
}
const items = (list) => list.map((json) => ({ json }));
const one = async (promise) => (await promise)[0].json;

const PICK = codeNode('01-pick-search-target.js');
const COUNT = codeNode('01-count-approved.js');
const START = codeNode('01-loop-start.js');
const DECIDE = codeNode('01-loop-decide.js');

const at = (iso) => items([{ timestamp: iso }]); // a Schedule Trigger item
const ET_DAY = '2026-12-19';
const etHour = (h) => new Date(Date.UTC(2026, 11, 19, 5 + h, 5)).toISOString(); // 05:00Z = midnight US Eastern (EST)

test('Workflow 01 in a loop call searches the slot it is sent, caps lookups at max_new, and keeps nothing', async () => {
  const t = await one(PICK(items([{ loop: true, slot: 1000, max_new: 3 }])));
  assert.deepEqual([t.loop, t.rotation_hour, t.limits.max_new_per_run, t.limits.max_lookups_per_day], [true, 1000, 3, 500]);
  const u = await one(PICK(items([{ loop: true, slot: 1001, max_new: 50 }])));
  assert.deepEqual([u.rotation_hour, u.limits.max_new_per_run], [1001, 10], 'never more than 10 a search');
  assert.notDeepEqual([t.source, t.city, t.industry], [u.source, u.city, u.industry], 'consecutive slots differ');
  const seen = new Set();
  for (let s = 0; s < 682; s++) {
    const x = await one(PICK(items([{ loop: true, slot: s }])));
    seen.add(`${x.source}|${x.city}|${x.industry}`);
  }
  assert.equal(seen.size, 682, '682 consecutive slots cover every (source, city, trade) once');
  await assert.rejects(PICK(items([{ loop: true }])), /whole-number slot/);
  await assert.rejects(PICK(items([{ loop: true, slot: -1 }])), /whole-number slot/);
});

test('without loop: one slot by the clock, as before', async () => {
  const t = await one(PICK(at(new Date(500123 * 3600000 + 5 * 60000).toISOString())));
  assert.deepEqual([t.loop, t.rotation_hour, t.limits.max_new_per_run], [false, 500123, 10]);
});

test('Count Approved reports what one search looked up, stored and the database qualified', async () => {
  const target = items([{ loop: true, rotation_hour: 3, source: 'outscraper', industry: 'hvac', city: 'El Paso', state_code: 'TX' }]);
  const answers = items([
    { status: 'success', approved_for_outreach: true }, { status: 'success', approved_for_outreach: false },
    { status: 'duplicate', approved_for_outreach: false }, { status: 'success', approved_for_outreach: true },
  ]);
  const r = await one(COUNT(answers, { 'Pick Search Target': target }));
  assert.deepEqual([r.searched, r.loop, r.slot, r.looked_up, r.stored, r.approved], [true, true, 3, 4, 3, 2]);
  assert.equal(r.search, 'outscraper · hvac · El Paso, TX');
});

test('Start Loop resets the counts on a new US Eastern day, keeps the cursor, and stops at the day target or budget', async () => {
  const mem = { day: '2026-12-18', approved_day: 150, lookups_day: 500, slot_cursor: 77 };
  const s = await one(START(at(etHour(0)), {}, mem));
  assert.deepEqual([s.day, s.run_key, s.go, s.slot, s.approved_day, s.max_new], [ET_DAY, `${ET_DAY}T00`, true, 77, 0, 10]);
  assert.deepEqual(mem.run, { key: `${ET_DAY}T00`, approved: 0, searches: 0 });

  const met = { day: ET_DAY, approved_day: 150, lookups_day: 250, slot_cursor: 90 };
  const m = await one(START(at(etHour(5)), {}, met));
  assert.deepEqual([m.go, m.stop_reason], [false, 'day_target_met']);
  const spent = { day: ET_DAY, approved_day: 60, lookups_day: 500, slot_cursor: 90 };
  assert.deepEqual(await one(START(at(etHour(5)), {}, spent)).then((x) => [x.go, x.stop_reason]), [false, 'day_lookups_spent']);
  const fresh = {};
  const f = await one(START(at(etHour(1)), {}, fresh));
  assert.equal(f.slot, Math.floor(Date.parse(etHour(1)) / 3600000), 'first run starts the cursor at the clock');
});

test('Decide counts each search, moves the slot on, and stops on the hour target, a failure, the time limit or the guard', async () => {
  const mem = {};
  const start = await START(at(etHour(2)), {}, mem);
  const nodes = { 'Start Loop': start };
  const first = start[0].json.slot;

  const a = await one(DECIDE(items([{ searched: true, looked_up: 10, stored: 9, approved: 4, search: 'x' }]), nodes, mem));
  assert.deepEqual([a.again, a.slot, a.approved_hour, a.approved_day, a.lookups_day, a.searches], [true, first + 1, 4, 4, 10, 1]);
  const b = await one(DECIDE(items([{}]), nodes, mem));
  assert.deepEqual([b.again, b.slot, b.approved_hour, b.searches], [true, first + 2, 4, 2], 'a search with nothing new does not end the run');
  const c = await one(DECIDE(items([{ searched: true, looked_up: 10, approved: 27 }]), nodes, mem));
  assert.deepEqual([c.again, c.stop_reason, c.approved_hour], [false, 'hour_target_met', 31]);

  const m2 = {};
  const s2 = await START(at(etHour(3)), {}, m2);
  const failed = await one(DECIDE(items([{ error: 'Outscraper: 402' }]), { 'Start Loop': s2 }, m2));
  assert.deepEqual([failed.again, failed.stop_reason], [false, 'search_failed']);

  // No fixed number of searches: 30 searches with nothing approved still go on, while there is time.
  const m3 = {};
  const s3 = await START(at(etHour(4)), {}, m3);
  let d;
  for (let i = 0; i < 30; i++) d = await one(DECIDE(items([{ searched: true, looked_up: 1, approved: 0 }]), { 'Start Loop': s3 }, m3));
  assert.deepEqual([d.again, d.stop_reason, d.searches], [true, null, 30]);
  // 50 minutes after Start Loop (the real clock) the run ends, so it never overlaps the next hour.
  const realNow = Date.now;
  try {
    Date.now = () => s3[0].json.deadline;
    d = await one(DECIDE(items([{ searched: true, looked_up: 1, approved: 0 }]), { 'Start Loop': s3 }, m3));
  } finally {
    Date.now = realNow;
  }
  assert.deepEqual([d.again, d.stop_reason], [false, 'time_up']);
  assert.ok(Math.abs(s3[0].json.deadline - Date.now() - 50 * 60000) < 60000, 'deadline = start + 50 minutes');
  // The runaway guard: 100 searches.
  const m4 = {};
  const s4 = await START(at(etHour(5)), {}, m4);
  for (let i = 0; i < 100; i++) d = await one(DECIDE(items([{}]), { 'Start Loop': s4 }, m4));
  assert.deepEqual([d.again, d.stop_reason, d.searches], [false, 'max_searches', 100]);
});

test('the lookup budget caps the last search of the day and then stops it', async () => {
  const mem = { day: ET_DAY, approved_day: 50, lookups_day: 495, slot_cursor: 10 };
  const s = await one(START(at(etHour(6)), {}, mem));
  assert.deepEqual([s.go, s.max_new], [true, 5]);
  const target = await one(PICK(items([s])));
  assert.equal(target.limits.max_new_per_run, 5, 'Workflow 01 looks up at most what is left');
  const d = await one(DECIDE(items([{ searched: true, looked_up: 5, approved: 2 }]), { 'Start Loop': items([s]) }, mem));
  assert.deepEqual([d.again, d.stop_reason, d.lookups_day], [false, 'day_lookups_spent', 500]);
});

test('a simulated day: 30 approved an hour until 150, then nothing more is searched', async () => {
  const mem = {};
  const runHour = async (h, approvedPerSearch) => {
    const start = await START(at(etHour(h)), {}, mem);
    if (!start[0].json.go) return { searches: 0, stop: start[0].json.stop_reason };
    let input = start[0].json;
    for (let i = 0; i < 100; i++) {
      const target = await PICK(items([input]));
      const answers = items(Array.from({ length: target[0].json.limits.max_new_per_run },
        (_, k) => ({ status: 'success', approved_for_outreach: k < approvedPerSearch })));
      const report = await COUNT(answers, { 'Pick Search Target': target });
      const d = await one(DECIDE(report, { 'Start Loop': start }, mem));
      if (!d.again) return { searches: d.searches, stop: d.stop_reason, approvedHour: d.approved_hour };
      input = d;
    }
    throw new Error('the loop did not stop');
  };
  const h0 = await runHour(0, 4);
  assert.deepEqual([h0.searches, h0.approvedHour, h0.stop], [8, 32, 'hour_target_met'], '8 searches × 4 approved ≥ 30');
  await runHour(1, 4);
  await runHour(2, 4);
  await runHour(3, 4);
  assert.equal(mem.approved_day, 128);
  const h4 = await runHour(4, 4);
  assert.deepEqual([h4.searches, h4.stop, mem.approved_day], [6, 'day_target_met', 152]);
  const h5 = await runHour(5, 4);
  assert.deepEqual([h5.searches, h5.stop], [0, 'day_target_met'], 'no spend for the rest of the day');
  assert.equal(mem.lookups_day, 380, '38 searches × 10 lookups');
  const next = { ...mem };
  const nd = await one(START(at(new Date(Date.UTC(2026, 11, 20, 5, 5)).toISOString()), {}, next));
  assert.deepEqual([nd.go, nd.approved_day, nd.slot], [true, 0, mem.slot_cursor], 'the next day starts again where the rotation left off');
});
