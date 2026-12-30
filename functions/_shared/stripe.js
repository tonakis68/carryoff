// Stripe over plain fetch (no library). Test or live mode is decided by the key you set.
import { hmacBytes, toHex, timingEq, HttpError, TERMS_VERSION } from './util.js';

export async function createCheckout(env, { ref, email, cents, name, successUrl, cancelUrl, description, meta = {}, expiresMin = 31 }) {
  const p = new URLSearchParams();
  p.set('mode', 'payment');
  p.set('success_url', successUrl);
  p.set('cancel_url', cancelUrl);
  p.set('client_reference_id', ref);
  p.set('customer_email', email);
  p.set('metadata[ref]', ref);
  p.set('payment_intent_data[metadata][ref]', ref);
  p.set('metadata[terms_version]', TERMS_VERSION);
  p.set('metadata[terms_accepted_at]', new Date().toISOString());
  p.set('payment_intent_data[metadata][terms_version]', TERMS_VERSION);
  p.set('payment_intent_data[description]', description);
  p.set('line_items[0][quantity]', '1');
  p.set('line_items[0][price_data][currency]', 'eur');
  p.set('line_items[0][price_data][unit_amount]', String(cents));
  p.set('line_items[0][price_data][product_data][name]', name);
  for (const [k, v] of Object.entries(meta)) { p.set(`metadata[${k}]`, v); p.set(`payment_intent_data[metadata][${k}]`, v); }
  p.set('expires_at', String(Math.floor(Date.now() / 1000) + expiresMin * 60)); // Stripe: at least 30 minutes, at most 24 hours
  const res = await fetch('https://api.stripe.com/v1/checkout/sessions', {
    method: 'POST',
    headers: { authorization: `Bearer ${env.STRIPE_SECRET_KEY}`, 'content-type': 'application/x-www-form-urlencoded' },
    body: p.toString(),
  });
  const j = await res.json().catch(() => ({}));
  if (!res.ok || !j.url) {
    console.error('stripe checkout', res.status, JSON.stringify(j).slice(0, 300));
    throw new HttpError(502, 'payment_error', String(j?.error?.message || `Stripe answered ${res.status}`).replace(/(sk|rk|pk)_(test|live)_\w+/g, '[key]').slice(0, 200));
  }
  return { id: j.id, url: j.url };
}

// Verify the "Stripe-Signature" header: HMAC-SHA256 of "<timestamp>.<raw body>" with the webhook secret.
export async function verifyWebhook(env, rawBody, header, toleranceSec = 300, nowSec = Math.floor(Date.now() / 1000)) {
  if (!env.STRIPE_WEBHOOK_SECRET || !header) return false;
  const parts = header.split(',').map((s) => s.trim().split('='));
  const t = parts.find(([k]) => k === 't')?.[1];
  const sigs = parts.filter(([k]) => k === 'v1').map(([, v]) => v);
  if (!t || !sigs.length || Math.abs(nowSec - Number(t)) > toleranceSec) return false;
  const expected = toHex(await hmacBytes(env.STRIPE_WEBHOOK_SECRET, `${t}.${rawBody}`));
  return sigs.some((s) => timingEq(s, expected));
}

// A booking can have more than one card payment: the first one, and extra ones after "Change booking".
// bookings.payment_intent holds "pi_1" (one payment, the whole total) or "pi_1:499,pi_2:100" (cents still paid on each).
export function parsePayments(str, totalCents) {
  return String(str || '').split(',').filter(Boolean).map((x) => { const [pi, c] = x.split(':'); return { pi, cents: c === undefined ? totalCents : Number(c) }; });
}
export const packPayments = (list) => list.map((x) => `${x.pi}:${x.cents}`).join(',');

// One refund. Without "cents" Stripe gives back everything that is left. The idempotency key makes a repeated tap safe.
export async function refundOne(env, { pi, cents, ref, key }) {
  const body = new URLSearchParams({ payment_intent: pi, 'metadata[ref]': ref });
  if (cents !== undefined) body.set('amount', String(cents));
  const res = await fetch('https://api.stripe.com/v1/refunds', {
    method: 'POST',
    headers: { authorization: `Bearer ${env.STRIPE_SECRET_KEY}`, 'content-type': 'application/x-www-form-urlencoded', 'idempotency-key': key },
    body: body.toString(),
  });
  const j = await res.json().catch(() => ({}));
  if (!res.ok) {
    console.error('stripe refund', res.status, JSON.stringify(j).slice(0, 300));
    throw new HttpError(502, 'refund_failed');
  }
  return { id: j.id };
}

// Full refund of a paid booking, across all its payments.
export async function refundPayment(env, { paymentIntent, ref }) {
  const list = parsePayments(paymentIntent, 1).filter((x) => x.cents > 0);
  for (const [i, x] of list.entries()) await refundOne(env, { pi: x.pi, ref, key: i ? `refund-${ref}-${x.pi}` : `refund-${ref}` });
}

// Close an unpaid checkout link (best effort): used when a late-fee link is sent again.
export async function expireCheckout(env, id) {
  try {
    await fetch(`https://api.stripe.com/v1/checkout/sessions/${encodeURIComponent(id)}/expire`, { method: 'POST', headers: { authorization: `Bearer ${env.STRIPE_SECRET_KEY}` } });
  } catch (e) { console.error('stripe expire', String(e).slice(0, 100)); }
}
