import { db, eq } from '../../_shared/db.js';
import { inviteHash, requirePartner } from '../../_shared/partnerauth.js';
import { b64Bytes } from '../../_shared/mail.js';
import { qrPng } from '../../_shared/qr.js';
import { HttpError, handler, json, needEnv, readJson, requireSameOrigin, toB64u } from '../../_shared/util.js';

const MAX_STAFF = 20;
const INVITE_MS = 24 * 3600 * 1000;

// The partner adds or removes the people who may accept and return bags. Staff cannot use this.
export const onRequestPost = handler(async ({ request, env }) => {
  requireSameOrigin(request);
  needEnv(env, ['SUPABASE_URL', 'SUPABASE_SECRET_KEY', 'SESSION_SECRET']);
  const { partner, staff } = await requirePartner(env, request);
  if (staff) throw new HttpError(403, 'partner_only');
  const b = await readJson(request);

  if (b.op === 'add') {
    const name = String(b.name || '').replace(/\s+/g, ' ').trim();
    if (name.length < 2 || name.length > 40) throw new HttpError(400, 'bad_name');
    const now = await db.select(env, 'partner_staff', { filters: { partner_id: eq(partner.id), removed_at: 'is.null' }, select: 'id' });
    if (now.length >= MAX_STAFF) throw new HttpError(409, 'too_many');
    const token = toB64u(crypto.getRandomValues(new Uint8Array(18)));
    await db.insert(env, 'partner_staff', {
      partner_id: partner.id, name, invite_hash: await inviteHash(env, token), invite_expires: new Date(Date.now() + INVITE_MS).toISOString(),
    });
    // After "#" the browser never sends the token to any server log.
    const link = `${new URL(request.url).origin}/#staff=${token}`;
    return json({ ok: true, name, link, qr: 'data:image/png;base64,' + b64Bytes(qrPng(link, 6)) });
  }

  if (b.op === 'remove') {
    const gone = await db.update(env, 'partner_staff', { id: eq(String(b.id || "")), partner_id: eq(partner.id), removed_at: 'is.null' }, { removed_at: new Date().toISOString(), invite_hash: null });
    if (!gone.length) throw new HttpError(404, 'not_found');
    return json({ ok: true });
  }
  throw new HttpError(400, 'bad_op');
});
