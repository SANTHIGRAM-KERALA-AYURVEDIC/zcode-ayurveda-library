// credentials.mjs — one place that knows where credential files live.
//
// The workspace root used to hold Cloudflare.env, Nvidia.env, Zlliz-Vector.env,
// Zotero.env and admin-login.env directly. They were moved into a subdirectory
// named ENV/ (GitHub Actions repository secrets are the sanctioned home now), and
// every script that read `../../<name>` at the workspace root started failing with
// a "credentials not found" that looked like a missing file rather than a move.
//
// So the lookup lives here once: check ENV/<name> first, fall back to the root.
// Add a caller here rather than writing another copy of this search.
import { existsSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');

/** Absolute path to a credential file, ENV/ first, workspace root second. */
export function credFile(name) {
  const inEnv = path.resolve(ROOT, '../../ENV', name);
  if (existsSync(inEnv)) return inEnv;
  return path.resolve(ROOT, '../../', name);
}

/** The file's contents, or null when neither location has it. */
export function readCred(name) {
  const file = credFile(name);
  try {
    return existsSync(file) ? readFileSync(file, 'utf8') : null;
  } catch {
    return null;
  }
}

/** First regex match inside a credential file — for bare tokens like cfat_… */
export function credMatch(name, re) {
  const text = readCred(name);
  return text ? (re.exec(text) || [])[0] ?? null : null;
}
