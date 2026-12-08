import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { parseCSV } from '../public/js/lib/csv.js';
import { guessMapping, findHeaderRow, applyMapping } from '../public/js/lib/mapping.js';

test('example CSV: columns map and every row has a date and a member', () => {
  const rows = parseCSV(readFileSync(new URL('../public/samples/example-attendance.csv', import.meta.url), 'utf8'));
  const at = findHeaderRow(rows);
  const header = rows[at];
  const mapping = guessMapping(header);
  for (const key of ['memberId', 'fullName', 'email', 'date', 'time', 'className', 'instructor', 'plan', 'status']) {
    assert.notEqual(mapping[key], undefined, `${key} should be matched`);
  }
  const visits = applyMapping(rows.slice(at + 1), mapping, header);
  assert.ok(Array.isArray(visits) && visits.length === 12, 'example has 12 visits');
  for (const v of visits) assert.ok(v.date && (v.memberId || v.email || v.name || v.fullName), 'each visit has a date and a member');
});

test('create page links the example CSV, and the file exists', () => {
  const html = readFileSync(new URL('../public/create.html', import.meta.url), 'utf8');
  assert.match(html, /href="samples\/example-attendance\.csv"/);
});
