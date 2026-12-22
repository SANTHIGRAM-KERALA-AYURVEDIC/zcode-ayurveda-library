/**
 * Configure Cloudflare Rate Limiting Rules via API
 *
 * This replaces the D1-based rate limiter with Cloudflare's native
 * rate limiting rules, which run at the edge and don't consume D1 rows.
 *
 *   node scripts/setup-cloudflare-rate-limiting.mjs
 *
 * Requires: CLOUDFLARE_API_TOKEN and CLOUDFLARE_ACCOUNT_ID in Cloudflare.env
 */

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.join(__dirname, '..');
const WORKSPACE = path.resolve(__dirname, '../..');

const credFile = path.join(WORKSPACE, 'Cloudflare.env');
const raw = fs.readFileSync(credFile, 'utf8');
const token = raw.match(/cfat_[A-Za-z0-9_-]+/)?.[0];
const accountId = raw.match(/accounts\/([0-9a-f]+)/)?.[1];

if (!token || !accountId) {
  console.error('Missing Cloudflare token or account ID in Cloudflare.env');
  process.exit(1);
}

const ZONE_ID = 'your-zone-id-here'; // TODO: Replace with your zone ID

/** Rate limiting rules matching the current LIMITS in rate-limit.ts */
const RATE_LIMIT_RULES = [
  {
    description: 'ASK AI - 30 requests per 10 minutes per IP',
    expression: '(http.request.uri.path contains "/api/ask")',
    action: 'rate_limit',
    action_parameters: {
      rate: 30,
      period: 600, // 10 minutes in seconds
      same_as_previous: false,
    },
    disabled: false,
  },
  {
    description: 'Curation Draft - 20 requests per 10 minutes per IP',
    expression: '(http.request.uri.path contains "/api/curation/draft")',
    action: 'rate_limit',
    action_parameters: {
      rate: 20,
      period: 600,
      same_as_previous: false,
    },
    disabled: false,
  },
  {
    description: 'Zotero Search - 60 requests per 10 minutes per IP',
    expression: '(http.request.uri.path contains "/api/zotero/search")',
    action: 'rate_limit',
    action_parameters: {
      rate: 60,
      period: 600,
      same_as_previous: false,
    },
    disabled: false,
  },
  {
    description: 'Analytics - 60 requests per 10 minutes per IP',
    expression: '(http.request.uri.path contains "/api/analytics")',
    action: 'rate_limit',
    action_parameters: {
      rate: 60,
      period: 600,
      same_as_previous: false,
    },
    disabled: false,
  },
];

async function listExistingRules() {
  const url = `https://api.cloudflare.com/client/v4/zones/${ZONE_ID}/rate_limiting_rules`;
  const response = await fetch(url, {
    headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
  });
  const result = await response.json();
  if (!result.success) {
    throw new Error(`Failed to list rules: ${JSON.stringify(result.errors)}`);
  }
  return result.result || [];
}

async function createRule(rule) {
  const url = `https://api.cloudflare.com/client/v4/zones/${ZONE_ID}/rate_limiting_rules`;
  const response = await fetch(url, {
    method: 'POST',
    headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
    body: JSON.stringify(rule),
  });
  const result = await response.json();
  if (!result.success) {
    throw new Error(`Failed to create rule: ${JSON.stringify(result.errors)}`);
  }
  return result.result;
}

async function deleteRule(id) {
  const url = `https://api.cloudflare.com/client/v4/zones/${ZONE_ID}/rate_limiting_rules/${id}`;
  const response = await fetch(url, {
    method: 'DELETE',
    headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
  });
  const result = await response.json();
  if (!result.success) {
    throw new Error(`Failed to delete rule: ${JSON.stringify(result.errors)}`);
  }
}

async function main() {
  console.log('Fetching existing rate limiting rules...');
  const existing = await listExistingRules();

  // Delete existing rules that match our patterns
  const ourDescriptions = RATE_LIMIT_RULES.map(r => r.description);
  for (const rule of existing) {
    if (ourDescriptions.includes(rule.description)) {
      console.log(`Deleting existing rule: ${rule.description} (${rule.id})`);
      await deleteRule(rule.id);
    }
  }

  console.log('Creating new rate limiting rules...');
  for (const rule of RATE_LIMIT_RULES) {
    console.log(`Creating rule: ${rule.description}`);
    await createRule(rule);
  }

  console.log('\n✅ All rate limiting rules configured!');
  console.log('These run at the Cloudflare edge - no D1 rows written.');
}

main().catch(err => {
  console.error('Error:', err.message);
  process.exit(1);
});