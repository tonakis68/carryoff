import { db, eq } from '../../../_shared/db.js';
import { inviteHash } from '../../../_shared/partnerauth.js';
import { cookieHeader, makeToken } from '../../../_shared/session.js';
import { HttpError, handler, json, needEnv, readJson, requireSameOrigin } from '../../../_shared/util.js';

// A staff member opens the one-time link. "peek" shows whose place it is; without it the phone is signed in and the link stops working.
export const onRequestPost = handler(async ({ request, env }) => {
  requireSameOrigin(request);
  needEnv(env, ['SUPABASE_URL', 'SUPABASE_SECRET_KEY', 'SESSION_SECRET']);
  const b = await readJson(request);
  const token = String(b.token || '');
  if (!/^[A-Za-z0-9_-]{24}$/.test(token)) throw new HttpError(404, 'bad_invite');
  const open = { invite_hash: eq(await inviteHash(env, token)), joined_at: 'is.null', removed_at: 'is.null', invite_expires: `gt.${new Date().toISOString()}` };
  const row = (await db.select(env, 'partner_staff', { filters: open, limit: 1 }))[0];
  const partner = row && (await db.select(env, 'partners', { filters: { id: eq(row.partner_id), active: eq('true') }, limit: 1 }))[0];
  if (!partner) throw new HttpError(404, 'bad_invite');
  const who = { name: row.name, partner: { id: partner.id, name: partner.name } };
  if (b.peek === true) return json({ ok: true, ...who });
  const now = new Date().toISOString();
  const done = await db.update(env, 'partner_staff', open, { joined_at: now, last_used_at: now, invite_hash: null }); // the filter lets only one phone win
  if (!done.length) throw new HttpError(404, 'bad_invite');
  const { token: t, maxAge } = await makeToken(env, 'staff', row.id);
  return json({ ok: true, ...who }, 200, { 'set-cookie': cookieHeader(t, maxAge) });
});
