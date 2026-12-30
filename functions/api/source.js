import { bookToken } from '../_shared/booktoken.js';
import { db, eq } from '../_shared/db.js';
import { HttpError, cleanSource, handler, json, readJson, requireSameOrigin, timingEq } from '../_shared/util.js';

// "How did you hear about us?" is asked on the confirmation page, after payment. Optional, and saved once.
export const onRequestPost = handler(async ({ request, env }) => {
  requireSameOrigin(request);
  const b = await readJson(request, 2000);
  const ref = String(b.ref || '').toUpperCase(), source = cleanSource(b.source);
  if (!/^CO-[A-Z0-9]{5}$/.test(ref)) throw new HttpError(400, 'bad_ref');
  if (!source) throw new HttpError(400, 'bad_source');
  const bk = (await db.select(env, 'bookings', { filters: { ref: eq(ref) }, limit: 1 }))[0];
  if (!bk || !b.k || !timingEq(String(b.k), await bookToken(env, ref))) throw new HttpError(404, 'not_found');
  if (bk.status === 'pending_payment') throw new HttpError(409, 'wrong_status');
  if (!bk.source) await db.update(env, 'bookings', { ref: eq(ref) }, { source });
  return json({ ok: true });
});
