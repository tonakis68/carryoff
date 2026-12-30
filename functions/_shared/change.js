// "Change booking": the customer changes the date, the times or the bags of a paid booking. The place stays the same.
import { bookToken } from './booktoken.js';
import { bookedBags, openFor } from './capacity.js';
import { db, eq } from './db.js';
import { sendMail, tpl } from './mail.js';
import { isOff } from './off.js';
import { LONG_AFTER_MIN, canCancelFree, minOf, nowInVarna, priceCents, validDate, validTime } from './pricing.js';
import { packPayments, parsePayments } from './stripe.js';
import { HttpError } from './util.js';

export const MIN_CHARGE = 50; // Stripe cannot charge less than EUR 0.50

// 'full': everything can change (until 2 hours before drop-off, the same limit as free cancellation).
// 'late': until drop-off, only the pick-up time and more bags. Otherwise a change could be used to reopen a refund.
export function changeMode(b, now = nowInVarna()) {
  if (b.status !== 'booked' || !b.payment_intent) return '';
  if (canCancelFree(b.drop_date, b.drop_time, now)) return 'full';
  return b.drop_date === now.date && now.minutes < minOf(b.drop_time) ? 'late' : '';
}

export const itemsKey = (i) => `${i.pack}-${i.med}-${i.large}`;
export const itemsOf = (b) => ({ pack: b.n_pack, med: b.n_med, large: b.n_large });
const count = (i) => i.pack + i.med + i.large;
// What the booking looks like now. A change is only made if nothing else changed it in the meantime.
export const fingerprint = (b) => [b.drop_date, b.drop_time, b.pick_time, itemsKey(itemsOf(b)), b.total_cents].join('|');
const lock = (b) => ({
  ref: eq(b.ref), status: eq('booked'), drop_date: eq(b.drop_date), drop_time: eq(b.drop_time), pick_time: eq(b.pick_time),
  n_pack: eq(b.n_pack), n_med: eq(b.n_med), n_large: eq(b.n_large), total_cents: eq(b.total_cents), payment_intent: eq(b.payment_intent),
});

// Check the wanted change and work out the new price. Throws the reason when it is not possible.
export async function planChange(env, bk, want) {
  const mode = changeMode(bk);
  if (!mode) throw new HttpError(409, 'too_late');
  const it = want.items || {}, items = { pack: it.pack ?? 0, med: it.med ?? 0, large: it.large ?? 0 };
  if (!Object.values(items).every((n) => Number.isInteger(n) && n >= 0 && n <= 10)) throw new HttpError(400, 'bad_items');
  if (count(items) < 1) throw new HttpError(400, 'no_bags');
  const { date, drop, pick } = want;
  if (!validDate(date) || !validTime(drop) || !validTime(pick)) throw new HttpError(400, 'bad_time');
  const dur = minOf(pick) - minOf(drop);
  if (dur < 30) throw new HttpError(400, 'bad_time');
  const old = itemsOf(bk), now = nowInVarna();
  if (date === bk.drop_date && drop === bk.drop_time && pick === bk.pick_time && itemsKey(items) === itemsKey(old)) throw new HttpError(400, 'no_change');
  if (mode === 'late' && (date !== bk.drop_date || drop !== bk.drop_time || Object.keys(old).some((k) => items[k] < old[k]))) throw new HttpError(409, 'late_limits');
  const lastDay = new Date(Date.parse(now.date + 'T00:00:00Z') + 60 * 864e5).toISOString().slice(0, 10);
  if (date < now.date || date > lastDay) throw new HttpError(400, 'bad_date');
  if (date === now.date && minOf(drop) < now.minutes - 15) throw new HttpError(400, 'in_the_past');

  const partner = (await db.select(env, 'partners', { filters: { id: eq(bk.partner_id) }, limit: 1 }))[0];
  const more = date !== bk.drop_date || count(items) > count(old);
  if (!partner || (more && (partner.paused || partner.active === false))) throw new HttpError(409, 'partner_unavailable');
  if (date !== bk.drop_date && isOff(partner.off_ranges, date)) throw new HttpError(409, 'closed');
  if (!openFor(partner.hours, date, drop, pick)) throw new HttpError(409, 'closed');
  if (more) {
    const held = (await bookedBags(env, { from: date, partnerId: partner.id }))[`${partner.id}|${date}`] || 0;
    const others = held - (date === bk.drop_date ? count(old) : 0);
    if (others + count(items) > (partner.cap ?? 20)) throw new HttpError(409, 'full');
  }

  // A discount stays, but never grows: at most the same amount and at most the same share of the price.
  const full = priceCents(items, dur), oldDisc = bk.discount_cents || 0, oldFull = bk.total_cents + oldDisc;
  let total = Math.max(MIN_CHARGE, full - Math.min(oldDisc, Math.round((full * oldDisc) / oldFull)));
  if (total > bk.total_cents && total - bk.total_cents < MIN_CHARGE) total = bk.total_cents; // too small to charge: free
  if (mode === 'late' && total < bk.total_cents) total = bk.total_cents; // no refunds this late
  return { mode, partner, items, date, drop, pick, total, diff: total - bk.total_cents, discount: Math.max(0, full - total), long: dur > LONG_AFTER_MIN, canCancel: canCancelFree(date, drop) };
}

