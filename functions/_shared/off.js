import { db, eq } from './db.js';
import { HttpError } from './util.js';
import { nowInVarna } from './pricing.js';

const DATE = /^\d{4}-\d{2}-\d{2}$/;
const MAX_RANGES = 20;
const validDate = (s) => DATE.test(String(s)) && !Number.isNaN(Date.parse(s + 'T00:00:00Z')) && new Date(s + 'T00:00:00Z').toISOString().slice(0, 10) === s;

// Keep only well-formed ranges that have not ended yet, sorted by start.
export function cleanRanges(list, today) {
  if (!Array.isArray(list)) return [];
  return list.filter((r) => r && validDate(r.from) && validDate(r.to) && r.from <= r.to && r.to >= today)
    .map((r) => ({ from: r.from, to: r.to })).sort((a, b) => (a.from < b.from ? -1 : a.from > b.from ? 1 : 0)).slice(0, MAX_RANGES);
}

// Is this date inside one of the partner's days off?
export const isOff = (ranges, date) => Array.isArray(ranges) && ranges.some((r) => r && r.from <= date && date <= r.to);

// Add or remove one range for a partner. Returns the new list and how many bookings already exist inside an added range.
export async function changeOff(env, partnerId, { op, from, to, i }) {
  const today = nowInVarna().date;
  const p = (await db.select(env, 'partners', { filters: { id: eq(partnerId) }, select: 'id,off_ranges', limit: 1 }).catch(() => { throw new HttpError(500, 'off_column_missing'); }))[0];
  if (!p) throw new HttpError(404, 'not_found');
  let list = cleanRanges(p.off_ranges, today);
  let affected = 0;
  if (op === 'add') {
    if (!validDate(from) || !validDate(to) || to < from || from < today) throw new HttpError(400, 'bad_dates');
    const limit = new Date(Date.parse(today + 'T00:00:00Z') + 400 * 864e5).toISOString().slice(0, 10);
    if (to > limit) throw new HttpError(400, 'bad_dates');
    if (list.length >= MAX_RANGES) throw new HttpError(400, 'too_many');
    list = cleanRanges([...list, { from, to }], today);
    const rows = await db.select(env, 'bookings', { filters: { partner_id: eq(partnerId), status: 'in.(booked,stored)', drop_date: `gte.${from}` }, select: 'drop_date', limit: 500 });
    affected = rows.filter((r) => r.drop_date <= to).length;
  } else if (op === 'del') {
    const k = Number(i);
    if (!Number.isInteger(k) || k < 0 || k >= list.length) throw new HttpError(400, 'bad_index');
    list.splice(k, 1);
  } else throw new HttpError(400, 'bad_op');
  await db.update(env, 'partners', { id: eq(partnerId) }, { off_ranges: list });
  return { off: list, affected };
}
