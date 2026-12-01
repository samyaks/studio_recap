// Starts an embedded Stripe Checkout for one studio-year. The owner has a studio name and a year;
// the email is optional (a signed-in owner's email is passed so Stripe can prefill it, and Stripe asks
// for it otherwise). The card form opens inside the owner tool, so the owner never leaves the page
// and their upload stays loaded. /api/checkout-status then hands the page the unlock code, and the
// webhook emails the same code as a backup.
//
// STRIPE_SECRET_KEY       secret key (sk_test_... or sk_live_...). Never sent to the browser or written to logs.
// STRIPE_PUBLISHABLE_KEY  publishable key (pk_test_... or pk_live_...), sent to the browser to show the card form
// STRIPE_PRICE_ID         price_... for the $149 one-time price
import { normalizeStudioName } from '../../public/js/lib/unlock.js';
import { cleanName, MAX_NAME } from '../../server/studio-name.js';
import { STRIPE_VERSION } from '../../server/stripe.js';

const MAX_BODY = 8192; // 8kb
const MAX_EMAIL = 200;

function json(obj, status = 200) {
  return new Response(JSON.stringify(obj), { status, headers: { 'Content-Type': 'application/json' } });
}


// Reads at most `max` bytes, so a huge body is refused without being read whole.
async function readCapped(request, max) {
  if (!request.body) return '';
  const reader = request.body.getReader();
  const chunks = [];
  let size = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    size += value.byteLength;
    if (size > max) { try { await reader.cancel(); } catch { /* ignore */ } return null; }
    chunks.push(value);
  }
  const all = new Uint8Array(size);
  let at = 0;
  for (const c of chunks) { all.set(c, at); at += c.byteLength; }
  return new TextDecoder().decode(all);
}

// Integer 2000 through 2100. A numeric string is accepted so a form field can send "2026".
function parseYear(v) {
  if (typeof v === 'number' && Number.isInteger(v)) return v;
  if (typeof v === 'string' && /^\d+$/.test(v)) return Number(v);
  return null;
}

function validEmail(v) {
  return typeof v === 'string' && v.length > 0 && v.length <= MAX_EMAIL && !/\s/.test(v) && v.split('@').length === 2;
}

export async function handleCheckout(request, env, { fetchImpl = fetch } = {}) {
  const declared = request.headers.get('content-length');
  if (declared != null && declared !== '' && Number(declared) > MAX_BODY) return json({ error: 'too big' }, 400);
  const raw = await readCapped(request, MAX_BODY);
  if (raw === null) return json({ error: 'too big' }, 400);

  let body;
  try { body = JSON.parse(raw); } catch { return json({ error: 'bad body' }, 400); }
  if (!body || typeof body !== 'object' || Array.isArray(body)) return json({ error: 'bad body' }, 400);

  const name = typeof body.studioName === 'string' ? cleanName(body.studioName) : '';
  if (!name || name.length > MAX_NAME || !normalizeStudioName(name)) return json({ error: 'bad studio name' }, 400);
  const year = parseYear(body.year);
  if (year == null || year < 2000 || year > 2100) return json({ error: 'bad year' }, 400);
  const email = typeof body.email === 'string' ? body.email.trim() : '';
  if (email && !validEmail(email)) return json({ error: 'bad email' }, 400);
  // Checked after the body is valid. The secret key is never sent anywhere but Stripe's Authorization header.
  const publishableKey = typeof env.STRIPE_PUBLISHABLE_KEY === 'string' ? env.STRIPE_PUBLISHABLE_KEY.trim() : '';
  const pkMode = (/^pk_(test|live)_[A-Za-z0-9]+$/.exec(publishableKey) || [])[1];
  const skMode = (/^(?:sk|rk)_(test|live)_/.exec(String(env.STRIPE_SECRET_KEY || '').trim()) || [])[1];
  // Both keys must be from the same mode, or Stripe's form can't load the session.
  if (!skMode || !env.STRIPE_PRICE_ID || !pkMode || pkMode !== skMode) {
    return json({ error: 'not set up' }, 500);
  }

  const studioKey = normalizeStudioName(name);
  const params = new URLSearchParams();
  params.set('mode', 'payment');
  params.set('ui_mode', 'embedded_page');
  // Never leave the page: redirect-based payment methods are turned off, cards and wallets stay.
  params.set('redirect_on_completion', 'never');
  params.set('line_items[0][price]', env.STRIPE_PRICE_ID);
  params.set('line_items[0][quantity]', '1');
  if (email) params.set('customer_email', email);
  params.set('client_reference_id', `${studioKey}:${year}`);
  params.set('metadata[studio_name]', name);
  params.set('metadata[year]', String(year));
  params.set('metadata[studio_key]', studioKey);
  params.set('allow_promotion_codes', 'true');

  let res;
  try {
    res = await fetchImpl('https://api.stripe.com/v1/checkout/sessions', {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${env.STRIPE_SECRET_KEY}`,
        'Content-Type': 'application/x-www-form-urlencoded',
        'Stripe-Version': STRIPE_VERSION,
      },
      body: params.toString(),
    });
  } catch {
    console.error('checkout failed');
    return json({ error: 'checkout failed' }, 502);
  }
  if (!res.ok) {
    console.error('checkout failed', res.status);
    try { await res.body?.cancel(); } catch { /* ignore */ }
    return json({ error: 'checkout failed' }, 502);
  }
  let data;
  try { data = await res.json(); } catch { return json({ error: 'checkout failed' }, 502); }
  if (!data || typeof data.client_secret !== 'string' || !data.client_secret || typeof data.id !== 'string' || !/^cs_(test|live)_[A-Za-z0-9]+$/.test(data.id)) {
    return json({ error: 'checkout failed' }, 502);
  }
  return json({ clientSecret: data.client_secret, sessionId: data.id, publishableKey });
}

export async function onRequestPost({ request, env }) {
  return handleCheckout(request, env);
}
