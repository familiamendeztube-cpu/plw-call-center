#!/usr/bin/env node
// Live smoke test of the Outreach Manager gateway, after deploy. READ-ONLY: it calls only the
// overview, plus one write function directly WITHOUT the gateway key (which the database must refuse
// before reading anything) on IDs that do not exist. Nothing is sent, imported or changed.
//
//   SUPABASE_URL=https://<ref>.supabase.co SUPABASE_ANON_KEY=<anon key> \
//   ADMIN_JWT=<admin access token> AGENT_JWT=<agent access token> node scripts/outreach-smoke-test.mjs
//
// Access tokens: sign in to the app (admin in one browser, an agent in a private window), open the
// developer console and run
//   JSON.parse(localStorage.getItem(Object.keys(localStorage).find((k) => k.endsWith('-auth-token')))).access_token
// Tokens last about an hour. They are read from the environment and never printed.

import { fileURLToPath } from 'node:url';

const NO_SUCH_ID = '00000000-0000-4000-8000-000000000000';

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
  check('agent calling the database directly is refused', '403 42501',
    await rpc('plw_outreach_admin_overview', agentJwt), (r) => r.status === 403 && r.payload?.code === '42501');
  check('no login calling the database directly is refused', '401/403/404, never 200',
    await rpc('plw_outreach_admin_overview', null), (r) => [401, 403, 404].includes(r.status));
  return checks;
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  const env = { url: process.env.SUPABASE_URL, anonKey: process.env.SUPABASE_ANON_KEY, adminJwt: process.env.ADMIN_JWT, agentJwt: process.env.AGENT_JWT };
  const missing = Object.entries({ SUPABASE_URL: env.url, SUPABASE_ANON_KEY: env.anonKey, ADMIN_JWT: env.adminJwt, AGENT_JWT: env.agentJwt })
    .filter(([, value]) => !value).map(([name]) => name);
  if (missing.length) {
    console.error(`Set ${missing.join(', ')} (see the top of this file).`);
    process.exit(1);
  }
  const checks = await runSmoke({ ...env, url: env.url.replace(/\/+$/, '') });
  for (const c of checks) console.log(`${c.pass ? '✔' : '✖'} ${c.name}: expected ${c.expected}, got ${c.got}`);
  const failed = checks.filter((c) => !c.pass).length;
  if (checks[0].got.startsWith('503')) console.log('\noutreach-admin answers 503: the gateway key or its Vault hash is not configured yet.');
  console.log(failed ? `\n${failed} check(s) failed.` : '\nAll gateway checks passed.');
  process.exitCode = failed ? 1 : 0;
}
