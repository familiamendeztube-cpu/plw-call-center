#!/usr/bin/env node
// Live smoke test of the Outreach Manager gateway, after deploy. READ-ONLY: it reads only the
// overview, one row of the funnel, one review and its email preview (Instantly is only read), plus two
// write functions called directly WITHOUT the gateway key (which the database must refuse before reading
// anything) on IDs that do not exist. Nothing is sent, imported or changed.
//
// 1. In your own terminal (it asks for the admin passcode and an agent PIN without echoing them):
//      node --env-file=.env scripts/outreach-smoke-test.mjs --login
//    This signs in through staff-auth, exactly as the app does, WITHOUT opening the agent screen (no
//    presence, no softphone), and saves two fresh access tokens to TOKEN_FILE in your temp folder.
// 2. node --env-file=<TOKEN_FILE> scripts/outreach-smoke-test.mjs           (the twelve checks)
// 3. node --env-file=<TOKEN_FILE> scripts/outreach-smoke-test.mjs --logout  (ends both sessions, deletes the file)
// Tokens never appear on screen, in chat or on a command line, and last about an hour.

import { randomBytes } from 'node:crypto';
import { rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const NO_SUCH_ID = '00000000-0000-4000-8000-000000000000';
export const TOKEN_FILE = join(tmpdir(), 'plw-outreach-smoke.env');

/** Signs one staff member in through staff-auth and returns the access token, or throws without it. */
export async function staffToken({ url, anonKey, staffId, kind, secret, role, fetchImpl = globalThis.fetch }) {
  const response = await fetchImpl(`${url}/functions/v1/staff-auth`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', apikey: anonKey, Authorization: `Bearer ${anonKey}` },
    body: JSON.stringify({ action: 'login', staffId, kind, secret, deviceToken: randomBytes(24).toString('hex') }),
  });
  const data = await response.json().catch(() => null);
  const ok = data?.status === 'ok' && data.staff?.id === staffId && data.staff?.role === role;
  const token = ok ? data.session?.accessToken : null;
  if (typeof token !== 'string' || !token) {
    throw new Error(`${staffId}: sign-in refused (HTTP ${response.status}, ${data?.status ?? 'no answer'}).`);
  }
  return token;
}

/** Reads one line from the terminal; hidden input is never echoed. */
function ask(question, hidden) {
  const { stdin, stdout } = process;
  if (!stdin.isTTY) return Promise.reject(new Error('Run --login in your own terminal.'));
  return new Promise((resolve, reject) => {
    let value = '';
    const finish = (error) => {
      stdin.off('data', onData);
      stdin.setRawMode(false);
      stdin.pause();
      stdout.write('\n');
      if (error) reject(error);
      else resolve(hidden ? value : value.trim());
    };
    const onData = (chunk) => {
      for (const ch of chunk.toString('utf8')) {
        if (ch === '\r' || ch === '\n') return finish();
        if (ch === '\u0003') return finish(new Error('Cancelled.'));
        if (ch === '\u007f' || ch === '\b') {
          if (value && !hidden) stdout.write('\b \b');
          value = value.slice(0, -1);
        } else {
          value += ch;
          if (!hidden) stdout.write(ch);
        }
      }
    };
    stdout.write(question);
    stdin.setRawMode(true);
    stdin.resume();
    stdin.on('data', onData);
  });
}

