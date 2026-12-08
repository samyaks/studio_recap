import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

// Parse Cloudflare Pages' _headers format: a path line, then indented header lines.
function parse(text) {
  const blocks = [];
  let cur = null;
  for (const raw of text.split('\n')) {
    if (!raw.trim() || raw.trim().startsWith('#')) continue;
    if (/^\S/.test(raw)) { cur = { path: raw.trim(), lines: [] }; blocks.push(cur); }
    else if (cur) cur.lines.push(raw.trim());
  }
  return blocks;
}

const blocks = parse(readFileSync(new URL('../public/_headers', import.meta.url), 'utf8'));

test('each path appears once (a repeated path replaces the earlier block on Cloudflare)', () => {
  const seen = new Set();
  for (const b of blocks) {
    assert.ok(!seen.has(b.path), `duplicate _headers path: ${b.path}`);
    seen.add(b.path);
  }
});

test('the create page allows Stripe, drops the strict policy, and is not cached', () => {
  for (const path of ['/create', '/create.html']) {
    const b = blocks.find((x) => x.path === path);
    assert.ok(b, `${path} block missing`);
    assert.ok(b.lines.includes('! Content-Security-Policy'), `${path} must detach the site-wide policy`);
    const csp = b.lines.find((l) => l.startsWith('Content-Security-Policy:'));
    assert.ok(csp && csp.includes('https://js.stripe.com'), `${path} must allow js.stripe.com in script-src`);
    assert.ok(b.lines.includes('Cache-Control: no-cache'), `${path} must not be cached`);
  }
});

test('the site-wide policy stays strict', () => {
  const b = blocks.find((x) => x.path === '/*');
  const csp = b.lines.find((l) => l.startsWith('Content-Security-Policy:'));
  assert.ok(csp.includes("script-src 'self';"));
  assert.ok(!csp.includes('stripe.com'));
});
