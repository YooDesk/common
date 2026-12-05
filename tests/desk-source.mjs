import { readFile } from 'node:fs/promises';

export function deskAppSource() {
  return readFile(new URL('../packages/desk/app.js', import.meta.url), 'utf8');
}
