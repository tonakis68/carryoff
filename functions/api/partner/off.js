import { changeOff } from '../../_shared/off.js';
import { requireRole } from '../../_shared/session.js';
import { handler, json, needEnv, readJson, requireSameOrigin } from '../../_shared/util.js';

// Days off: the partner closes their place from one date to another (inclusive), or removes a closure.
export const onRequestPost = handler(async ({ request, env }) => {
  requireSameOrigin(request);
  needEnv(env, ['SUPABASE_URL', 'SUPABASE_SECRET_KEY', 'SESSION_SECRET']);
  const s = await requireRole(env, request, 'partner');
  const b = await readJson(request);
  return json({ ok: true, ...(await changeOff(env, s.sub, { op: b.op, from: b.from, to: b.to, i: b.i })) });
});
