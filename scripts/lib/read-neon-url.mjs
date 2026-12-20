/**
 * Read the Neon connection string from ENV/NEON.env without ever printing it.
 * The file holds the raw postgresql:// URL (possibly wrapped across lines), not KEY=VALUE pairs.
 */
import { readFileSync } from 'node:fs';
import path from 'path';
import { fileURLToPath } from 'url';

export function readNeonUrl() {
  const root = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', '..', '..', '..');
  const candidates = [
    path.join(root, 'ENV', 'NEON.env'),
  ];
  for (const f of candidates) {
    try {
      const text = readFileSync(f, 'utf-8');
      const idx = text.indexOf('postgresql://');
      if (idx === -1) continue;
      const url = text.slice(idx).replace(/\s+/g, '');
      if (url.length > 20) return url;
    } catch {
      // try next candidate
    }
  }
  return null;
}
