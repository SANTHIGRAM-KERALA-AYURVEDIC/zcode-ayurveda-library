/**
 * Read the governance .mhtml the user attached, into plain text.
 *
 *   node scripts/read-mhtml.mjs <path>
 *
 * A Blink-saved .mhtml puts the page body in quoted-printable inside a
 * multipart wrapper. This decodes it so the document can be read and adapted,
 * rather than re-typed from memory.
 */

import { readFileSync } from 'node:fs';

const src = process.argv[2];
if (!src) {
  console.error('usage: node scripts/read-mhtml.mjs <path.mhtml>');
  process.exit(1);
}

const raw = readFileSync(src, 'utf8');

const m = raw.match(/<article[^>]*>([\s\S]*?)<\/article>/);
let body = m ? m[1] : raw;

// Quoted-printable, then the HTML wrapper.
body = body
  .replace(/=3D/g, '=')
  .replace(/=([0-9A-F]{2})/g, (_, h) => String.fromCharCode(parseInt(h, 16)))
  .replace(/<br\s*\/?>/g, '\n')
  .replace(/<\/(p|div|li|h[1-6]|pre|blockquote)>/g, '\n')
  .replace(/<[^>]*>/g, '')
  .replace(/</g, '<')
  .replace(/>/g, '>')
  .replace(/"/g, '"')
  .replace(/'/g, "'")
  .replace(/&/g, '&')
  .replace(/\n{3,}/g, '\n\n');

const lines = body.split(/\r?\n/);
const start = lines.findIndex((l) => l.startsWith('# '));
console.log(lines.slice(start >= 0 ? start : 0).join('\n'));