/** Every check as { name, expected, got, pass }. */
export async function runSmoke({ url, anonKey, adminJwt, agentJwt, fetchImpl = globalThis.fetch }) {
  const post = async (path, { jwt, body = {}, headers = {} }) => {
    const response = await fetchImpl(`${url}${path}`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        apikey: anonKey,
        ...(jwt ? { Authorization: `Bearer ${jwt}` } : {}),
        ...headers,
      },
      body: JSON.stringify(body),
    });
    const payload = await response.json().catch(() => null);
    return { status: response.status, payload };
  };
  const fn = (jwt) => post('/functions/v1/outreach-admin', { jwt, body: { action: 'overview' } });
  const rpc = (name, jwt, body = {}, headers = {}) => post(`/rest/v1/rpc/${name}`, { jwt, body, headers });

  const checks = [];
  const check = (name, expected, result, pass) =>
    checks.push({ name, expected, got: `${result.status}${result.payload?.code ? ` ${result.payload.code}` : ''}`, pass: pass(result) });

  check('admin through outreach-admin sees the overview', '200 with metrics', await fn(adminJwt),
    (r) => r.status === 200 && typeof r.payload?.businesses === 'number' && typeof r.payload?.generated_at === 'string');
  check('admin through outreach-admin lists the funnel', '200, sending disabled',
    await post('/functions/v1/outreach-admin', { jwt: adminJwt, body: { action: 'list_funnel', pageSize: 1 } }),
    (r) => r.status === 200 && typeof r.payload?.counts === 'object' && Array.isArray(r.payload?.rows) && r.payload?.sending_enabled === false);
  // Read-only: lists one review, then previews it (Instantly is only read). With the Instantly key set, the
  // deployed function must answer with every step and the campaign settings (12-16 premium-email deploy).
  const listed = await post('/functions/v1/outreach-admin', { jwt: adminJwt, body: { action: 'list_content', pageSize: 1 } });
  const reviewId = listed.payload?.rows?.[0]?.id;
  const preview = listed.status !== 200 || !reviewId ? { ...listed, status: listed.status === 200 ? 'no review to preview' : listed.status }
    : await post('/functions/v1/outreach-admin', { jwt: adminJwt, body: { action: 'content_preview', reviewId } });
  const template = preview.payload?.template;
  check('admin previews the campaign email', '200; with Instantly: every step + settings',
    { ...preview, payload: { code: template?.status } },
    (r) => r.status === 'no review to preview' || (r.status === 200 && preview.payload?.previewOnly === true
      && (template?.status !== 'available' || (Array.isArray(template.steps) && Array.isArray(template.checks)))));
  if (template?.status === 'available' && Array.isArray(template.checks)) {
    const open = template.checks.filter((c) => c.state !== 'ok').map((c) => `${c.state === 'attention' ? 'FIX' : 'advice'} ${c.key}=${c.value}`);
    // Lead variables with no value (sender ones are filled by Instantly): for an imported lead, a field Workflow 03 did not map.
    const missing = [...new Set(template.steps.flatMap((s) => (s.variants ?? []).flatMap((v) => v.unavailable ?? [])))]
      .filter((name) => !name.startsWith('sendingAccount'));
    checks.at(-1).detail = `Instantly: campaign ${template.campaignStatus}, ${template.steps.length} step(s), values from ${template.valuesFrom}`
      + `, lead variables without a value: ${missing.join(', ') || 'none'}; `
      + (open.length ? open.join('; ') : 'every campaign check OK');
  }
  check('agent through outreach-admin is refused', '403', await fn(agentJwt), (r) => r.status === 403);
  check('no login through outreach-admin is refused', '401', await fn(null), (r) => r.status === 401);
  check('a forged token through outreach-admin is refused', '401', await fn('not-a-real-token'), (r) => r.status === 401);
  check('admin calling the database directly (no gateway key) is refused', '403 42501',
    await rpc('plw_outreach_admin_overview', adminJwt), (r) => r.status === 403 && r.payload?.code === '42501');
  check('admin calling directly with a guessed gateway key is refused', '403 42501',
    await rpc('plw_outreach_admin_overview', adminJwt, {}, { 'x-plw-outreach-gateway': 'x'.repeat(64) }),
    (r) => r.status === 403 && r.payload?.code === '42501');
  check('admin calling a write function directly is refused', '403 42501',
    await rpc('plw_outreach_admin_approve_lead', adminJwt, { p_lead_id: NO_SUCH_ID, p_contact_id: NO_SUCH_ID, p_notes: 'smoke test' }),
    (r) => r.status === 403 && r.payload?.code === '42501');
  check('admin creating a callback directly is refused', '403 42501',
    await rpc('plw_outreach_admin_create_callback', adminJwt, { p_contact_id: NO_SUCH_ID, p_due_at: new Date().toISOString(), p_phone: null, p_notes: 'smoke test' }),
    (r) => r.status === 403 && r.payload?.code === '42501');
  check('agent calling the database directly is refused', '403 42501',
    await rpc('plw_outreach_admin_overview', agentJwt), (r) => r.status === 403 && r.payload?.code === '42501');
  check('no login calling the database directly is refused', '401/403/404, never 200',
    await rpc('plw_outreach_admin_overview', null), (r) => [401, 403, 404].includes(r.status));
  return checks;
}

