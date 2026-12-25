import { partnerSession } from '../_shared/partnerauth.js';
import { cookieHeader, getSession, makeToken } from '../_shared/session.js';
import { handler, json } from '../_shared/util.js';

// Who is logged in right now? Used by the page on load.
export const onRequestGet = handler(async ({ request, env }) => {
  if (!env.SESSION_SECRET) return json({ ok: true, role: null, configured: false });
  const s = await getSession(env, request);
  if (!s || s.role === 'owner_pending') return json({ ok: true, role: null, configured: true });
  if (s.role === 'owner') return json({ ok: true, role: 'owner', configured: true });
  const ps = await partnerSession(env, request);
  if (!ps) return json({ ok: true, role: null, configured: true });
  const p = ps.partner, out = { ok: true, role: 'partner', partner: { id: p.id, name: p.name }, configured: true };
  if (!ps.staff) return json(out);
  const { token, maxAge } = await makeToken(env, 'staff', ps.staff.id);
  return json({ ...out, staff: { name: ps.staff.name } }, 200, { 'set-cookie': cookieHeader(token, maxAge) });
});
