import { checkCode } from '../_shared/discount.js';
import { minOf, priceCents, validDate, validTime } from '../_shared/pricing.js';
import { HttpError, handler, json, needEnv, readJson, requireSameOrigin } from '../_shared/util.js';

const intIn = (v, lo, hi) => Number.isInteger(v) && v >= lo && v <= hi;

// The booking page asks: "what does this code take off this basket?" Nothing is saved or used up here.
export const onRequestPost = handler(async ({ request, env }) => {
  requireSameOrigin(request);
  needEnv(env, ['SUPABASE_URL', 'SUPABASE_SECRET_KEY']);
  const b = await readJson(request, 2000);
  const it = b.items || {};
  const items = { pack: it.pack ?? 0, med: it.med ?? 0, large: it.large ?? 0 };
  if (!Object.values(items).every((n) => intIn(n, 0, 10))) throw new HttpError(400, 'bad_items');
  const bags = items.pack + items.med + items.large;
  if (bags < 1) throw new HttpError(400, 'no_bags');
  const drop = b.drop || {}, pick = b.pick || {};
  if (![drop.time, pick.time].every(validTime) || ![drop.date, pick.date].every(validDate)) throw new HttpError(400, 'bad_time');
  const dur = minOf(pick.time) - minOf(drop.time);
  if (dur < 30) throw new HttpError(400, 'bad_time');
  const total = priceCents(items, dur);
  const r = await checkCode(env, b.code, { bags, totalCents: total });
  return json({ ok: true, code: r.code, label: r.rule.label || '', discountCents: r.discountCents, totalCents: total - r.discountCents });
});
