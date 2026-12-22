#!/usr/bin/env node
// Compares the live outreach module with the repo's migrations (read-only on live).
//
//   node scripts/outreach-drift-check.mjs --through baseline   before the admin migration is applied
//   node scripts/outreach-drift-check.mjs --through admin      after it is applied
//   node scripts/outreach-drift-check.mjs --through recovery   after 20261215120000 (reservation recovery)
//   node scripts/outreach-drift-check.mjs --through b2b        after 20261216120000 (B2B eligibility)
//   node scripts/outreach-drift-check.mjs --through reply      after 20261216130000 (reply opt-outs)
//   node scripts/outreach-drift-check.mjs --through funnel     after 20261217120000 (email funnel)
//   node scripts/outreach-drift-check.mjs --through facts      after 20261218120000 (opening facts)
//   node scripts/outreach-drift-check.mjs --through nogate     after 20261219120000 (no Compliance gate)
//   node scripts/outreach-drift-check.mjs --through handoff    after 20261220120000 (reply hand-off to Alejandro)
//   node scripts/outreach-drift-check.mjs --through discovery  after 20261221120000 (Instantly Local Business Search source)
//   node scripts/outreach-drift-check.mjs --through autobatch  after 20261222120000 (automatic hourly import batches)
//   node scripts/outreach-drift-check.mjs --through widerrule  after 20261223120000 (wider email rule)
//   node scripts/outreach-drift-check.mjs --through freemail   after 20261224120000 (openings for free-mail addresses)
//   node scripts/outreach-drift-check.mjs --through runs25     after 20261225120000 (runs of 25 after approval)
//   node scripts/outreach-drift-check.mjs --through nocatchall after 20261226120000 (no catch-all addresses)
//   node scripts/outreach-drift-check.mjs --live-json f.json   compare a saved live fingerprint
//
// Covers the email_outreach schema (owner, ACL), the n8n role, tables and columns, constraints,
// indexes, triggers, RLS flags, policies, table/column/function grants, ownership and function
// definitions (scripts/sql/outreach_fingerprint.sql). Exit code 1 on any difference.
import { readFileSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { createTestDatabase } from './lib/testDatabase.mjs';

const SQL_PATH = fileURLToPath(new URL('./sql/outreach_fingerprint.sql', import.meta.url));
const THROUGH = {
  baseline: '20261214120001', // replay up to and including 20261214120000_email_outreach_baseline
  admin: '20261214120101', // ... and 20261214120100_outreach_manager_admin
  recovery: '20261215120001', // ... and 20261215120000_outreach_reservation_recovery
  b2b: '20261216120001', // ... and 20261216120000_outreach_b2b_eligibility
  reply: '20261216130001', // ... and 20261216130000_outreach_reply_optout
  funnel: '20261217120001', // ... and 20261217120000_outreach_email_funnel
  facts: '20261218120001', // ... and 20261218120000_outreach_opening_facts
  nogate: '20261219120001', // ... and 20261219120000_outreach_no_policy_gate
  handoff: '20261220120001', // ... and 20261220120000_outreach_reply_handoff
  discovery: '20261221120001', // ... and 20261221120000_outreach_discovery_sources
  autobatch: '20261222120001', // ... and 20261222120000_outreach_auto_batch
  widerrule: '20261223120001', // ... and 20261223120000_outreach_wider_email_rule
  freemail: '20261224120001', // ... and 20261224120000_outreach_free_mail_openings
  runs25: '20261225120001', // ... and 20261225120000_outreach_runs_of_25
  nocatchall: '20261226120001', // ... and 20261226120000_outreach_no_catch_all
};

function arg(name, fallback) {
  const index = process.argv.indexOf(name);
  return index === -1 ? fallback : process.argv[index + 1];
}

function parseFingerprint(text) {
  const start = text.search(/[[{]/);
  if (start === -1) throw new Error('No JSON in the live query output.');
  const parsed = JSON.parse(text.slice(start));
  const rows = Array.isArray(parsed) ? parsed : (parsed.rows ?? [parsed]);
  const value = rows[0].fingerprint;
  return typeof value === 'string' ? JSON.parse(value) : value;
}

function liveFingerprint() {
  const saved = arg('--live-json');
  if (saved) return parseFingerprint(readFileSync(saved, 'utf8'));
  const result = spawnSync(`npx supabase db query --linked -o json -f "${SQL_PATH}"`, {
    encoding: 'utf8',
    shell: true,
    maxBuffer: 64 * 1024 * 1024,
  });
  if (result.status !== 0) throw new Error(`Live query failed (exit ${result.status}).`);
  return parseFingerprint(result.stdout);
}

export async function fingerprintOf(db) {
  const { rows } = await db.query(readFileSync(SQL_PATH, 'utf8'));
  return rows[0].fingerprint;
}

export async function localFingerprint(through, { stripCr = false } = {}) {
  const db = await createTestDatabase({ before: THROUGH[through], stripCr });
  const fingerprint = await fingerprintOf(db);
  await db.close();
  return fingerprint;
}

function flatten(value, path = '', out = new Map()) {
  if (value && typeof value === 'object' && !Array.isArray(value)) {
    for (const key of Object.keys(value)) flatten(value[key], path ? `${path} > ${key}` : key, out);
  } else {
    out.set(path, JSON.stringify(value));
  }
  return out;
}

export function diffFingerprints(live, local) {
  const a = flatten(live);
  const b = flatten(local);
  const differences = [];
  for (const [key, value] of a) {
    if (!b.has(key)) differences.push(`only on live:   ${key} = ${value}`);
    else if (b.get(key) !== value) differences.push(`differs:        ${key}\n    live:  ${value}\n    repo:  ${b.get(key)}`);
  }
  for (const [key, value] of b) if (!a.has(key)) differences.push(`only in repo:   ${key} = ${value}`);
  return differences;
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  const through = arg('--through', 'admin');
  if (!THROUGH[through]) throw new Error(`--through must be one of: ${Object.keys(THROUGH).join(', ')}`);
  const [live, local] = [liveFingerprint(), await localFingerprint(through)];
  const differences = diffFingerprints(live, local);
  const counted = (fp) =>
    `${Object.keys(fp.relations ?? {}).length} relations, ${Object.keys(fp.constraints ?? {}).length} constraints, ` +
    `${Object.keys(fp.indexes ?? {}).length} indexes, ${Object.keys(fp.policies ?? {}).length} policies, ` +
    `${Object.keys(fp.functions ?? {}).length} functions`;
  console.log(`live: ${counted(live)}\nrepo (through ${through}): ${counted(local)}`);
  if (differences.length) {
    console.log(`\n${differences.length} difference(s):\n${differences.join('\n')}`);
    process.exit(1);
  }
  console.log('\nNo drift: live matches the repo migrations.');
}
