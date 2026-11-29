import { db, eq } from '../_shared/db.js';
import { HttpError, handler, isEmail, json, needEnv, normEmail, readJson, requireSameOrigin } from '../_shared/util.js';

// Public. "Tell me when you open": saves one email address, nothing else.
export const onRequestPost = handler(async ({ request, env }) => {
  requireSameOrigin(request);
  needEnv(env, ['SUPABASE_URL', 'SUPABASE_SECRET_KEY']);
  const b = await readJson(request);
  if (b.website) return json({ ok: true }); // hidden field: only bots fill it in
  const email = normEmail(b.email);
  if (!isEmail(email) || email.length > 200) throw new HttpError(400, 'invalid');

  const hourAgo = new Date(Date.now() - 3600 * 1000).toISOString();
  const recent = await db.select(env, 'waitlist', { filters: { created_at: `gte.${hourAgo}` }, select: 'id', limit: 200 });
  if (recent.length >= 100) throw new HttpError(429, 'too_many');

  const same = await db.select(env, 'waitlist', { filters: { email: eq(email) }, select: 'id', limit: 1 });
  if (!same.length) await db.insert(env, 'waitlist', { email });
  return json({ ok: true }); // same answer whether or not it was already there
});
