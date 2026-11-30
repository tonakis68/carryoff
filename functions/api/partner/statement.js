import { nowInVarna } from '../../_shared/pricing.js';
import { getSession } from '../../_shared/session.js';
import { buildStatement } from '../../_shared/statement.js';
import { HttpError, handler } from '../../_shared/util.js';

// GET /api/partner/statement?month=2026-11            (a partner downloads their own)
// GET /api/partner/statement?month=2026-11&partner=id  (the owner downloads anyone's)
export const onRequestGet = handler(async ({ request, env }) => {
  const s = await getSession(env, request);
  if (!s || (s.role !== 'partner' && s.role !== 'owner')) throw new HttpError(401, 'not_logged_in');
  const u = new URL(request.url);
  const month = String(u.searchParams.get('month') || '');
  if (!/^\d{4}-(0[1-9]|1[0-2])$/.test(month)) throw new HttpError(400, 'bad_month');
  const partnerId = s.role === 'owner' ? String(u.searchParams.get('partner') || '') : s.sub;
  if (!partnerId) throw new HttpError(400, 'bad_partner');
  const st = await buildStatement(env, partnerId, month, nowInVarna().date.slice(0, 7));
  if (!st) throw new HttpError(404, 'not_found');
  return new Response(st.bytes, {
    status: 200,
    headers: { 'content-type': 'application/pdf', 'content-disposition': `attachment; filename="${st.filename}"`, 'cache-control': 'private, no-store' },
  });
});
