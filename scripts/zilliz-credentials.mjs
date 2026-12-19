/**
 * One parser for the Zilliz credentials file, shared by every script that needs
 * them (seed-zilliz.mjs, check-zilliz.mjs).
 *
 * Why a shared module: check-zilliz.mjs and seed-zilliz.mjs each carried their
 * own regex, and they drifted. The file's label is "API/Token --<64-hex>" (sic —
 * the product is spelled Zilliz, the file Zlliz), but both scripts looked for
 * /API\s*--/, which never matches a "API" followed by "/Token". So the seeder
 * died with "Zilliz credentials not found" while the live site worked fine: the
 * file was never the problem, the parsing was.
 *
 * Matching is deliberately loose about the label and strict about the value:
 * a Zilliz API key is a long hex string, so anchoring on that is what keeps
 * this working when the file's formatting changes again.
 *
 * Prefer the environment variables when they are set, so CI and a fresh clone
 * can supply credentials without the local file.
 */

import { existsSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');

/** Candidate locations, most specific first. */
const CANDIDATES = [
  path.resolve(ROOT, '../../ENV/Zlliz-Vector.env'),
  path.resolve(ROOT, '../../Zlliz-Vector.env'),
  path.resolve(ROOT, '../Zlliz-Vector.env'),
  path.resolve(ROOT, '../../ENV/zilliz-cloud-Dedicated-01-username-password.env'),
  path.resolve(ROOT, '../../zilliz-cloud-Dedicated-01-username-password.env'),
];

/** A Zilliz API key: 64 or more hex characters, on any line. */
const API_KEY_RE = /\b([0-9a-fA-F]{64,})\b/;
/** The public endpoint, e.g. https://in01-….vectordb.zillizcloud.com:443 */
const ENDPOINT_RE = /(https?:\/\/[^\s'"]+\.vectordb\.zillizcloud\.com(?::\d+)?)/;

function readCredentialFile() {
  for (const file of CANDIDATES) {
    try {
      if (existsSync(file)) return { file, text: readFileSync(file, 'utf8') };
    } catch {
      /* try the next candidate */
    }
  }
  return null;
}

/**
 * @returns {{apiKey: string, host: string, source: string}} host has any
 *   trailing port and slash removed — the Zilliz REST base is host:443 but the
 *   API rejects a base URL that carries it.
 */
export function zillizConfig() {
  const found = readCredentialFile();
  const parsed = found ? parse(found.text) : {};

  const apiKey = parsed.apiKey || process.env.ZILLIZ_API_KEY;
  // The endpoint's :443 port must go: Zilliz serves the REST API on the bare
  // host and 400s a base URL that repeats the default port.
  const rawHost = parsed.host || process.env.ZILLIZ_HOST;
  const host = rawHost ? rawHost.replace(/:\d+$/, '').replace(/\/$/, '') : undefined;

  if (!apiKey || !host) {
    const where = found ? found.file : 'Zlliz-Vector.env';
    console.error(
      `Zilliz credentials not found.\n  looked in: ${where}\n  ` +
        `api key: ${apiKey ? 'ok' : 'MISSING'} (a 64+ hex string, labelled API/Token)\n  ` +
        `host: ${host ? 'ok' : 'MISSING'} (a https://…vectordb.zillizcloud.com URL, labelled Public Endpoint)`,
    );
    process.exit(1);
  }
  return { apiKey, host, collection: process.env.ZILLIZ_COLLECTION || 'goal_semantic' };
}

function parse(text) {
  const apiKey = API_KEY_RE.exec(text)?.[1];
  const host = ENDPOINT_RE.exec(text)?.[1];
  return { apiKey, host };
}