import { bookToken } from '../_shared/booktoken.js';
import { fingerprint, itemsKey, mailChange, planChange, saveChange, splitRefund, undoChange } from '../_shared/change.js';
import { db, eq } from '../_shared/db.js';
import { sendMail, tpl } from '../_shared/mail.js';
import { createCheckout, parsePayments, refundOne } from '../_shared/stripe.js';
import { HttpError, handler, json, needEnv, readJson, requireSameOrigin, timingEq } from '../_shared/util.js';

// Change a paid booking. { quote: true } only answers with the new price.
// Same price: saved at once. Cheaper: saved and the difference refunded. Dearer: a Stripe page for the difference, saved by the webhook.
export const onRequestPost = handler(async ({ request, env }) => {
  requireSameOrigin(request);
  needEnv(env, ['SUPABASE_URL', 'SUPABASE_SECRET_KEY', 'STRIPE_SECRET_KEY']);
  const b = await readJson(request, 2000);
  const ref = String(b.ref || '').toUpperCase();
  if (!/^CO-[A-Z0-9]{5}$/.test(ref)) throw new HttpError(400, 'bad_ref');
  const bk = (await db.select(env, 'bookings', { filters: { ref: eq(ref) }, limit: 1 }))[0];
  const tok = await bookToken(env, ref);
  if (!bk || !b.k || !timingEq(String(b.k), tok)) throw new HttpError(404, 'not_found');

  const plan = await planChange(env, bk, b);
  const price = { total: plan.total, diff: plan.diff, canCancel: plan.canCancel };
  if (b.quote) return json({ ok: true, quote: true, ...price });
  if (b.diff !== plan.diff) throw new HttpError(409, 'price_changed'); // the customer must have seen this exact price

  const origin = new URL(request.url).origin;
  if (plan.diff > 0) {
    const session = await createCheckout(env, {
      ref, email: bk.customer_email, cents: plan.diff, name: `Change of booking ${ref} · ${plan.date}`, description: `CarryOff booking ${ref} · change`,
      meta: { kind: 'change', c_from: fingerprint(bk), c_date: plan.date, c_drop: plan.drop, c_pick: plan.pick, c_items: itemsKey(plan.items), c_total: String(plan.total) },
      successUrl: `${origin}/?changed=${ref}&k=${tok}&t=${plan.total}`, cancelUrl: `${origin}/?b=${ref}&k=${tok}`,
    });
    return json({ ok: true, url: session.url, ...price });
  }

  const { left, parts } = splitRefund(bk, -plan.diff);
  const row = await saveChange(env, bk, plan, plan.diff ? left : parsePayments(bk.payment_intent, bk.total_cents));
  if (!row) throw new HttpError(409, 'wrong_status');
  for (const [i, x] of parts.entries()) {
    try { await refundOne(env, { ...x, ref }); }
    catch (e) {
      if (!i) { await undoChange(env, row, bk); throw e; } // no money moved: put everything back
      if (env.OWNER_EMAIL) await sendMail(env, { to: env.OWNER_EMAIL, ...tpl.ownerRefundProblem({ ref, amount: (x.cents / 100).toFixed(2), pi: x.pi }) });
    }
  }
  await mailChange(env, origin, bk, row, plan.partner);
  return json({ ok: true, saved: true, ...price });
});
