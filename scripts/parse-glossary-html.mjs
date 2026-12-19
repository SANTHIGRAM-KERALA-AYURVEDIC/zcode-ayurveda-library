/**
 * Parse the curator's Google-Sheets HTML export into readable rows.
 *
 *   node scripts/parse-glossary-html.mjs [path]
 *
 * The export is a Sheets HTML file with one <td> per cell. This pulls the cells
 * out of the Master Glossary tab into plain rows so the glossary can be read,
 * diffed against glossary.json, and used as the source of truth the curator
 * maintains — rather than re-typed by anyone, me included.
 *
 * Untrusted input: a downloaded archive. It is parsed as HTML and never
 * executed, and it is not written back over anything.
 */

import { readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
const src = process.argv[2] || path.join(ROOT, '.local-trial', 'glossary-src', 'Master Glossary.html');

const html = readFileSync(src, 'utf8');

/** Strip tags and decode the entities Sheets escapes. */
function cellText(td) {
  return td
    .replace(/<[^>]*>/g, '')
    .replace(/&/g, '&')
    .replace(/</g, '<')
    .replace(/>/g, '>')
    .replace(/"/g, '"')
    .replace(/'/g, "'")
    .replace(/&nbsp;/g, ' ')
    .trim();
}

// Each row is a <tr>…</tr>; each cell a <td>…</td> in order.
const rows = [];
const trRe = /<tr[^>]*>([\s\S]*?)<\/tr>/g;
let tr;
while ((tr = trRe.exec(html))) {
  const cells = [];
  const tdRe = /<td[^>]*>([\s\S]*?)<\/td>/g;
  let td;
  while ((td = tdRe.exec(tr[1]))) cells.push(cellText(td[1]));
  if (cells.length) rows.push(cells);
}

if (!rows.length) {
  console.error('no rows parsed — is this the Master Glossary sheet?');
  process.exit(1);
}

const out = path.join(ROOT, '.local-trial', 'glossary-rows.tsv');
const lines = rows.map((r) => r.join('\t'));
writeFileSync(out, lines.join('\n') + '\n');

console.log(`parsed ${rows.length} rows → ${path.relative(ROOT, out)}`);
console.log(`\nheader (row 1): ${rows[0].join(' | ')}`);
console.log(`\nfirst 6 data rows:`);
for (const r of rows.slice(1, 7)) console.log('  ' + r.join(' | '));