// Discount codes. The server is the only place that decides what a code is worth.
import { db, eq } from './db.js';
import { nowInVarna } from './pricing.js';
import { HttpError } from './util.js';

export const MIN_CHARGE = 50; // Stripe cannot charge less than 50 euro cents, so a code never takes a booking below that
export const normCode = (v) => String(v ?? '').trim().toUpperCase().replace(/\s+/g, '');
export const validCode = (c) => /^[A-Z0-9][A-Z0-9_-]{2,23}$/.test(c);

// How much a code takes off a total (euro cents).
export function discountCents(rule, totalCents) {
  const raw = rule.kind === 'percent' ? Math.round((totalCents * rule.value) / 100) : rule.value;
  return Math.max(0, Math.min(raw, totalCents - MIN_CHARGE));
}

// Paid bookings that already used a code (pending and cancelled ones do not count).
export async function usesOf(env, code, email) {
  const filters = { code: eq(code), status: 'not.in.(pending_payment,cancelled)' };
  if (email) filters.customer_email = eq(email);
  const rows = await db.select(env, 'bookings', { filters, select: 'ref', limit: 5000 });
  return rows.length;
}

// Looks a code up and checks every rule. Unknown and switched-off codes give the same answer, so codes cannot be probed.
// Throws HttpError(400, 'code_*'); returns { code, rule, discountCents }.
export async function checkCode(env, raw, { bags, totalCents, email = '', now = nowInVarna() }) {
  const code = normCode(raw);
  if (!validCode(code)) throw new HttpError(400, 'code_invalid');
  const rule = (await db.select(env, 'discount_codes', { filters: { code: eq(code) }, limit: 1 }).catch(() => []))[0];
  if (!rule || !rule.active) throw new HttpError(400, 'code_invalid');
  if ((rule.starts_on && now.date < rule.starts_on) || (rule.ends_on && now.date > rule.ends_on)) throw new HttpError(400, 'code_expired');
  if (rule.min_bags && bags < rule.min_bags) throw new HttpError(400, 'code_min_bags');
  if (rule.max_uses != null && (await usesOf(env, code)) >= rule.max_uses) throw new HttpError(400, 'code_used_up');
  if (rule.one_per_email && email && (await usesOf(env, code, email)) > 0) throw new HttpError(400, 'code_used');
  const cents = discountCents(rule, totalCents);
  if (cents < 1) throw new HttpError(400, 'code_no_effect');
  return { code, rule, discountCents: cents };
}