async function login() {
  const url = (process.env.SUPABASE_URL ?? process.env.VITE_SUPABASE_URL ?? '').replace(/\/+$/, '');
  const anonKey = process.env.SUPABASE_ANON_KEY ?? process.env.VITE_SUPABASE_ANON_KEY ?? '';
  if (!url || !anonKey) throw new Error('Run with --env-file=.env (it needs the Supabase URL and anon key).');
  console.log('Five wrong entries lock an account for 15 minutes.');
  const adminJwt = await staffToken({ url, anonKey, staffId: 'admin-1', kind: 'passcode', role: 'admin',
    secret: await ask('Admin passcode (hidden): ', true) });
  const agentId = await ask('Agent ID, for example agent-2: ', false);
  const agentJwt = await staffToken({ url, anonKey, staffId: agentId, kind: 'pin', role: 'agent',
    secret: await ask(`${agentId} PIN (hidden): `, true) });
  writeFileSync(TOKEN_FILE, `SUPABASE_URL=${url}\nSUPABASE_ANON_KEY=${anonKey}\nADMIN_JWT=${adminJwt}\nAGENT_JWT=${agentJwt}\n`, { mode: 0o600 });
  console.log(`Two fresh sessions saved (not shown) to ${TOKEN_FILE}. They expire in about an hour.`);
}

async function logout() {
  const url = (process.env.SUPABASE_URL ?? '').replace(/\/+$/, '');
  for (const [who, jwt] of [['admin', process.env.ADMIN_JWT], ['agent', process.env.AGENT_JWT]]) {
    const response = jwt
      ? await fetch(`${url}/auth/v1/logout?scope=local`, {
          method: 'POST',
          headers: { apikey: process.env.SUPABASE_ANON_KEY ?? '', Authorization: `Bearer ${jwt}` },
        })
      : null;
    console.log(`${who} smoke-test session ended: ${response ? `HTTP ${response.status}` : 'no token'}`);
  }
  rmSync(TOKEN_FILE, { force: true });
  console.log(`${TOKEN_FILE} deleted.`);
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1] && ['--login', '--logout'].includes(process.argv[2])) {
  try {
    await (process.argv[2] === '--login' ? login() : logout());
  } catch (error) {
    console.error(error.message);
    process.exitCode = 1;
  }
} else if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  const env = { url: process.env.SUPABASE_URL, anonKey: process.env.SUPABASE_ANON_KEY, adminJwt: process.env.ADMIN_JWT, agentJwt: process.env.AGENT_JWT };
  const missing = Object.entries({ SUPABASE_URL: env.url, SUPABASE_ANON_KEY: env.anonKey, ADMIN_JWT: env.adminJwt, AGENT_JWT: env.agentJwt })
    .filter(([, value]) => !value).map(([name]) => name);
  if (missing.length) {
    console.error(`Set ${missing.join(', ')} (see the top of this file).`);
    process.exit(1);
  }
  const checks = await runSmoke({ ...env, url: env.url.replace(/\/+$/, '') });
  for (const c of checks) {
    console.log(`${c.pass ? '✔' : '✖'} ${c.name}: expected ${c.expected}, got ${c.got}`);
    if (c.detail) console.log(`    ${c.detail}`);
  }
  const failed = checks.filter((c) => !c.pass).length;
  if (checks[0].got.startsWith('503')) console.log('\noutreach-admin answers 503: the gateway key or its Vault hash is not configured yet.');
  console.log(failed ? `\n${failed} check(s) failed.` : '\nAll gateway checks passed.');
  process.exitCode = failed ? 1 : 0;
}
