// Who is acting for a storage place: the partner (logged in by email) or one of their staff (joined with a one-time link).
import { db, eq } from './db.js';
import { getSession } from './session.js';
import { HttpError, hmacBytes, toHex } from './util.js';

const USED_EVERY_MS = 5 * 60 * 1000;

export const inviteHash = async (env, token) => toHex(await hmacBytes(env.SESSION_SECRET, 'staff:' + token));

// Returns { partner, staff, by } or null. Removing a staff member or switching a partner off works at once.
export async function partnerSession(env, request) {
  const s = await getSession(env, request);
  if (!s || (s.role !== 'partner' && s.role !== 'staff')) return null;
  let staff = null, partnerId = s.sub;
  if (s.role === 'staff') {
    staff = (await db.select(env, 'partner_staff', { filters: { id: eq(s.sub), removed_at: 'is.null' }, limit: 1 }))[0];
    if (!staff || !staff.joined_at) return null;
    partnerId = staff.partner_id;
  }
  const partner = (await db.select(env, 'partners', { filters: { id: eq(partnerId), active: eq('true') }, limit: 1 }))[0];
  if (!partner) return null;
  if (staff && (!staff.last_used_at || Date.now() - Date.parse(staff.last_used_at) > USED_EVERY_MS)) {
    await db.update(env, 'partner_staff', { id: eq(staff.id) }, { last_used_at: new Date().toISOString() });
  }
  return { partner, staff, by: staff ? staff.name : String(partner.contact || partner.name || '').trim().split(/\s+/)[0] };
}

export async function requirePartner(env, request) {
  const s = await partnerSession(env, request);
  if (!s) throw new HttpError(401, 'not_logged_in');
  return s;
}
