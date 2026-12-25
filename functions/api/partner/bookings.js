import { cleanRanges } from '../../_shared/off.js';
import { db, eq } from '../../_shared/db.js';
import { nowInVarna } from '../../_shared/pricing.js';
import { purgeOldPhotos } from '../../_shared/retention.js';
import { requirePartner } from '../../_shared/partnerauth.js';
import { handler, json } from '../../_shared/util.js';

const hhmm = (iso) => (iso ? new Intl.DateTimeFormat('en-GB', { timeZone: 'Europe/Sofia', hour: '2-digit', minute: '2-digit', hourCycle: 'h23' }).format(new Date(iso)) : '');

// Everything the partner dashboard needs. Partners see first name, bags and times only: no email, phone or card data.
export const onRequestGet = handler(async ({ request, env }) => {
  const { partner: p, staff } = await requirePartner(env, request);
  const today = nowInVarna().date;
  await purgeOldPhotos(env);
  const [y, m] = today.split('-').map(Number);
  const from = new Date(Date.UTC(y, m - 1 - 3, 1)).toISOString().slice(0, 10); // this month and the 3 before
  const rows = await db.select(env, 'bookings', {
    filters: { partner_id: eq(p.id), status: 'in.(booked,stored,returned,refused)', drop_date: `gte.${from}` },
    select: 'ref,customer_name,drop_date,drop_time,pick_date,pick_time,n_pack,n_med,n_large,status,tags,stored_at,total_cents',
    order: 'drop_date.asc,drop_time.asc', limit: 1000,
  });
  const photos = Object.fromEntries((await db.select(env, 'bookings', {
    filters: { partner_id: eq(p.id), status: eq('stored') }, select: 'ref,photo_data', limit: 200,
  })).map((r) => [r.ref, r.photo_data]));
  // null until supabase/stage5.sql has been run: then the pickup check and staff access stay hidden.
  const who = await db.select(env, 'bookings', {
    filters: { partner_id: eq(p.id), status: 'in.(stored,returned)', drop_date: `gte.${from}` }, select: 'ref,stored_by,returned_by,return_proof', limit: 1000,
  }).then((r) => Object.fromEntries(r.map((x) => [x.ref, x])), () => null);
  const team = staff || !who ? null : await db.select(env, 'partner_staff', { filters: { partner_id: eq(p.id), removed_at: 'is.null' }, select: 'id,name,joined_at,last_used_at,invite_expires', order: 'created_at.asc' }).catch(() => null);
  const now = new Date().toISOString();
  const payouts = staff ? [] : await db.select(env, 'payouts', { filters: { partner_id: eq(p.id) }, select: 'month,status,bags,amount_cents' });
  return json({
    ok: true, today, pickupCheck: !!who, staff: staff ? { name: staff.name } : null,
    team: team && team.filter((t) => t.joined_at || t.invite_expires > now).map((t) => ({ id: t.id, name: t.name, joined: !!t.joined_at, used: t.last_used_at || null })),
    partner: { id: p.id, name: p.name, paused: !!p.paused, off: cleanRanges(p.off_ranges, today) },
    bookings: rows.map((b) => ({
      ref: b.ref, name: String(b.customer_name).trim().split(/\s+/)[0], cnt: { pack: b.n_pack, med: b.n_med, large: b.n_large },
      n: b.n_pack + b.n_med + b.n_large, dDate: b.drop_date, dTime: b.drop_time, pDate: b.pick_date, pTime: b.pick_time,
      status: b.status, tags: b.tags || [], at: hhmm(b.stored_at), photo: photos[b.ref] || '', totalCents: staff ? 0 : b.total_cents,
      by: who?.[b.ref]?.stored_by || '', outBy: who?.[b.ref]?.returned_by || '', proof: who?.[b.ref]?.return_proof || '',
    })),
    payouts,
  });
});
