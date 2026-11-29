import { db, eq } from './db.js';

export const PHOTO_DAYS = 14;

// Photos of bags are kept 14 days after hand-back (or after check-in if the bags were never collected), then wiped.
// The database job in schema.sql does this every night; this is the backup, run whenever a partner or the owner opens the dashboard.
export async function purgeOldPhotos(env, now = Date.now()) {
  const cutoff = new Date(now - PHOTO_DAYS * 86400000).toISOString();
  try {
    await db.update(env, 'bookings', { status: eq('returned'), returned_at: `lt.${cutoff}`, photo_data: 'not.is.null' }, { photo_data: null });
    await db.update(env, 'bookings', { status: eq('stored'), stored_at: `lt.${cutoff}`, photo_data: 'not.is.null' }, { photo_data: null });
  } catch (e) { console.error('photo purge', String(e).slice(0, 100)); }
}
