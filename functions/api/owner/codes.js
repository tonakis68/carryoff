import { db, eq } from '../../_shared/db.js';
import { normCode, validCode } from '../../_shared/discount.js';
import { requireRole } from '../../_shared/session.js';
import { HttpError, handler, json, needEnv, readJson, requireSameOrigin } from '../../_shared/util.js';

// Owner only. GET: all discount codes with how often each was used. POST: add, switch on/off or delete a code.
const day = (v) => (v == null || v === '' ? null : /^\d{4}-\d{2}-\d{2}$/.test(String(v)) && !Number.isNaN(Date.parse(v + 'T00:00:00Z')) ? String(v) : false);
const count = (v, lo, hi) => (v == null || v === '' ? null : Number.isInteger(Number(v)) && Number(v) >= lo && Number(v) <= hi ? Number(v) : false);

export const onRequestGet = handler(async ({ request, env }) => {
  await requireRole(env, request, 'owner');
  const codes = await db.select(env, 'discount_codes', { order: 'created_at.desc', limit: 500 }).catch(() => []);
  const used = await db.select(env, 'bookings', { filters: { code: 'not.is.null', status: 'not.in.(pending_payment,cancelled)' }, select: 'code,discount_cents', limit: 5000 }).catch(() => []);
  const by = {};
  for (const r of used) { const x = (by[r.code] ||= { uses: 0, cents: 0 }); x.uses++; x.cents += r.discount_cents || 0; }
  return json({ ok: true, codes: codes.map((c) => ({
    code: c.code, kind: c.kind, value: c.value, label: c.label || '', active: !!c.active, startsOn: c.starts_on || '', endsOn: c.ends_on || '',
    maxUses: c.max_uses ?? null, onePerEmail: !!c.one_per_email, minBags: c.min_bags ?? null, uses: by[c.code]?.uses || 0, givenCents: by[c.code]?.cents || 0,
  })) });
});

export const onRequestPost = handler(async ({ request, env }) => {
  requireSameOrigin(request);
  needEnv(env, ['SUPABASE_URL', 'SUPABASE_SECRET_KEY', 'SESSION_SECRET']);
  await requireRole(env, request, 'owner');
  const b = await readJson(request, 3000);
  const code = normCode(b.code);
  if (!validCode(code)) throw new HttpError(400, 'bad_code');

  if (b.action === 'toggle') {
    const done = await db.update(env, 'discount_codes', { code: eq(code) }, { active: b.active === true });
    if (!done.length) throw new HttpError(404, 'not_found');
    return json({ ok: true });
  }
  if (b.action === 'delete') {
    const done = await db.remove(env, 'discount_codes', { code: eq(code) });
    if (!done.length) throw new HttpError(404, 'not_found');
    return json({ ok: true });
  }

  // create
  const kind = b.kind === 'fixed' ? 'fixed' : b.kind === 'percent' ? 'percent' : null;
  if (!kind) throw new HttpError(400, 'bad_kind');
  let value;
  if (kind === 'percent') { value = Number(b.value); if (!Number.isInteger(value) || value < 1 || value > 90) throw new HttpError(400, 'bad_value'); } // 90% at most: a booking can never become free
  else { value = Math.round(Number(b.value) * 100); if (!Number.isFinite(value) || value < 10 || value > 5000) throw new HttpError(400, 'bad_value'); } // 0.10 to 50.00 euro
  const startsOn = day(b.startsOn), endsOn = day(b.endsOn);
  if (startsOn === false || endsOn === false || (startsOn && endsOn && endsOn < startsOn)) throw new HttpError(400, 'bad_dates');
  const maxUses = count(b.maxUses, 1, 100000), minBags = count(b.minBags, 1, 10);
  if (maxUses === false || minBags === false) throw new HttpError(400, 'bad_limit');
  const label = String(b.label || '').trim().slice(0, 60);
  if ((await db.select(env, 'discount_codes', { filters: { code: eq(code) }, select: 'code', limit: 1 })).length) throw new HttpError(409, 'exists');
  await db.insert(env, 'discount_codes', { code, kind, value, label: label || null, active: true, starts_on: startsOn, ends_on: endsOn, max_uses: maxUses, one_per_email: b.onePerEmail === true, min_bags: minBags });
  return json({ ok: true });
});
