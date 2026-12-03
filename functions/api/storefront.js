import { bookToken } from '../_shared/booktoken.js';
import { db, eq } from '../_shared/db.js';
import { requireRole } from '../_shared/session.js';
import { HttpError, handler, timingEq } from '../_shared/util.js';

// A partner's storefront photo. It shows the exact place, so it is never public:
// a customer needs a paid booking (reference + signed token), and the owner needs to be logged in.
export const onRequestGet = handler(async ({ request, env }) => {
  const u = new URL(request.url);
  const ref = String(u.searchParams.get('ref') || '').toUpperCase();
  let id = '';
  if (ref) {
    const k = u.searchParams.get('k') || '';
    if (!/^CO-[A-Z0-9]{5}$/.test(ref) || !timingEq(k, await bookToken(env, ref))) throw new HttpError(404, 'not_found');
    const b = (await db.select(env, 'bookings', { filters: { ref: eq(ref) }, select: 'partner_id,status,refunded_at', limit: 1 }))[0];
    if (!b || b.status === 'pending_payment' || (b.status === 'cancelled' && !b.refunded_at)) throw new HttpError(404, 'not_found');
    id = b.partner_id;
  } else {
    await requireRole(env, request, 'owner');
    id = String(u.searchParams.get('id') || '');
  }
  const p = (await db.select(env, 'partners', { filters: { id: eq(id) }, select: 'photo', limit: 1 }).catch(() => []))[0];
  if (!p || !p.photo) throw new HttpError(404, 'not_found');
  const bin = atob(p.photo), bytes = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
  return new Response(bytes, { headers: { 'content-type': 'image/jpeg', 'cache-control': 'private, max-age=86400' } });
});
