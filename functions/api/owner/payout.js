import { db, eq } from '../../_shared/db.js';
import { b64Bytes, sendMail, tpl } from '../../_shared/mail.js';
import { buildStatement, monthLabel } from '../../_shared/statement.js';
import { nowInVarna } from '../../_shared/pricing.js';
import { requireRole } from '../../_shared/session.js';
import { HttpError, handler, json, needEnv, readJson, requireSameOrigin } from '../../_shared/util.js';

// Owner marks a finished month as paid to a partner (after sending the bank transfer by hand).
export const onRequestPost = handler(async ({ request, env }) => {
  requireSameOrigin(request);
  needEnv(env, ['SUPABASE_URL', 'SUPABASE_SECRET_KEY', 'SESSION_SECRET']);
  await requireRole(env, request, 'owner');
  const b = await readJson(request);
  const partner = String(b.partner || ''), month = String(b.month || '');
  if (!/^\d{4}-\d{2}$/.test(month) || month >= nowInVarna().date.slice(0, 7)) throw new HttpError(400, 'bad_month'); // only finished months
  const prt = (await db.select(env, 'partners', { filters: { id: eq(partner) }, select: 'id,name,email', limit: 1 }))[0];
  if (!prt) throw new HttpError(404, 'not_found');
  const alreadyPaid = (await db.select(env, 'payouts', { filters: { partner_id: eq(partner), month: eq(month), status: eq('paid') }, select: 'id', limit: 1 })).length > 0;
  const [y, m] = month.split('-').map(Number);
  const next = new Date(Date.UTC(y, m, 1)).toISOString().slice(0, 10);
  const rows = await db.select(env, 'bookings', {
    filters: { partner_id: eq(partner), status: 'in.(stored,returned)', drop_date: `gte.${month}-01`, and: `(drop_date.lt.${next})` },
    select: 'n_pack,n_med,n_large', limit: 5000,
  });
  const bags = rows.reduce((a, r) => a + r.n_pack + r.n_med + r.n_large, 0);
  // plus the partner's half of every late fee paid for this month's bookings
  const fees = await db.select(env, 'late_fees', { filters: { partner_id: eq(partner), month: eq(month), status: eq('paid'), partner_paid_at: 'is.null' }, select: 'partner_cents', limit: 1000 }).catch(() => []);
  const feeCents = fees.reduce((a, r) => a + r.partner_cents, 0);
  const row = await db.upsert(env, 'payouts', { partner_id: partner, month, bags, amount_cents: bags * 50 + feeCents, status: 'paid', paid_at: new Date().toISOString() }, 'partner_id,month');
  // Tell the partner and attach the PDF statement, once. A failed email never undoes the payout.
  let emailed = false;
  if (!alreadyPaid && prt.email) {
    try {
      const st = await buildStatement(env, partner, month, nowInVarna().date.slice(0, 7));
      if (st) {
        emailed = await sendMail(env, {
          to: prt.email,
          ...tpl.partnerPayout({ name: prt.name, monthLabel: monthLabel(month), amount: `${(row[0].amount_cents / 100).toFixed(2).replace('.', ',')} €`, bags: row[0].bags }),
          attachments: [{ filename: st.filename, content: b64Bytes(st.bytes) }],
        });
      }
    } catch (e) { console.error('statement email failed', e && e.message); }
  }
  return json({ ok: true, payout: row[0], emailed });
});
