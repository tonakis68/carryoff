import { bookToken, pickupPin } from '../../_shared/booktoken.js';
import { db, eq } from '../../_shared/db.js';
import { sendMail, tpl } from '../../_shared/mail.js';
import { nowInVarna } from '../../_shared/pricing.js';
import { requirePartner } from '../../_shared/partnerauth.js';
import { refundPayment } from '../../_shared/stripe.js';
import { HttpError, handler, json, needEnv, readJson, requireSameOrigin, timingEq } from '../../_shared/util.js';

const MAX_PIN_TRIES = 5;

// Has the customer proved the bags are theirs? Returns 'qr', 'pin' or 'id', or throws.
async function checkProof(env, bk, proof) {
  const p = proof && typeof proof === 'object' ? proof : {};
  if (p.k) {
    if (timingEq(String(p.k), await bookToken(env, bk.ref))) return 'qr';
    throw new HttpError(403, 'wrong_qr');
  }
  if (p.pin !== undefined) {
    if ((bk.pin_fails || 0) >= MAX_PIN_TRIES) throw new HttpError(429, 'pin_locked');
    // Count the try first, so parallel guesses cannot beat the limit.
    const n = (bk.pin_fails || 0) + 1;
    const got = await db.update(env, 'bookings', { ref: eq(bk.ref), pin_fails: eq(bk.pin_fails || 0) }, { pin_fails: n });
    if (!got.length) throw new HttpError(409, 'try_again');
    if (!timingEq(String(p.pin), await pickupPin(env, bk.ref))) throw new HttpError(403, n >= MAX_PIN_TRIES ? 'pin_locked' : 'wrong_pin');
    await db.update(env, 'bookings', { ref: eq(bk.ref) }, { pin_fails: 0 });
    return 'pin';
  }
  if (p.id === true) return 'id'; // the partner compared the full name with the photo ID; the owner is told
  throw new HttpError(403, 'proof_needed');
}

// A partner changes one booking: bags received, bags handed back, or bags refused (with automatic refund).
export const onRequestPost = handler(async ({ request, env }) => {
  requireSameOrigin(request);
  needEnv(env, ['SUPABASE_URL', 'SUPABASE_SECRET_KEY', 'SESSION_SECRET']);
  const { partner, by } = await requirePartner(env, request), s = { sub: partner.id };
  const b = await readJson(request, 400000);
  const ref = String(b.ref || '').toUpperCase();
  if (!/^CO-[A-Z0-9]{5}$/.test(ref)) throw new HttpError(400, 'bad_ref');
  const bk = (await db.select(env, 'bookings', { filters: { ref: eq(ref), partner_id: eq(s.sub) }, limit: 1 }))[0];
  if (!bk) throw new HttpError(404, 'not_found'); // also when it belongs to another partner
  const checked = 'pin_fails' in bk; // false until supabase/stage5.sql has been run: hand-back then works as before
  const bags = bk.n_pack + bk.n_med + bk.n_large;
  const where = (status) => ({ ref: eq(ref), partner_id: eq(s.sub), status: eq(status) }); // the status filter makes a double tap harmless

  if (b.action === 'checkin') {
    if (bk.status !== 'booked') throw new HttpError(409, 'wrong_status');
    if (bk.drop_date > nowInVarna().date) throw new HttpError(409, 'not_today');
    const tags = Array.isArray(b.tags) ? b.tags.map((t) => String(t).trim()) : [];
    if (tags.length !== bags || tags.some((t) => !t || t.length > 20) || new Set(tags).size !== tags.length) throw new HttpError(400, 'bad_tags');
    const photo = String(b.photo || '');
    if (!/^data:image\/jpeg;base64,[A-Za-z0-9+/=]+$/.test(photo) || photo.length > 300000) throw new HttpError(400, 'bad_photo');
    const done = await db.update(env, 'bookings', where('booked'), { status: 'stored', tags, photo_data: photo, stored_at: new Date().toISOString(), ...(checked ? { stored_by: by } : {}) });
    const origin = new URL(request.url).origin, k = await bookToken(env, ref);
    if (done.length) await sendMail(env, { to: bk.customer_email, ...tpl.bagsReceived({ ref, pin: checked ? await pickupPin(env, ref) : '', name: bk.customer_name, qrUrl: `${origin}/api/qr?ref=${ref}&k=${k}`, bookingUrl: `${origin}/?paid=${ref}&k=${k}`, place: partner.name || '', bags, tags: tags.join(', '), tagCount: tags.length, lastPickup: `${new Intl.DateTimeFormat('en-GB', { weekday: 'short', day: 'numeric', month: 'short', timeZone: 'UTC' }).format(new Date(bk.pick_date + 'T00:00:00Z'))}, ${bk.pick_time}` }) });
    return json({ ok: true, status: 'stored', by: checked ? by : '', at: new Intl.DateTimeFormat('en-GB', { timeZone: 'Europe/Sofia', hour: '2-digit', minute: '2-digit', hourCycle: 'h23' }).format(new Date()) });
  }

  // First half of a hand-back: check the QR code or PIN, so the page can unlock the bags.
  if (b.action === 'verify') {
    if (bk.status !== 'stored') throw new HttpError(409, 'wrong_status');
    if (!b.proof || b.proof.id) throw new HttpError(400, 'bad_proof');
    return json({ ok: true, how: await checkProof(env, bk, b.proof) });
  }
  // The customer cannot show a code: give the full name, to compare with their photo ID.
  if (b.action === 'fullname') {
    if (bk.status !== 'stored') throw new HttpError(409, 'wrong_status');
    return json({ ok: true, fullName: bk.customer_name });
  }

  if (b.action === 'return') {
    if (bk.status !== 'stored') throw new HttpError(409, 'wrong_status');
    const how = checked ? await checkProof(env, bk, b.proof) : null;
    const done = await db.update(env, 'bookings', where('stored'), { status: 'returned', returned_at: new Date().toISOString(), ...(checked ? { returned_by: by, return_proof: how } : {}) });
    if (done.length && how === 'id' && env.OWNER_EMAIL) await sendMail(env, { to: env.OWNER_EMAIL, ...tpl.returnedWithoutCode({ ref, partner: partner.name, by, bags, tags: (bk.tags || []).join(', '), pinFails: bk.pin_fails || 0 }) });
    if (done.length) await sendMail(env, { to: bk.customer_email, ...tpl.bagsReturned({ name: bk.customer_name }) });
    return json({ ok: true, status: 'returned', by: checked ? by : '', how: how || '' });
  }

  if (b.action === 'refuse') {
    if (bk.status !== 'booked' && bk.status !== 'stored') throw new HttpError(409, 'wrong_status');
    needEnv(env, ['STRIPE_SECRET_KEY']);
    // Refund first: if Stripe fails, nothing changes and the partner can tap again.
    if (bk.payment_intent) await refundPayment(env, { paymentIntent: bk.payment_intent, ref });
    else console.error('refuse without payment_intent', ref); // booking paid before stage 3: refund it by hand in Stripe
    const done = await db.update(env, 'bookings', { ref: eq(ref), partner_id: eq(s.sub), status: `in.(booked,stored)` }, { status: 'refused', refunded_at: bk.payment_intent ? new Date().toISOString() : null, photo_data: null });
    if (done.length) await sendMail(env, { to: bk.customer_email, ...tpl.bagsRefused({ name: bk.customer_name }) });
    return json({ ok: true, status: 'refused', refunded: !!bk.payment_intent });
  }
  throw new HttpError(400, 'bad_action');
});