// Save the change. Returns the new row, or null when the booking was changed, cancelled or checked in meanwhile.
export async function saveChange(env, bk, plan, payments) {
  const patch = {
    drop_date: plan.date, drop_time: plan.drop, pick_date: plan.date, pick_time: plan.pick,
    n_pack: plan.items.pack, n_med: plan.items.med, n_large: plan.items.large, total_cents: plan.total,
    payment_intent: packPayments(payments), ...(bk.discount_cents ? { discount_cents: plan.discount } : {}),
  };
  return (await db.update(env, 'bookings', lock(bk), patch))[0] || null;
}
export const undoChange = (env, row, bk) => db.update(env, 'bookings', lock(row), {
  drop_date: bk.drop_date, drop_time: bk.drop_time, pick_date: bk.pick_date, pick_time: bk.pick_time, n_pack: bk.n_pack, n_med: bk.n_med, n_large: bk.n_large,
  total_cents: bk.total_cents, payment_intent: bk.payment_intent, ...(bk.discount_cents ? { discount_cents: bk.discount_cents } : {}),
});

// How to take "cents" back from the payments, newest first.
export function splitRefund(bk, cents) {
  const list = parsePayments(bk.payment_intent, bk.total_cents), parts = [];
  for (const x of [...list].reverse()) {
    const c = Math.min(x.cents, cents); if (c <= 0) continue;
    parts.push({ pi: x.pi, cents: c, key: `change-${bk.ref}-${x.pi}-${x.cents}-${c}` }); x.cents -= c; cents -= c;
  }
  if (cents > 0) throw new HttpError(409, 'no_payment');
  return { left: list, parts };
}

// Tell the customer, the partner and the owner. sendMail never throws.
export async function mailChange(env, origin, bk, row, partner) {
  const k = await bookToken(env, row.ref), n = (b) => b.n_pack + b.n_med + b.n_large, eur = (c) => (c / 100).toFixed(2);
  const m = {
    ref: row.ref, name: row.customer_name, place: partner.name || '', partner: partner.name || row.partner_id, address: partner.address || '',
    date: row.drop_date, dropTime: row.drop_time, pickTime: row.pick_time, bags: n(row), total: eur(row.total_cents),
    was: { date: bk.drop_date, dropTime: bk.drop_time, pickTime: bk.pick_time, bags: n(bk) },
    paidMore: row.total_cents > bk.total_cents ? eur(row.total_cents - bk.total_cents) : '', back: row.total_cents < bk.total_cents ? eur(bk.total_cents - row.total_cents) : '',
    qrUrl: `${origin}/api/qr?ref=${row.ref}&k=${k}`, bookingUrl: `${origin}/?b=${row.ref}&k=${k}`,
  };
  await sendMail(env, { to: row.customer_email, ...tpl.bookingChanged(m) });
  if (partner.email) await sendMail(env, { to: partner.email, ...tpl.partnerBookingChanged(m) });
  if (env.OWNER_EMAIL) await sendMail(env, { to: env.OWNER_EMAIL, ...tpl.ownerBookingChanged(m) });
}
