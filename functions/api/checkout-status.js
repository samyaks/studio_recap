// GET /api/checkout-status?session_id=cs_...
// The owner tool calls this while the embedded checkout is open. Once Stripe says the session is paid,
// it returns the unlock code for the studio name and year on that session, so the page unlocks
// right away with the owner's upload still loaded. The webhook emails the same code as a backup.
//
// Only sessions started by /api/checkout (they carry studio_name, year and studio_key metadata) get a code.
// Knowing a session id is what proves you are the buyer: Stripe makes it long and random, and only the
// browser that started the checkout has it.
//
// STRIPE_SECRET_KEY   to read the session from Stripe
// UNLOCK_PRIVATE_KEY  the whole contents of keys/private.pem
import { makeUnlockCode } from '../../server/sign-code.js';
import { STRIPE_VERSION } from '../../server/stripe.js';
import { normalizeStudioName } from '../../public/js/lib/unlock.js';

// 'no_payment_required' is a checkout made free by a 100% promo code.
const PAID = new Set(['paid', 'no_payment_required']);
const MAX_NAME = 120;
const SESSION_ID = /^cs_(test|live)_[A-Za-z0-9]{10,250}$/;

function json(obj, status = 200) {
  return new Response(JSON.stringify(obj), { status, headers: { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' } });
}

// Same cleanup as the webhook, so the page and the email get the same name and the same code.
function cleanName(v) {
  return String(v || '').replace(/[\u0000-\u001f\u007f-\u009f‪-‮⁦-⁩]+/g, ' ').replace(/\s+/g, ' ').trim();
}

function meta(session, key) {
  const m = session && session.metadata;
  if (!m || typeof m !== 'object') return '';
  const v = m[key];
  return typeof v === 'string' || typeof v === 'number' ? String(v).trim() : '';
}

export async function handleCheckoutStatus(request, env, { fetchImpl = fetch } = {}) {
  const id = new URL(request.url).searchParams.get('session_id') || '';
  if (!SESSION_ID.test(id)) return json({ error: 'bad session' }, 400);
  if (!env.STRIPE_SECRET_KEY || !env.UNLOCK_PRIVATE_KEY) return json({ error: 'not set up' }, 500);

  let res;
  try {
    res = await fetchImpl(`https://api.stripe.com/v1/checkout/sessions/${encodeURIComponent(id)}`, {
      method: 'GET',
      headers: { Authorization: `Bearer ${env.STRIPE_SECRET_KEY}`, 'Stripe-Version': STRIPE_VERSION },
    });
  } catch {
    console.error('checkout status failed');
    return json({ error: 'status failed' }, 502);
  }
  if (res.status === 404) {
    try { await res.body?.cancel(); } catch { /* ignore */ }
    return json({ error: 'no such session' }, 404);
  }
  if (!res.ok) {
    console.error('checkout status failed', res.status);
    try { await res.body?.cancel(); } catch { /* ignore */ }
    return json({ error: 'status failed' }, 502);
  }
  let session;
  try { session = await res.json(); } catch { return json({ error: 'status failed' }, 502); }
  if (!session || session.id !== id) return json({ error: 'status failed' }, 502);

  const name = cleanName(meta(session, 'studio_name'));
  const yearText = meta(session, 'year');
  if (!name || name.length > MAX_NAME || !normalizeStudioName(name) || !meta(session, 'studio_key') || !/^(?:20\d\d|2100)$/.test(yearText)) {
    return json({ error: 'not a recap checkout' }, 404);
  }
  const year = Number(yearText);
  if (session.status !== 'complete' || !PAID.has(session.payment_status)) {
    return json({ paid: false, status: typeof session.status === 'string' ? session.status : 'open' });
  }

  let code;
  try {
    code = await makeUnlockCode(env.UNLOCK_PRIVATE_KEY, name, year);
  } catch (e) {
    console.error('could not make code', id, e.message);
    return json({ error: 'not set up' }, 500);
  }
  const email = session.customer_details && typeof session.customer_details.email === 'string' ? session.customer_details.email : '';
  return json({ paid: true, code, studioName: name, year, email });
}

export async function onRequestGet({ request, env }) {
  return handleCheckoutStatus(request, env);
}
