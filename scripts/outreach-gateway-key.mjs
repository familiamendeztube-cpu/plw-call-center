#!/usr/bin/env node
// Creates the Outreach Manager gateway key without ever printing it (docs/OUTREACH-MANAGER.md, Deploy).
//   node scripts/outreach-gateway-key.mjs            first setup: SQL uses vault.create_secret
//   node scripts/outreach-gateway-key.mjs --rotate   rotation:    SQL uses vault.update_secret
// Writes two files to a private temp folder:
//   gateway.env  OUTREACH_ADMIN_GATEWAY_KEY=<key>  for: npx supabase secrets set --env-file <path>
//   vault.sql    the key's SHA-256 only            for: npx supabase db query --linked -f <path>
// The database only ever holds the hash. Delete the folder once both commands have run.
import { createHash, randomBytes } from 'node:crypto';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const key = randomBytes(32).toString('base64url'); // 43 characters; the database accepts 32 to 256
const hash = createHash('sha256').update(key, 'utf8').digest('hex');
const rotate = process.argv.includes('--rotate');
const sql = rotate
  ? `SELECT vault.update_secret((SELECT id FROM vault.secrets WHERE name = 'outreach_admin_gateway_sha256'), '${hash}');\n`
  : `SELECT vault.create_secret('${hash}', 'outreach_admin_gateway_sha256', 'Outreach Manager gateway key (SHA-256)');\n`;

const folder = mkdtempSync(join(tmpdir(), 'plw-outreach-gateway-'));
const envFile = join(folder, 'gateway.env');
const sqlFile = join(folder, 'vault.sql');
writeFileSync(envFile, `OUTREACH_ADMIN_GATEWAY_KEY=${key}\n`, { mode: 0o600 });
writeFileSync(sqlFile, sql, { mode: 0o600 });

console.log(`Gateway key created (not shown). Run, in this order:
  npx supabase secrets set --env-file "${envFile}"
  npx supabase db query --linked -f "${sqlFile}"
Then delete the folder: ${folder}`);
