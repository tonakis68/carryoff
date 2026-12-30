// Run with: node tests/run.mjs
// Exercises every endpoint against an in-memory fake of Supabase (PostgREST) and Resend.
import assert from 'node:assert/strict';
import { totpAt, base32Encode, base32Decode } from '../functions/_shared/totp.js';
import * as partnerSend from '../functions/api/auth/partner/send.js';
import * as partnerVerify from '../functions/api/auth/partner/verify.js';
import * as ownerSend from '../functions/api/auth/owner/send.js';
import * as ownerVerify from '../functions/api/auth/owner/verify.js';
import * as ownerTotp from '../functions/api/auth/owner/totp.js';
import * as me from '../functions/api/me.js';
import * as logout from '../functions/api/auth/logout.js';
import * as apply from '../functions/api/apply.js';
import * as waitlist from '../functions/api/waitlist.js';
import * as checkout from '../functions/api/checkout.js';
import * as storefront from '../functions/api/storefront.js';
import * as webhook from '../functions/api/stripe-webhook.js';
import * as bookingApi from '../functions/api/booking.js';
import * as cancelApi from '../functions/api/cancel.js';
import * as qrApi from '../functions/api/qr.js';
import * as pBookings from '../functions/api/partner/bookings.js';
import * as pAction from '../functions/api/partner/action.js';
import * as statementApi from '../functions/api/partner/statement.js';
import * as pOff from '../functions/api/partner/off.js';
import * as pPause from '../functions/api/partner/pause.js';
import * as pStaff from '../functions/api/partner/staff.js';
import * as staffJoin from '../functions/api/auth/staff/join.js';
import { bookToken, pickupPin } from '../functions/_shared/booktoken.js';
import * as oSummary from '../functions/api/owner/summary.js';
import * as oPayout from '../functions/api/owner/payout.js';
import * as oLate from '../functions/api/owner/latefee.js';
import * as oPartners from '../functions/api/owner/partners.js';
import * as oCodes from '../functions/api/owner/codes.js';
import * as discountApi from '../functions/api/discount.js';
import * as pubPartners from '../functions/api/partners.js';
import { makeToken, cookieHeader } from '../functions/_shared/session.js';
import { createHmac } from 'node:crypto';
import { inflateSync } from 'node:zlib';
import { nowInVarna } from '../functions/_shared/pricing.js';

const ORIGIN = 'https://carryoff.eu';
const env = {
  SUPABASE_URL: 'https://fake.supabase.co', SUPABASE_SECRET_KEY: 'sb_secret_test', SESSION_SECRET: 'x'.repeat(40),
  RESEND_API_KEY: 're_test', OWNER_EMAIL: 'Owner@Example.com', STRIPE_SECRET_KEY: 'sk_test_x', STRIPE_WEBHOOK_SECRET: 'whsec_test',
};

// ---------- fake backends ----------
const tables = { partners: [], partner_applications: [], login_codes: [], owner_settings: [], email_log: [], bookings: [], payouts: [], late_fees: [], waitlist: [], discount_codes: [], partner_staff: [] };
let geoResult = [{ lat: '43.2051', lon: '27.9102' }]; const geoCalls = [];
let refundFails = false; const refunds = [];
const outbox = [];
const stripeCalls = [];
let resendFails = false;
let idc = 1;
function matches(row, k, v) {
  const [op, ...r] = v.split('.'); const val = r.join('.');
  const x = row[k];
  if (op === 'eq') return String(x) === val;
  if (op === 'not') return !matches(row, k, val);
  if (op === 'is') return val === 'null' ? x == null || x === undefined : x != null;
  if (op === 'gte') return String(x) >= val;
  if (op === 'gt') return String(x) > val;
  if (op === 'lt') return String(x) < val;
  if (op === 'in') return val.replace(/^\(|\)$/g, '').split(',').includes(String(x));
  throw new Error('fake: unsupported op ' + op);
}
globalThis.fetch = async (url, init = {}) => {
  const u = new URL(url);
  if (u.host === 'api.resend.com') {
    if (resendFails) return new Response('boom', { status: 500 });
    outbox.push(JSON.parse(init.body));
    return new Response('{"id":"1"}', { status: 200 });
  }
  if (u.host === 'nominatim.openstreetmap.org') { geoCalls.push(u.searchParams.get('q')); return new Response(JSON.stringify(geoResult)); }
  if (u.host === 'api.stripe.com' && u.pathname === '/v1/refunds') {
    if (refundFails) return new Response('{"error":{"message":"nope"}}', { status: 400 });
    refunds.push({ ...Object.fromEntries(new URLSearchParams(init.body)), key: init.headers['idempotency-key'] });
    return new Response('{"id":"re_1"}', { status: 200 });
  }
  if (u.host === 'api.stripe.com') {
    assert.equal(init.headers.authorization, 'Bearer sk_test_x');
    const p = new URLSearchParams(init.body); stripeCalls.push(Object.fromEntries(p));
    return new Response(JSON.stringify({ id: 'cs_test_' + stripeCalls.length, url: 'https://checkout.stripe.com/c/pay/cs_test_' + stripeCalls.length }), { status: 200 });
  }
  const table = u.pathname.split('/').pop();
  const t = tables[table]; if (!t) return new Response('no table', { status: 404 });
  assert.equal(init.headers.apikey, 'sb_secret_test');
  assert.equal(init.headers.authorization, undefined, 'new-style keys must not be sent as Bearer');
  const filters = [...u.searchParams].filter(([k]) => !['select', 'order', 'limit', 'on_conflict', 'and'].includes(k));
  const ands = (u.searchParams.get('and') || '').replace(/^\(|\)$/g, '').split(',').filter(Boolean).map((x) => { const [c, o, ...v] = x.split('.'); return [c, `${o}.${v.join('.')}`]; });
  let rows = t.filter((r) => [...filters, ...ands].every(([k, v]) => matches(r, k, v)));
  if (init.method === 'GET' && /count=exact/.test(init.headers.prefer || '')) return new Response('[]', { headers: { 'content-range': `0-0/${rows.length}` } });
  if (init.method === 'GET') {
    if (u.searchParams.get('order')) { const [c, d] = u.searchParams.get('order').split('.'); rows = [...rows].sort((a, b) => (a[c] < b[c] ? -1 : 1) * (d === 'desc' ? -1 : 1)); }
    if (u.searchParams.get('limit')) rows = rows.slice(0, +u.searchParams.get('limit'));
    return new Response(JSON.stringify(rows));
  }
  if (init.method === 'POST' && u.searchParams.get('on_conflict')) {
    const keys = u.searchParams.get('on_conflict').split(','), body = JSON.parse(init.body);
    const ex = t.find((r) => keys.every((k) => r[k] === body[k]));
    if (ex) { Object.assign(ex, body); return new Response(JSON.stringify([ex])); }
    t.push({ id: idc++, ...body }); return new Response(JSON.stringify([t.at(-1)]), { status: 201 });
  }
  if (init.method === 'POST') {
    const row = { id: table === 'owner_settings' ? undefined : idc++, created_at: new Date().toISOString(), used: false, attempts: 0, totp_enabled: false, totp_fails: 0, ...JSON.parse(init.body) };
    if (table === 'owner_settings') row.id = row.id ?? 1;
    t.push(row); return new Response(JSON.stringify([row]), { status: 201 });
  }
  if (init.method === 'PATCH') { rows.forEach((r) => Object.assign(r, JSON.parse(init.body))); return new Response(JSON.stringify(rows)); }
  if (init.method === 'DELETE') { rows.forEach((r) => t.splice(t.indexOf(r), 1)); return new Response(JSON.stringify(rows)); }
  throw new Error('fake: method');
};

// ---------- helpers ----------
const post = (mod, body, cookie) => mod.onRequestPost({ env, request: new Request(ORIGIN + '/api/x', { method: 'POST', headers: { origin: ORIGIN, 'content-type': 'application/json', ...(cookie ? { cookie } : {}) }, body: JSON.stringify(body) }) });
const getMe = (cookie) => me.onRequestGet({ env, request: new Request(ORIGIN + '/api/me', { headers: cookie ? { cookie } : {} }) });
const cookieOf = (res) => (res.headers.get('set-cookie') || '').split(';')[0];
const lastCode = () => /(\d{6})/.exec(outbox.at(-1).text)[1];
let passed = 0;
const ok = (name) => { passed++; console.log('  ok  ' + name); };

// ---------- TOTP (official RFC 6238 test vector, SHA-1, 8 digits) ----------
{
  const secret = base32Encode(new TextEncoder().encode('12345678901234567890'));
  assert.equal(await totpAt(secret, 59000, 8), '94287082');
  assert.equal(await totpAt(secret, 1111111109000, 8), '07081804');
  assert.deepEqual([...base32Decode(secret)], [...new TextEncoder().encode('12345678901234567890')]);
  ok('TOTP matches RFC 6238 test vectors');
}

// ---------- partner login ----------
tables.partners.push({ id: 'mosaic', name: 'Mosaic Café', email: 'mosaic@example.com', active: true });
tables.partners.push({ id: 'old', name: 'Closed', email: 'old@example.com', active: false });
{
  let r = await post(partnerSend, { email: 'nobody@example.com' });
  assert.equal((await r.json()).ok, true); assert.equal(outbox.length, 0);
  r = await post(partnerSend, { email: 'old@example.com' }); assert.equal(outbox.length, 0);
  ok('unknown or inactive partner: same answer, no email sent');

  r = await post(partnerSend, { email: ' Mosaic@Example.com ' });
  assert.equal((await r.json()).ok, true); assert.equal(outbox.length, 1);
  assert.equal(outbox[0].to[0], 'mosaic@example.com'); assert.match(outbox[0].from, /carryoff\.eu/);
  const code = lastCode();
  assert.ok(!JSON.stringify(tables.login_codes).includes(code), 'code must not be stored in clear text');
  ok('partner gets a 6-digit code by email, stored hashed');

  r = await post(partnerVerify, { email: 'mosaic@example.com', code: code === '000000' ? '111111' : '000000' });
  assert.equal(r.status, 401); assert.equal(r.headers.get('set-cookie'), null);
  r = await post(partnerVerify, { email: 'mosaic@example.com', code });
  const body = await r.json(); assert.equal(body.partner.id, 'mosaic');
  const sc = r.headers.get('set-cookie');
  assert.match(sc, /HttpOnly/); assert.match(sc, /Secure/); assert.match(sc, /SameSite=Strict/); assert.match(sc, /Max-Age=2592000/);
  const cookie = cookieOf(r);
  assert.equal((await (await getMe(cookie)).json()).partner.id, 'mosaic');
  ok('correct code logs in for 30 days with a secure cookie; /api/me recognises it');

  r = await post(partnerVerify, { email: 'mosaic@example.com', code });
  assert.equal(r.status, 401); ok('a code works only once');

  const tampered = cookie.replace(/.$/, (c) => (c === 'A' ? 'B' : 'A'));
  assert.equal((await (await getMe(tampered)).json()).role, null);
  assert.equal((await (await getMe('')).json()).role, null);
  ok('forged or missing cookie is not logged in');

  const lo = await post(logout, {}); assert.match(lo.headers.get('set-cookie'), /Max-Age=0/); ok('logout clears the cookie');
}

// ---------- brute force and rate limits ----------
{
  outbox.length = 0; tables.login_codes.length = 0;
  await post(partnerSend, { email: 'mosaic@example.com' });
  const real = lastCode();
  const wrongs = ['000001', '000002', '000003', '000004', '000005'].filter((c) => c !== real);
  for (const w of wrongs) await post(partnerVerify, { email: 'mosaic@example.com', code: w });
  for (let i = 0; i < 6 - wrongs.length; i++) await post(partnerVerify, { email: 'mosaic@example.com', code: '999999' });
  const r = await post(partnerVerify, { email: 'mosaic@example.com', code: real });
  assert.equal(r.status, 401); ok('after 5 wrong tries even the right code is refused');

  tables.login_codes.length = 0; outbox.length = 0;
  for (let i = 0; i < 8; i++) await post(partnerSend, { email: 'mosaic@example.com' });
  assert.equal(outbox.length, 5); ok('max 5 login emails per address per hour');
}

// ---------- CSRF ----------
{
  const r = await partnerSend.onRequestPost({ env, request: new Request(ORIGIN + '/api/x', { method: 'POST', headers: { origin: 'https://evil.example' }, body: '{}' }) });
  assert.equal(r.status, 403); ok('cross-site POST is rejected');
}

// ---------- owner login: email code + authenticator ----------
{
  tables.login_codes.length = 0; outbox.length = 0;
  await post(ownerSend, { email: 'attacker@example.com' }); assert.equal(outbox.length, 0);
  await post(ownerSend, { email: 'owner@example.com' }); assert.equal(outbox.length, 1);
  ok('only the OWNER_EMAIL address can get an owner code (case-insensitive)');

  let r = await post(ownerVerify, { email: 'owner@example.com', code: lastCode() });
  let body = await r.json(); assert.equal(body.next, 'setup'); assert.match(body.uri, /^otpauth:\/\/totp\/CarryOff:owner%40example\.com\?secret=[A-Z2-7]+/);
  const pending = cookieOf(r);
  assert.equal((await (await getMe(pending)).json()).role, null);
  ok('step 1 gives only a pending session and the one-time authenticator setup');

  assert.equal((await post(ownerTotp, { code: '123456' })).status, 401);
  assert.equal((await post(ownerTotp, { code: '123456' }, '')).status, 401);
  const secret = tables.owner_settings[0].totp_secret;
  const good = await totpAt(secret, Date.now());
  r = await post(ownerTotp, { code: good === '123456' ? '654321' : '123456' }, pending); assert.equal(r.status, 401);
  r = await post(ownerTotp, { code: good }, pending); assert.equal(r.status, 200);
  const ownerCookie = cookieOf(r);
  assert.equal((await (await getMe(ownerCookie)).json()).role, 'owner');
  assert.equal(tables.owner_settings[0].totp_enabled, true);
  ok('authenticator code completes the owner login (8-hour session)');

  // second login: no setup secret is shown again
  tables.login_codes.length = 0; outbox.length = 0;
  await post(ownerSend, { email: 'owner@example.com' });
  r = await post(ownerVerify, { email: 'owner@example.com', code: lastCode() });
  body = await r.json(); assert.equal(body.next, 'totp'); assert.equal(body.secret, undefined); assert.equal(body.uri, undefined);
  ok('after setup the secret is never shown again');

  // partner session cannot act as owner
  const pr = await post(partnerVerify, { email: 'mosaic@example.com', code: await (async () => { tables.login_codes.length = 0; outbox.length = 0; await post(partnerSend, { email: 'mosaic@example.com' }); return lastCode(); })() });
  assert.equal((await post(ownerTotp, { code: good }, cookieOf(pr))).status, 401);
  ok('a partner session cannot be used for the owner step');

  // lockout after 5 wrong authenticator codes
  const pend2 = cookieOf(r);
  const bad = good === '000000' ? '000001' : '000000';
  for (let i = 0; i < 5; i++) await post(ownerTotp, { code: bad }, pend2);
  r = await post(ownerTotp, { code: await totpAt(secret, Date.now()) }, pend2);
  assert.equal(r.status, 429); ok('5 wrong authenticator codes lock the login for 15 minutes');
}

// ---------- partner application ----------
{
  outbox.length = 0;
  const good = { heard: 'google', contacted: 'no', venue: 'Blue Door', name: 'Blue Door Hostel', eik: '208 759 663', reg_address: 'ul. Test 5, Varna', vat: 'no', rep_name: 'Petar', rep_position: 'owner', type: 'Hotel or hostel', address: 'ul. Slivnitsa 1, Varna', contact: 'Ivan', phone: '+359 88 123 4567', email: 'Ivan@Blue.example', cap_pack: 10, cap_med: 5, cap_large: 2, opens: '09:00', closes: '18:00', bfrom: '13:00', bto: '14:00', days: [1, 2, 3], hours: [null, ['09:00', '18:00', '13:00', '14:00'], ['09:00', '18:00', '13:00', '14:00'], ['10:00', '14:00'], null, null, null] };
  let r = await post(apply, good); const b = await r.json();
  assert.equal(b.ok, true); assert.match(b.ref, /^P-[A-Z2-9]{4}$/);
  assert.equal(tables.partner_applications[0].email, 'ivan@blue.example'); assert.equal(tables.partner_applications[0].eik, '208759663'); assert.match(outbox.at(-1).html, /208759663/);
  assert.equal((await post(apply, { ...good, venue: '' })).status, 400); assert.equal(tables.partner_applications[0].venue, 'Blue Door'); assert.match(outbox.at(0).html, /Blue Door/); assert.equal((await post(apply, { ...good, eik: '12' })).status, 400); assert.equal((await post(apply, { ...good, hours: [null, ['09:00', '18:00', '14:00', '13:00'], null, null, null, null, null] })).status, 400); assert.equal(tables.partner_applications[0].bfrom, '13:00'); assert.deepEqual(tables.partner_applications[0].days, [1, 2, 3]); assert.deepEqual(tables.partner_applications[0].hours[3], ['10:00', '14:00']); assert.match(outbox.at(-1).html, /Ср 10:00–14:00/);
  assert.equal((await post(apply, { ...good, heard: '' })).status, 400); assert.equal((await post(apply, { ...good, heard: 'other', heard_other: '' })).status, 400);
  assert.equal((await post(apply, { ...good, hours: [null, ['18:00', '09:00'], null, null, null, null, null] })).status, 400);
  assert.equal(outbox.at(-1).to[0], 'Owner@Example.com'); assert.match(outbox.at(-1).html, /Blue Door Hostel/);
  ok('application is saved and the owner is emailed');

  outbox.length = 0;
  r = await post(apply, { ...good, name: '<script>alert(1)</script>' });
  assert.ok(!outbox.at(-1).html.includes('<script>')); ok('HTML in applications is escaped in the email');

  assert.equal((await post(apply, { ...good, hours: undefined, closes: '08:00' })).status, 400);
  assert.equal((await post(apply, { ...good, email: 'nope' })).status, 400);
  const n = tables.partner_applications.length;
  await post(apply, { ...good, website: 'http://spam' }); assert.equal(tables.partner_applications.length, n);
  ok('invalid input rejected; bot honeypot ignored');

  r = await post(apply, good); r = await post(apply, good);
  assert.equal((await post(apply, good)).status, 429); ok('same email limited to 3 applications a day');
}

// ---------- email failures and daily limit ----------
{
  tables.email_log.length = 0; tables.login_codes.length = 0; outbox.length = 0;
  resendFails = true;
  let r = await post(partnerSend, { email: 'mosaic@example.com' });
  assert.equal((await r.json()).ok, true);
  assert.equal(tables.email_log.at(-1).status, 'failed'); assert.match(tables.email_log.at(-1).error, /resend 500/);
  resendFails = false; ok('failed send does not crash and is logged');

  tables.email_log.length = 0; tables.login_codes.length = 0; outbox.length = 0;
  for (let i = 0; i < 79; i++) tables.email_log.push({ id: 1000 + i, to_email: 'x@x', kind: 'login_code', status: 'sent', created_at: new Date().toISOString() });
  await post(partnerSend, { email: 'mosaic@example.com' });
  const warn = outbox.find((m) => /daily emails used/.test(m.subject));
  assert.ok(warn, 'warning email'); assert.equal(warn.to[0], 'Owner@Example.com');
  const before = outbox.length;
  tables.login_codes.length = 0; await post(partnerSend, { email: 'mosaic@example.com' });
  assert.equal(outbox.filter((m) => /daily emails used/.test(m.subject)).length, 1); ok('owner warned once at 80 emails in a day');

  // monthly warning: 2,400 emails this month, first email of a fresh day -> one warning, then never again that month
  tables.email_log.length = 0; tables.login_codes.length = 0; outbox.length = 0;
  for (let i = 0; i < 2400; i++) tables.email_log.push({ id: 5000 + i, to_email: 'x@x', kind: 'login_code', status: 'sent', created_at: new Date(Date.now() - 36 * 3600e3 > Date.UTC(new Date().getUTCFullYear(), new Date().getUTCMonth(), 1) ? Date.now() - 36 * 3600e3 : Date.UTC(new Date().getUTCFullYear(), new Date().getUTCMonth(), 1) + 1000).toISOString() });
  await post(partnerSend, { email: 'mosaic@example.com' });
  assert.equal(outbox.filter((m) => /monthly emails used/.test(m.subject)).length, 1);
  tables.login_codes.length = 0; tables.email_log = tables.email_log.filter((x) => new Date(x.created_at).getTime() < Date.now() - 3600e3 || x.kind === 'monthly_warning'); outbox.length = 0;
  await post(partnerSend, { email: 'mosaic@example.com' });
  assert.equal(outbox.filter((m) => /monthly emails used/.test(m.subject)).length, 0); ok('owner warned once a month at 2,400 emails');
  tables.email_log.length = 0; tables.login_codes.length = 0; outbox.length = 0;
  for (let i = 0; i < 100; i++) tables.email_log.push({ id: 2000 + i, to_email: 'x@x', kind: 'login_code', status: 'sent', created_at: new Date().toISOString() });
  const n0 = outbox.length; tables.login_codes.length = 0; await post(partnerSend, { email: 'mosaic@example.com' });
  assert.equal(outbox.length, n0); assert.equal(tables.email_log.at(-1).status, 'blocked'); ok('sending stops cleanly at the 100/day limit');
}


// ---------- stage 2: payments and bookings ----------
{
  tables.partners.push({ id: 'aurora', name: 'Hotel Aurora', email: 'a@example.com', active: true, paused: false, address: 'Sample address 1', lat: 43.2, lng: 27.9 });
  tables.partners.push({ id: 'paused', name: 'Paused', email: 'p@example.com', active: true, paused: true });
  tables.email_log.length = 0; outbox.length = 0;
  const today = nowInVarna().date;
  const day = new Date(Date.parse(today + 'T00:00:00Z') + 2 * 864e5).toISOString().slice(0, 10);
  const good = { partner: 'aurora', name: 'Ann Lee', email: 'Ann@Example.com', phone: '+359 881234567', agree: true, source: 'google', items: { pack: 0, med: 1, large: 0 }, drop: { date: day, time: '10:00' }, pick: { date: day, time: '12:00' } };
  const co = (b) => post(checkout, b);

  let r = await co(good); let j = await r.json();
  assert.equal(r.status, 200); assert.match(j.url, /^https:\/\/checkout\.stripe\.com\//);
  let bk = tables.bookings.at(-1);
  assert.equal(bk.total_cents, 499); assert.equal(bk.status, 'pending_payment'); assert.equal(bk.customer_email, 'ann@example.com');
  assert.equal(stripeCalls.at(-1)['line_items[0][price_data][unit_amount]'], '499');
  assert.match(stripeCalls.at(-1).success_url, /\/\?paid=CO-[A-Z0-9]{5}&k=/);
  ok('checkout saves a pending booking and sends the server-computed price to Stripe (EUR 4.99 for 1 medium, 2 h)');

  r = await co({ ...good, items: { pack: 2, med: 0, large: 1 }, pick: { date: day, time: '14:00' } });
  assert.equal(tables.bookings.at(-1).total_cents, 2 * 499 + 699); // 4 h => over-3-hour tier: 2x4.99 + 1x6.99
  ok('over 3 hours uses the higher flat price');

  r = await co({ ...good, total: 1, price: 1, items: { pack: 1, med: 0, large: 0 } });
  assert.equal(tables.bookings.at(-1).total_cents, 399); ok('a price sent by the browser is ignored');
  r = await co({ ...good, source: 'instagram' }); assert.equal(r.status, 200); assert.equal(tables.bookings.at(-1).source, 'instagram');
  r = await co({ ...good, source: 'other:  a  taxi driver ' }); assert.equal(r.status, 200); assert.equal(tables.bookings.at(-1).source, 'other: a taxi driver');
  for (const none of ['', undefined]) { r = await co({ ...good, source: none, email: 'nosrc@example.com' }); assert.equal(r.status, 200); }
  for (const bad of ['<script>', 'other', 'other:', 'other: x', 'other: ' + 'y'.repeat(101)]) { r = await co({ ...good, source: bad }); assert.equal(r.status, 400, String(bad)); }
  ok('the "where did you hear about us" answer is optional at checkout; when sent it must be a code, or "Other" with 2 to 100 characters');
  {
    const src = await import('../functions/api/source.js'); const { bookToken: bt } = await import('../functions/_shared/booktoken.js');
    const row = tables.bookings.at(-1); row.source = null; row.status = 'pending_payment'; const k = await bt(env, row.ref);
    assert.equal((await post(src, { ref: row.ref, k, source: 'google' })).status, 409); row.status = 'booked';
    assert.equal((await post(src, { ref: row.ref, k: 'x', source: 'google' })).status, 404);
    assert.equal((await post(src, { ref: row.ref, k, source: 'nope' })).status, 400);
    assert.equal((await post(src, { ref: row.ref, k, source: 'maps' })).status, 200); assert.equal(row.source ?? tables.bookings.find((x) => x.ref === row.ref).source, 'maps');
    await post(src, { ref: row.ref, k, source: 'google' }); assert.equal(tables.bookings.find((x) => x.ref === row.ref).source, 'maps');
    ok('the answer can be given once after payment, only with the booking link');
  }

  for (const [why, bad, code] of [
    ['overnight', { pick: { date: new Date(Date.parse(day) + 864e5).toISOString().slice(0, 10), time: '10:00' } }, 'same_day_only'],
    ['past day', { drop: { date: '2020-01-01', time: '10:00' }, pick: { date: '2020-01-01', time: '12:00' } }, 'bad_date'],
    ['pick-up before drop-off', { pick: { date: day, time: '09:00' } }, 'bad_time'],
    ['odd minutes', { drop: { date: day, time: '10:07' } }, 'bad_time'],
    ['no bags', { items: { pack: 0, med: 0, large: 0 } }, 'no_bags'],
    ['11 bags of one kind', { items: { pack: 11, med: 0, large: 0 } }, 'bad_items'],
    ['no tick box', { agree: false }, 'must_agree'],
    ['bad email', { email: 'nope' }, 'bad_email'],
    ['bad phone', { phone: '123' }, 'bad_phone'],
    ['unknown place', { partner: 'ghost' }, 'partner_unavailable'],
    ['paused place', { partner: 'paused' }, 'partner_unavailable'],
  ]) {
    const n = tables.bookings.length; r = await co({ ...good, ...bad });
    assert.equal(r.status >= 400, true, why); assert.equal((await r.json()).error, code, why); assert.equal(tables.bookings.length, n, why + ': nothing saved');
  }
  ok('11 kinds of bad input are refused and nothing is saved');

  const saved = env.STRIPE_SECRET_KEY; delete env.STRIPE_SECRET_KEY;
  const n1 = tables.bookings.length; r = await co(good); assert.equal(r.status, 503); assert.equal(tables.bookings.length, n1);
  env.STRIPE_SECRET_KEY = saved; ok('without Stripe keys: clean "not configured", no stray booking');

  // webhook
  const ref = bk.ref; const sessionId = 'cs_test_1';
  const evt = (type, over = {}) => JSON.stringify({ type, data: { object: { id: sessionId, metadata: { ref }, payment_status: 'paid', amount_total: 499, currency: 'eur', ...over } } });
  const sign = (body, t = Math.floor(Date.now() / 1000), secret = 'whsec_test') => `t=${t},v1=${createHmac('sha256', secret).update(`${t}.${body}`).digest('hex')}`;
  const hook = (body, sig) => webhook.onRequestPost({ env, request: new Request(ORIGIN + '/api/stripe-webhook', { method: 'POST', headers: sig ? { 'stripe-signature': sig } : {}, body }) });
  let body = evt('checkout.session.completed');
  assert.equal((await hook(body)).status, 400);
  assert.equal((await hook(body, sign(body, undefined, 'whsec_wrong'))).status, 400);
  assert.equal((await hook(body, sign(body, Math.floor(Date.now() / 1000) - 3600))).status, 400);
  assert.equal(tables.bookings.find((x) => x.ref === ref).status, 'pending_payment'); ok('webhook without a valid, fresh signature is refused and changes nothing');

  body = evt('checkout.session.completed', { amount_total: 1 });
  assert.equal((await hook(body, sign(body))).status, 200); assert.equal(tables.bookings.find((x) => x.ref === ref).status, 'pending_payment'); assert.equal(outbox.length, 0);
  body = evt('checkout.session.completed', { payment_status: 'unpaid' });
  await hook(body, sign(body)); assert.equal(tables.bookings.find((x) => x.ref === ref).status, 'pending_payment');
  ok('wrong amount or unpaid session never confirms a booking');

  body = evt('checkout.session.completed');
  assert.equal((await hook(body, sign(body))).status, 200);
  assert.equal(tables.bookings.find((x) => x.ref === ref).status, 'booked'); assert.equal(outbox.length, 3);
  const mail = outbox[0]; assert.equal(mail.to[0], 'ann@example.com');
  assert.match(mail.html, /api\/qr\?ref=CO-[A-Z0-9]{5}&amp;k=/); assert.match(mail.html, /google\.com\/maps\/dir\/\?api=1&amp;destination=43\.2,27\.9/); assert.match(mail.html, /Sample address 1/);
  await hook(body, sign(body)); assert.equal(outbox.length, 3); ok('payment confirmed: booked, one email with QR, address and directions; repeat delivery sends nothing more');
  const pmail = outbox[1], omail = outbox[2];
  assert.match(pmail.subject, /Нова резервация CO-/); assert.ok(pmail.text.includes('Ann') && !pmail.text.includes('ann@example.com') && !pmail.html.includes('ann@example.com')); assert.match(omail.subject, /New booking CO-.*EUR/); assert.equal(omail.to[0], env.OWNER_EMAIL);
  ok('a paid booking also emails the partner (first name only, no customer contact) and the owner, once');

  // lookup
  const bkr = tables.bookings.find((x) => x.ref === ref);
  const tok = new URL(/href="([^"]*paid=[^"]*)"/.exec(mail.html)[1].replace(/&amp;/g, '&')).searchParams.get('k');
  const look = (q) => bookingApi.onRequestGet({ env, request: new Request(ORIGIN + '/api/booking?' + q) });
  r = await look(`ref=${ref}&k=${tok}`); j = await r.json(); assert.equal(j.place.address, 'Sample address 1'); assert.equal(j.status, 'booked');
  r = await look(`ref=${ref}&email=ANN@example.com`); assert.equal(r.status, 200);
  assert.equal((await look(`ref=${ref}&email=other@example.com`)).status, 404);
  assert.equal((await look(`ref=${ref}&k=wrong`)).status, 404);
  assert.equal((await look(`ref=CO-ZZZZZ&email=ann@example.com`)).status, 404);
  assert.equal((await look(`ref=${ref}`)).status, 404);
  ok('booking lookup needs the signed link or reference + matching email');
  const pend = tables.bookings.find((x) => x.status === 'pending_payment');
  j = await (await look(`ref=${pend.ref}&email=${pend.customer_email}`)).json(); assert.equal(j.place, null); ok('address stays hidden until the booking is paid');

  // qr
  r = await qrApi.onRequestGet({ env, request: new Request(`${ORIGIN}/api/qr?ref=${ref}&k=${tok}`) });
  const png = new Uint8Array(await r.arrayBuffer());
  assert.equal(r.headers.get('content-type'), 'image/png'); assert.deepEqual([...png.slice(0, 8)], [137, 80, 78, 71, 13, 10, 26, 10]);
  const w = (png[16] << 24) | (png[17] << 16) | (png[18] << 8) | png[19]; assert.ok(w > 100 && w % 8 === 0);
  const idatLen = (png[33] << 24) | (png[34] << 16) | (png[35] << 8) | png[36]; assert.equal(String.fromCharCode(...png.slice(37, 41)), 'IDAT');
  const rawPx = inflateSync(Buffer.from(png.slice(41, 41 + idatLen))); assert.equal(rawPx.length, (Math.ceil(w / 8) + 1) * w);
  for (let y = 0; y < w; y++) assert.equal(rawPx[y * (Math.ceil(w / 8) + 1)], 0, 'PNG row filter byte must be 0');
  r = await qrApi.onRequestGet({ env, request: new Request(`${ORIGIN}/api/qr?ref=${ref}&k=bad`) }); assert.equal(r.status, 404);
  ok('QR image is a valid PNG; bad token gets nothing');

  // expiry
  body = evt('checkout.session.expired', { id: 'cs_test_2', metadata: { ref: pend.ref } });
  pend.stripe_session_id = 'cs_test_2';
  await hook(body, sign(body)); assert.equal(pend.status, 'cancelled'); ok('abandoned checkout is cancelled when Stripe says it expired');
}


// ---------- stage 3: partner check-in / hand-back / refusal, owner payouts ----------
{
  const sess = async (role, sub) => cookieHeader((await makeToken(env, role, sub)).token, 60).split(';')[0];
  const aurora = await sess('partner', 'aurora'), mosaic = await sess('partner', 'mosaic'), owner = await sess('owner', 'owner');
  const today = nowInVarna().date;
  const mk = (ref, extra = {}) => { const b = { id: idc++, ref, partner_id: 'aurora', customer_name: 'Anna Lee', customer_email: `${ref.toLowerCase()}@example.com`, customer_phone: '+359 888123456', drop_date: today, drop_time: '09:00', pick_date: today, pick_time: '15:00', n_pack: 1, n_med: 1, n_large: 0, total_cents: 1000, status: 'booked', payment_intent: 'pi_' + ref, created_at: new Date().toISOString(), ...extra }; tables.bookings.push(b); return b; };
  const get = (mod, cookie, q = '') => mod.onRequestGet({ env, request: new Request(ORIGIN + '/api/x' + q, { headers: cookie ? { cookie } : {} }) });
  const act = (cookie, body) => post(pAction, body, cookie);
  const photo = 'data:image/jpeg;base64,' + 'A'.repeat(200);
  const A = mk('CO-AAAA1'), B = mk('CO-BBBB2'), F = mk('CO-FFFF3', { drop_date: '2099-01-01', pick_date: '2099-01-01' });

  assert.equal((await get(pBookings)).status, 401);
  assert.equal((await get(pBookings, cookieOf(await post(logout, {})))).status, 401);
  let j = await (await get(pBookings, aurora)).json();
  const a1 = j.bookings.find((x) => x.ref === 'CO-AAAA1');
  assert.equal(a1.name, 'Anna'); assert.ok(!JSON.stringify(j).includes('@example.com') && !JSON.stringify(j).includes('+359'));
  assert.ok(['CO-AAAA1', 'CO-BBBB2', 'CO-FFFF3'].every((r) => j.bookings.some((x) => x.ref === r)));
  ok('partner sees only first name, bags and times; no email or phone');
  assert.equal((await get(pBookings, mosaic).then((r) => r.json())).bookings.length, 0); ok('a partner never sees another partner\'s bookings');

  assert.equal((await act(mosaic, { ref: 'CO-AAAA1', action: 'checkin', tags: ['1', '2'], photo })).status, 404); ok('another partner cannot act on the booking');
  assert.equal((await act(aurora, { ref: 'CO-AAAA1', action: 'checkin', tags: ['1'], photo })).status, 400);
  assert.equal((await act(aurora, { ref: 'CO-AAAA1', action: 'checkin', tags: ['7', '7'], photo })).status, 400);
  assert.equal((await act(aurora, { ref: 'CO-AAAA1', action: 'checkin', tags: ['7', '8'], photo: 'data:text/html;base64,AAAA' })).status, 400);
  assert.equal((await act(aurora, { ref: 'CO-FFFF3', action: 'checkin', tags: ['7', '8'], photo })).status, 409); ok('check-in needs one unique tag per bag, a JPEG photo and the booking day');
  assert.equal((await post(pAction, { ref: 'CO-AAAA1', action: 'checkin', tags: ['7', '8'], photo })).status, 401);
  outbox.length = 0;
  let r = await act(aurora, { ref: 'CO-AAAA1', action: 'checkin', tags: ['7', '8'], photo });
  assert.equal(r.status, 200); assert.equal(A.status, 'stored'); assert.deepEqual(A.tags, ['7', '8']); assert.equal(A.photo_data, photo);
  assert.match(outbox.at(-1).subject, /stored/i); assert.match(outbox.at(-1).html, /api\/qr\?ref=CO-AAAA1&amp;k=/); assert.match(outbox.at(-1).html, /show this QR code/i); assert.ok(JSON.stringify(outbox.at(-1).to).includes("co-aaaa1@example.com"));
  assert.equal((await act(aurora, { ref: 'CO-AAAA1', action: 'checkin', tags: ['7', '8'], photo })).status, 409); assert.equal(outbox.length, 1);
  ok('bags received: stored with tags and photo, customer emailed once; a second tap does nothing');
  j = await (await get(bookingApi, null, `?ref=CO-AAAA1&email=co-aaaa1@example.com`)).json();
  assert.equal(j.status, 'stored'); assert.equal(j.photo, photo); assert.deepEqual(j.tags, ['7', '8']); ok('customer sees status, tags and photo');

  r = await act(aurora, { ref: 'CO-AAAA1', action: 'return' });
  assert.equal(A.status, 'returned'); assert.equal(A.photo_data, photo); /* kept 14 days */ assert.match(outbox.at(-1).subject, /handed back/i);
  assert.equal((await act(aurora, { ref: 'CO-AAAA1', action: 'return' })).status, 409); ok('bags handed back: status updated, photo deleted, customer thanked');

  refundFails = true; r = await act(aurora, { ref: 'CO-BBBB2', action: 'refuse' });
  assert.equal(r.status, 502); assert.equal(B.status, 'booked'); refundFails = false; ok('if the refund fails nothing changes and the partner can retry');
  outbox.length = 0; r = await act(aurora, { ref: 'CO-BBBB2', action: 'refuse' });
  assert.equal(B.status, 'refused'); assert.equal(refunds.length, 1); assert.equal(refunds[0].payment_intent, 'pi_CO-BBBB2'); assert.equal(refunds[0].key, 'refund-CO-BBBB2');
  assert.match(outbox.at(-1).subject, /could not be stored/i); assert.ok(B.refunded_at); ok('refusing bags refunds the payment in full and tells the customer');
  assert.equal((await act(aurora, { ref: 'CO-BBBB2', action: 'refuse' })).status, 409); assert.equal(refunds.length, 1); ok('a refused booking cannot be refunded twice');

  // customer cancels: free until 2 hours before drop-off
  {
    const { bookToken } = await import('../functions/_shared/booktoken.js');
    const inDays = (n) => new Date(Date.parse(today + 'T00:00:00Z') + n * 864e5).toISOString().slice(0, 10);
    const far = mk('CO-CANC1', { drop_date: inDays(10), pick_date: inDays(10) }), soon = mk('CO-CANC2', { drop_date: inDays(-1), pick_date: inDays(-1) });
    const edge = mk('CO-CANC3', { drop_date: inDays(4), pick_date: inDays(4) });
    const kOf = (ref) => bookToken(env, ref);
    let j2 = await (await get(bookingApi, null, `?ref=CO-CANC1&k=${await kOf('CO-CANC1')}`)).json();
    assert.equal(j2.canCancel, true); assert.equal(j2.cancelBy.date, inDays(10)); assert.equal(j2.cancelBy.time, '07:00');
    j2 = await (await get(bookingApi, null, `?ref=CO-CANC2&k=${await kOf('CO-CANC2')}`)).json();
    assert.equal(j2.canCancel, false); ok('the booking page says whether free cancellation is still open, and until when');
    assert.equal((await post(cancelApi, { ref: 'CO-CANC1', k: 'wrong' })).status, 404);
    assert.equal((await post(cancelApi, { ref: 'CO-CANC2', k: await kOf('CO-CANC2') })).status, 409); assert.equal(soon.status, 'booked'); assert.equal(refunds.length, 1);
    ok('less than 2 hours before drop-off the cancel is refused: no refund, booking unchanged');
    refundFails = true; assert.equal((await post(cancelApi, { ref: 'CO-CANC1', k: await kOf('CO-CANC1') })).status, 502); assert.equal(far.status, 'booked'); refundFails = false;
    outbox.length = 0; r = await post(cancelApi, { ref: 'CO-CANC1', k: await kOf('CO-CANC1') });
    assert.equal(r.status, 200); assert.equal(far.status, 'cancelled'); assert.ok(far.refunded_at); assert.equal(refunds.length, 2); assert.equal(refunds[1].payment_intent, 'pi_CO-CANC1');
    assert.match(outbox.at(-1).subject, /cancelled and refunded/i);
    assert.equal((await post(cancelApi, { ref: 'CO-CANC1', k: await kOf('CO-CANC1') })).status, 409); assert.equal(refunds.length, 2);
    ok('cancelling in time refunds in full, frees the slot and emails the customer; a second tap does nothing');
    j2 = await (await get(bookingApi, null, `?ref=CO-CANC1&k=${await kOf('CO-CANC1')}`)).json();
    assert.equal(j2.refunded, true); assert.ok(j2.place); ok('a cancelled and refunded booking can still be opened');
    assert.equal((await post(cancelApi, { ref: 'CO-CANC3', k: await kOf('CO-CANC3') })).status, 200); ok('a booking for 4 days ahead is still free to cancel');
  }

  const paused = await (await post(pPause, { paused: true }, aurora)).json(); assert.equal(paused.paused, true);
  assert.equal(tables.partners.find((x) => x.id === 'aurora').paused, true); await post(pPause, { paused: false }, aurora); ok('partner can pause and reopen new bookings');
  assert.equal((await post(pPause, { paused: true })).status, 401);

  // days off
  {
    const day = (n) => new Date(Date.parse(nowInVarna().date + 'T00:00:00Z') + n * 864e5).toISOString().slice(0, 10);
    const off = (b, c = aurora) => post(pOff, b, c);
    assert.equal((await off({ op: 'add', from: day(3), to: day(2) })).status, 400); assert.equal((await off({ op: 'add', from: day(-1), to: day(2) })).status, 400); assert.equal((await off({ op: 'add', from: 'x', to: 'y' })).status, 400);
    assert.equal((await post(pOff, { op: 'add', from: day(3), to: day(4) })).status, 401);
    const a1 = await (await off({ op: 'add', from: day(3), to: day(5) })).json(); assert.equal(a1.off.length, 1); assert.equal(a1.off[0].from, day(3));
    const au = tables.partners.find((x) => x.id === 'aurora'); au.pub_lat ??= 43.2; au.pub_lng ??= 27.9; au.hours ??= Array(7).fill(['00:00', '24:00']);
    const pubList = await (await pubPartners.onRequestGet({ env, request: new Request(ORIGIN + '/api/partners') })).json(); assert.deepEqual(pubList.places.find((x) => x.id === 'aurora').off, [{ from: day(3), to: day(5) }]);
    const offBody = { partner: 'aurora', name: 'Ann Lee', email: 'ann@example.com', phone: '+359 881234567', agree: true, source: 'google', items: { pack: 0, med: 1, large: 0 }, drop: { date: day(4), time: '10:00' }, pick: { date: day(4), time: '12:00' } };
    assert.equal((await post(checkout, offBody)).status, 409); ok('a partner can set days off; the site refuses bookings on those dates');
    const okBody = { ...offBody, drop: { date: day(6), time: '10:00' }, pick: { date: day(6), time: '12:00' } }; assert.equal((await post(checkout, okBody)).status, 200); ok('days outside the days off can still be booked');
    const a2 = await (await off({ op: 'del', i: 0 })).json(); assert.equal(a2.off.length, 0); assert.equal((await post(checkout, offBody)).status, 200); ok('removing a day off reopens the dates');
    tables.bookings.push({ ref: 'CO-OFF01', status: 'booked', partner_id: 'aurora', drop_date: day(8) });
    const a3 = await (await off({ op: 'add', from: day(7), to: day(9) })).json(); assert.equal(a3.affected, 1); ok('adding days off warns how many bookings already exist in them');
    const ow = await post(oPartners, { action: 'off', id: 'aurora', op: 'del', i: 0 }, owner); assert.equal((await ow.json()).off.length, 0); ok('the owner can change days off too');
  }

  // owner
  const month = nowInVarna().date.slice(0, 7);
  const last = (() => { const [y, m] = month.split('-').map(Number); return new Date(Date.UTC(y, m - 2, 15)).toISOString().slice(0, 10); })();
  mk('CO-LAST1', { drop_date: last, pick_date: last, status: 'returned', n_pack: 2, n_med: 1, total_cents: 1500 });
  mk('CO-LAST2', { drop_date: last, pick_date: last, status: 'refused', total_cents: 900 });
  assert.equal((await get(oSummary, aurora)).status, 401); assert.equal((await get(oSummary)).status, 401);
  j = await (await get(oSummary, owner)).json();
  const st = j.stats.find((x) => x.partner === 'aurora' && x.month === last.slice(0, 7));
  assert.equal(st.bags, 3); assert.equal(st.revCents, 1500); ok('owner sees bags and customer payments per partner and month; refused bookings do not count');
  { mk('CO-USE01', { status: 'stored', n_pack: 2, n_med: 1, n_large: 0 }); mk('CO-USE02', { status: 'booked', n_pack: 1, n_med: 0, n_large: 0 }); const pj = await (await get(oPartners, owner)).json(); const ua = pj.usage.aurora; assert.equal(ua.stored, 3); assert.equal(ua.today, 4); ok('owner partner list reports bags stored now and booked today per partner'); }
  { // photos are wiped 14 days after hand-back
    const old = mk('CO-PHO01', { status: 'returned', photo_data: photo, returned_at: new Date(Date.now() - 15 * 86400000).toISOString() });
    const fresh = mk('CO-PHO02', { status: 'returned', photo_data: photo, returned_at: new Date(Date.now() - 13 * 86400000).toISOString() });
    const lost = mk('CO-PHO03', { status: 'stored', photo_data: photo, stored_at: new Date(Date.now() - 20 * 86400000).toISOString() });
    await get(pBookings, aurora);
    assert.equal(old.photo_data, null); assert.equal(fresh.photo_data, photo); assert.equal(lost.photo_data, null); ok('photos are deleted 14 days after hand-back (or check-in if never collected) and not before');
  }
  assert.equal((await post(oPayout, { partner: 'aurora', month }, owner)).status, 400); ok('the running month cannot be paid out');
  // late collection fee: 3x the price by payment link, partner gets half
  {
    const lhook = (ev) => { const body = JSON.stringify(ev), t = Math.floor(Date.now() / 1000); return webhook.onRequestPost({ env, request: new Request(ORIGIN + '/api/stripe-webhook', { method: 'POST', headers: { 'stripe-signature': `t=${t},v1=${createHmac('sha256', 'whsec_test').update(`${t}.${body}`).digest('hex')}` }, body }) }); };
    assert.equal((await post(oLate, { ref: 'CO-LAST1' }, aurora)).status, 401);
    assert.equal((await post(oLate, { ref: 'bad' }, owner)).status, 400);
    assert.equal((await post(oLate, { ref: 'CO-ZZZZZ' }, owner)).status, 404);
    assert.equal((await post(oLate, { ref: 'CO-BBBB2' }, owner)).status, 409); // not stored yet
    let pv = await (await post(oLate, { ref: 'CO-LAST1' }, owner)).json();
    assert.equal(pv.preview.feeCents, 4500); assert.equal(pv.preview.partnerCents, 2250); assert.equal(tables.late_fees.length, 0); ok('late fee preview: 3 x the price, half for the partner, nothing created yet');
    outbox.length = 0; const n0 = stripeCalls.length;
    let sj = await (await post(oLate, { ref: 'CO-LAST1', send: true }, owner)).json();
    assert.equal(sj.ok, true); assert.match(sj.url, /checkout\.stripe\.com/);
    const sc = stripeCalls[n0]; assert.equal(sc['line_items[0][price_data][unit_amount]'], '4500'); assert.equal(sc['metadata[kind]'], 'late_fee');
    assert.equal(tables.late_fees.length, 1); assert.equal(tables.late_fees[0].status, 'sent'); assert.equal(tables.late_fees[0].partner_cents, 2250);
    assert.match(outbox.at(-1).subject, /late collection fee/i); assert.ok(outbox.at(-1).text.includes(sj.url)); ok('sending creates a Stripe link for 3 x the price and emails it to the customer');
    const sid = tables.late_fees[0].stripe_session_id, evt = { type: 'checkout.session.completed', data: { object: { id: sid, metadata: { ref: 'CO-LAST1', kind: 'late_fee' }, payment_status: 'paid', amount_total: 4500, currency: 'eur' } } };
    assert.equal((await lhook({ ...evt, data: { object: { ...evt.data.object, amount_total: 100 } } })).status, 200); assert.equal(tables.late_fees[0].status, 'sent');
    await lhook(evt); assert.equal(tables.late_fees[0].status, 'paid'); const mails = outbox.length; await lhook(evt); assert.equal(outbox.length, mails);
    assert.match(outbox.at(-1).subject, /Pay .* now/); assert.equal(outbox.filter((m) => /Pay .* now/.test(m.subject)).length, 1); assert.equal(tables.bookings.find((x) => x.ref === 'CO-LAST1').status, 'returned'); ok('the fee is marked paid once, the customer gets a receipt, the booking is untouched; a wrong amount is ignored');
    assert.equal((await post(oLate, { ref: 'CO-LAST1', send: true }, owner)).status, 409); ok('a paid late fee cannot be charged twice');
    const sj2 = await (await get(oSummary, owner)).json(); assert.equal(sj2.lateFees[`aurora|${last.slice(0, 7)}`].partnerCents, 2250);
    assert.equal((await (await get(oLate, owner)).json()).fees.length, 1); assert.equal((await (await get(oLate, owner)).json()).fees[0].due, true); ok('owner sees the paid fee and the partner share; a fee from a finished month is due now, and the owner is emailed');
  }
  assert.equal((await post(oPayout, { partner: 'aurora', month: last.slice(0, 7) }, aurora)).status, 401);
  r = await (await post(oPayout, { partner: 'aurora', month: last.slice(0, 7) }, owner)).json();
  assert.equal(r.payout.amount_cents, 150 + 2250); assert.equal(r.payout.status, 'paid');
  await post(oPayout, { partner: 'aurora', month: last.slice(0, 7) }, owner); assert.equal(tables.payouts.length, 1); ok('owner marks a month as paid: 3 bags x EUR 0.50 plus half of the late fee, once');
  {
    const pm = outbox.filter((m) => m.subject && m.subject.startsWith('CarryOff: изплащане'));
    assert.equal(pm.length, 1); assert.equal(pm[0].attachments.length, 1); assert.match(pm[0].attachments[0].filename, /^CarryOff-statement-aurora-\d{4}-\d{2}\.pdf$/);
    assert.ok(Buffer.from(pm[0].attachments[0].content, 'base64').subarray(0, 5).toString() === '%PDF-'); assert.ok(pm[0].text.includes('24,00 €')); ok('marking a month paid emails the partner a PDF statement, once');
    const sres = await get(statementApi, aurora, '?month=' + last.slice(0, 7)); assert.equal(sres.status, 200); assert.equal(sres.headers.get('content-type'), 'application/pdf');
    const pdf = Buffer.from(await sres.arrayBuffer()); assert.equal(pdf.subarray(0, 5).toString(), '%PDF-'); if (process.env.DUMP_PDF) (await import('node:fs')).writeFileSync(process.env.DUMP_PDF, pdf);
    assert.equal((await get(statementApi, '', '?month=' + last.slice(0, 7))).status, 401); assert.equal((await get(statementApi, aurora, '?month=nope')).status, 400);
    assert.equal((await get(statementApi, owner, '?month=' + last.slice(0, 7))).status, 400); assert.equal((await get(statementApi, owner, '?month=' + last.slice(0, 7) + '&partner=aurora')).status, 200);
    assert.equal((await get(statementApi, aurora, '?month=' + last.slice(0, 7) + '&partner=someone-else')).headers.get('content-disposition').includes('aurora'), true); ok('a partner downloads only their own statement as PDF; the owner can fetch any');
  }
  j = await (await get(pBookings, aurora)).json(); assert.equal(j.payouts[0].status, 'paid'); ok('partner sees the month as paid');
  assert.equal((await post(oLate, { ref: 'CO-LAST1', partnerPaid: true }, aurora)).status, 401);
  assert.equal((await post(oLate, { ref: 'CO-LAST1', partnerPaid: true }, owner)).status, 200);
  assert.ok(tables.late_fees[0].partner_paid_at); assert.equal((await (await get(oLate, owner)).json()).fees[0].due, false);
  assert.equal((await (await get(oSummary, owner)).json()).lateFees[`aurora|${last.slice(0, 7)}`].partnerCents, 0);
  await post(oPayout, { partner: 'aurora', month: last.slice(0, 7) }, owner); assert.equal(tables.payouts[0].amount_cents, 150); ok('"Mark as paid" on a due fee stops it counting in the monthly payout, so it is never paid twice');
}


// ---------- stage 4: real partners, capacity, opening hours ----------
{
  const ownerC = cookieHeader((await makeToken(env, 'owner', 'owner')).token, 60).split(';')[0];
  const get = (mod, cookie) => mod.onRequestGet({ env, request: new Request(ORIGIN + '/api/x', { headers: cookie ? { cookie } : {} }) });
  const add = (body, cookie = ownerC) => post(oPartners, body, cookie);
  const base = { area: 'city centre', name: 'Кафе Македония', type: 'Café', address: 'ул. Македония 19', contact: 'Ivan', phone: '+359 888 111222', email: 'Ivan@Example.com', cap: 3, opens: '08:00', closes: '20:00', days: [1, 2, 3, 4, 5, 6], desc: 'Test place', perks: ['Staff on site'] };

  assert.equal((await post(oPartners, base, '')).status, 401); assert.equal((await get(oPartners)).status, 401); ok('only the owner can add partners');
  assert.equal((await add({ ...base, email: 'nope' })).status, 400); assert.equal((await add({ ...base, closes: '07:00' })).status, 400);
  geoResult = []; assert.equal((await add(base)).status, 422); ok('bad details or an address that cannot be found are refused');
  assert.equal((await add({ ...base, coords: '50.1, 10.2' })).status, 422); ok('coordinates outside Varna are refused');
  { const { parseMapsPin } = await import('../functions/_shared/geocode.js');
    const eq2 = async (t, la, ln) => { const c = await parseMapsPin(t); assert.ok(c && Math.abs(c.lat - la) < 1e-6 && Math.abs(c.lng - ln) < 1e-6, t); };
    await eq2('43.2051, 27.9102', 43.2051, 27.9102);
    await eq2('Café Mosaic\nhttps://www.google.com/maps/place/Cafe/@43.2051,27.9102,17z/data=!3m1', 43.2051, 27.9102);
    await eq2('https://www.google.com/maps/place/X/data=!4m6!3d43.2111!4d27.9222', 43.2111, 27.9222);
    await eq2('https://maps.google.com/?q=43.2012,27.9033', 43.2012, 27.9033);
    await eq2('43°12\'23.0"N 27°54\'31.1"E', 43.206389, 27.908639);
    await eq2('43°12′23.0″N, 27°54′31.1″E', 43.206389, 27.908639);
    assert.equal(await parseMapsPin('hello there'), null);
    ok('Google Maps pins (share links and coordinates) are read'); }
  assert.equal((await add({ ...base, name: 'Lunch A', email: 'la@example.com', bfrom: '13:00' })).status, 400); ok('lunch break needs both times');
  assert.equal((await add({ ...base, name: 'Lunch B', email: 'lb@example.com', bfrom: '14:00', bto: '13:00' })).status, 400); ok('lunch break must end after it starts');
  { const r = await add({ ...base, name: 'Lunch Shop', email: 'lunch@example.com', coords: '43.21, 27.91', bfrom: '12:30', bto: '13:30' }); assert.equal(r.status, 201);
    const row = tables.partners.find((p) => p.email === 'lunch@example.com'); assert.deepEqual(row.hours[2], ['08:00', '20:00', '12:30', '13:30']); assert.equal(row.hours[0], null); ok('lunch break is stored on every open day');
    const { openFor } = await import('../functions/_shared/capacity.js'); const tue = '2030-01-01';
    assert.equal(openFor(row.hours, tue, '12:00', '15:00'), true); assert.equal(openFor(row.hours, tue, '13:00', '15:00'), false); assert.equal(openFor(row.hours, tue, '09:00', '12:30'), false); assert.equal(openFor(row.hours, tue, '13:30', '15:00'), true);
    ok('no drop-off or pick-up during the lunch break'); }
  { const r = await add({ ...base, name: 'Split Hours', email: 'split@example.com', coords: '43.22, 27.92', hours: [null, ['09:00', '18:00'], ['09:00', '18:00', '13:00', '14:00'], ['10:00', '24:00'], null, null, ['10:00', '14:00']] }); assert.equal(r.status, 201);
    const row = tables.partners.find((p) => p.email === 'split@example.com'); assert.deepEqual(row.hours[3], ['10:00', '24:00']); assert.deepEqual(row.hours[2], ['09:00', '18:00', '13:00', '14:00']); assert.equal(row.hours[6][1], '14:00'); assert.equal(row.hours[0], null);
    assert.equal((await add({ ...base, name: 'Bad Split', email: 'bs@example.com', coords: '43.2, 27.9', hours: [null, ['18:00', '09:00'], null, null, null, null, null] })).status, 400); ok('different hours per weekday are stored; bad hours are refused'); }
  { const r = await add({ ...base, name: 'Wide Circle', email: 'wide@example.com', coords: '43.23, 27.93', radius: 300 }); assert.equal(r.status, 201);
    assert.equal(tables.partners.find((p) => p.email === 'wide@example.com').radius, 300);
    await add({ ...base, name: 'Odd Circle', email: 'odd@example.com', coords: '43.24, 27.94', radius: 5 });
    assert.equal(tables.partners.find((p) => p.email === 'odd@example.com').radius, 200);
    const j = await (await get(pubPartners)).json(); assert.equal(j.places.find((x) => x.id.startsWith('wide-circle')).radius, 300); ok('each partner has its own map circle radius (default 200 m)'); }
  { const mk = (o) => add({ ...base, name: 'Moved Circle', email: 'mc@example.com', coords: '43.2100, 27.9100', radius: 300, ...o });
    assert.equal((await mk({ clat: 43.2200, clng: 27.9100 })).status, 400); // pin would fall outside the circle
    assert.equal((await mk({ clat: 43.2110, clng: 27.9100 })).status, 201);
    const row = tables.partners.find((p) => p.email === 'mc@example.com'); assert.equal(row.circle_lat, 43.211); assert.equal(row.circle_lng, 27.91);
    const j = await (await get(pubPartners)).json(); const pl = j.places.find((x) => x.id.startsWith('moved-circle')); assert.equal(pl.clat, 43.211);
    assert.equal((await add({ ...base, action: 'update', id: row.id, email: 'mc@example.com', radius: 300 })).status, 200); assert.equal(row.circle_lat, null);
    ok('the circle can be moved off the pin, never so far that the pin leaves it'); }
  { const row = tables.partners.find((p) => p.email === 'lunch@example.com'); const before = JSON.stringify(row.hours);
    let r = await add({ ...base, action: 'update', id: row.id, name: 'Lunch Shop 2', email: 'lunch@example.com', cap: 9 }); assert.equal(r.status, 200);
    assert.equal(row.name, 'Lunch Shop 2'); assert.equal(row.cap, 9); assert.equal(JSON.stringify(row.hours), before); ok('owner can edit a partner; hours stay unless changed');
    const lat0 = row.lat; await add({ ...base, action: 'update', id: row.id, email: 'lunch@example.com', coords: '43.2300, 27.9300', hoursChanged: true, opens: '10:00', closes: '16:00', days: [2] });
    assert.equal(row.lat, 43.23); assert.notEqual(row.lat, lat0); assert.deepEqual(row.hours[2], ['10:00', '16:00']); assert.equal(row.hours[3], null); assert.ok(row.pub_lat && row.pub_lat !== row.lat); ok('editing the pin and hours updates the position and the days');
    r = await add({ ...base, action: 'update', id: row.id, email: tables.partners.find((p) => p.id === 'aurora').email }); assert.equal(r.status, 409); ok('editing to another partner\'s email is refused');
    tables.bookings.push({ id: 9999, ref: 'CO-DELT1', partner_id: row.id, status: 'booked' });
    r = await add({ action: 'delete', id: row.id }); assert.equal(r.status, 409); ok('a partner with bookings cannot be removed'); tables.bookings.splice(tables.bookings.findIndex((x) => x.id === 9999), 1);
    r = await add({ action: 'delete', id: row.id }); assert.equal(r.status, 200); assert.ok(!tables.partners.find((p) => p.id === row.id)); ok('a partner without bookings can be removed'); }
  assert.equal((await add({ ...base, coords: 'not a pin' })).status, 422); ok('unreadable pin is refused');
  { const r = await add({ ...base, name: 'No Address Shop', email: 'noaddr@example.com', address: '', coords: 'https://www.google.com/maps/place/X/@43.2150,27.9100,17z' }); assert.equal(r.status, 201); ok('address is optional when a pin is pasted'); }
  geoResult = [{ lat: '43.2051', lon: '27.9102' }]; outbox.length = 0;
  let r = await add(base), j = await r.json(); assert.equal(r.status, 201); assert.equal(j.id, 'kafe-makedoniya');
  const row = tables.partners.find((p) => p.id === 'kafe-makedoniya');
  assert.equal(row.email, 'ivan@example.com'); assert.equal(row.lat, 43.2051); assert.deepEqual(row.hours[0], null); assert.deepEqual(row.hours[1], ['08:00', '20:00']); assert.ok(geoCalls.at(-1).includes('Varna'));
  const dist = Math.hypot((row.pub_lat - row.lat) * 111320, (row.pub_lng - row.lng) * 111320 * Math.cos(row.lat * Math.PI / 180)); assert.ok(dist > 30 && dist < 100, 'pin offset ' + dist);
  assert.match(outbox.at(-1).subject, /Добре дошли/); assert.ok(JSON.stringify(outbox.at(-1).to).includes('ivan@example.com')); ok('owner adds a partner: located, public pin offset, hours saved, welcome email sent');
  assert.equal((await add(base)).status, 409); ok('the same email cannot be used for two partners');
  r = await add({ ...base, name: 'Кафе Македония', email: 'second@example.com', coords: '43.2100, 27.9200' }); j = await r.json(); assert.equal(j.id, 'kafe-makedoniya-2'); ok('same name gets its own id; pasted coordinates are used');
  j = await (await get(oPartners, ownerC)).json(); assert.ok(j.partners.some((p) => p.id === 'kafe-makedoniya')); assert.ok(!('applications' in j) || Array.isArray(j.applications));

  // public list
  j = await (await get(pubPartners)).json();
  const pub = j.places.find((p) => p.id === 'kafe-makedoniya');
  assert.ok(pub && pub.lat === row.pub_lat); assert.equal(pub.area, 'city centre'); assert.ok(!JSON.stringify(j).includes('Кафе') && !JSON.stringify(j).includes('ivan@example.com') && !JSON.stringify(j).includes('Македония 19') && !JSON.stringify(j).includes(String(row.lat)));
  ok('public list has approximate pins only: no address, email or exact position');
  await add({ action: 'set_active', id: 'kafe-makedoniya-2', active: false });
  j = await (await get(pubPartners)).json(); assert.ok(!j.places.some((p) => p.id === 'kafe-makedoniya-2')); ok('a switched-off partner disappears from the public list');

  // capacity and opening hours at checkout
  const friday = (() => { let d = new Date(Date.now() + 3 * 864e5); while (d.getUTCDay() !== 5) d = new Date(+d + 864e5); return d.toISOString().slice(0, 10); })();
  const sunday = (() => { let d = new Date(Date.now() + 3 * 864e5); while (d.getUTCDay() !== 0) d = new Date(+d + 864e5); return d.toISOString().slice(0, 10); })();
  const co = (extra) => post(checkout, { partner: 'kafe-makedoniya', name: 'Cap Test', email: 'cap@example.com', phone: '+359 888123456', agree: true, source: 'google', items: { pack: 1 }, drop: { date: friday, time: '10:00' }, pick: { date: friday, time: '12:00' }, ...extra });
  assert.equal((await co({ drop: { date: friday, time: '07:00' } })).status, 409); ok('checkout refuses a drop-off before opening');
  assert.equal((await co({ pick: { date: friday, time: '19:45' } })).status, 409); ok('checkout refuses pick-up in the last 30 minutes before closing');
  assert.equal((await co({ drop: { date: sunday, time: '10:00' }, pick: { date: sunday, time: '12:00' } })).status, 409); ok('checkout refuses a closed day');
  assert.equal((await co({ items: { pack: 4 } })).status, 409); ok('checkout refuses more bags than the place can hold');
  assert.equal((await co({ items: { pack: 2 }, email: 'cap1@example.com' })).status, 200);
  assert.equal((await co({ items: { pack: 2 }, email: 'cap2@example.com' })).status, 409); ok('bags already booked count against capacity');
  assert.equal((await co({ items: { pack: 1 }, email: 'cap3@example.com' })).status, 200); ok('the last free space can still be booked');
  j = await (await get(pubPartners)).json(); assert.equal(j.booked[`kafe-makedoniya|${friday}`], 3); ok('public list shows how many bags are booked per day');
}

// ---------- not configured ----------
{
  const saved = { ...env }; delete env.RESEND_API_KEY;
  const r = await post(partnerSend, { email: 'mosaic@example.com' });
  assert.equal(r.status, 503); Object.assign(env, saved); ok('missing settings give a clean "not configured" answer');
}
// ---------- waiting list ----------
{
  tables.waitlist.length = 0;
  let r = await post(waitlist, { email: '  Tourist@Example.COM ' });
  assert.equal((await r.json()).ok, true); assert.equal(tables.waitlist.length, 1); assert.equal(tables.waitlist[0].email, 'tourist@example.com');
  await post(waitlist, { email: 'tourist@example.com' }); assert.equal(tables.waitlist.length, 1); ok('waiting list saves a clean email once');
  assert.equal((await post(waitlist, { email: 'nope' })).status, 400);
  await post(waitlist, { email: 'bot@example.com', website: 'x' }); assert.equal(tables.waitlist.length, 1); ok('waiting list rejects bad emails and ignores bots');
  const bad = await waitlist.onRequestPost({ env, request: new Request(ORIGIN + '/api/waitlist', { method: 'POST', headers: { origin: 'https://evil.example', 'content-type': 'application/json' }, body: '{"email":"a@b.co"}' }) });
  assert.ok(bad.status >= 400); assert.equal(tables.waitlist.length, 1); ok('waiting list refuses other sites');
  const owner = (await cookieHeader((await makeToken(env, 'owner', 'owner')).token, 60)).split(';')[0];
  const sm = await (await oSummary.onRequestGet({ env, request: new Request(ORIGIN + '/api/owner/summary', { headers: { cookie: owner } }) })).json();
  assert.equal(sm.waitlist.length, 1); ok('owner summary lists the waiting list');

  // storefront photo
  {
    const get = (mod, cookie) => mod.onRequestGet({ env, request: new Request(ORIGIN + '/api/x', { headers: cookie ? { cookie } : {} }) });
    const { tpl } = await import('../functions/_shared/mail.js');
    const p0 = tables.partners[0], pid = p0.id;
    const jpg = 'data:image/jpeg;base64,' + Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xe0]), Buffer.from('JFIF storefront')]).toString('base64');
    const upd = (extra) => post(oPartners, { action: 'update', id: pid, name: p0.name, email: p0.email, cap: p0.cap || 10, area: 'near the Sea Garden', phone: '0888123456', ...extra }, owner);
    assert.equal((await upd({ photo: 'data:image/png;base64,AAAA' })).status, 400); assert.equal((await upd({ photo: 'data:image/jpeg;base64,AAAA' })).status, 400);
    assert.equal((await upd({ photo: jpg })).status, 200); assert.ok(tables.partners[0].photo && tables.partners[0].photo_at); ok('owner can save a storefront photo; non-JPEG data is refused');
    const listed = await (await get(oPartners, owner)).json(); assert.ok(listed.partners.find((x) => x.id === pid).photo_at);
    const pubj = await (await pubPartners.onRequestGet({ env, request: new Request(ORIGIN + '/api/partners') })).json(); assert.ok(!JSON.stringify(pubj).includes(tables.partners[0].photo)); ok('the photo never appears in the public list');
    const { bookToken } = await import('../functions/_shared/booktoken.js');
    tables.bookings.push({ ref: 'CO-PHT01', status: 'booked', partner_id: pid }, { ref: 'CO-PHT02', status: 'pending_payment', partner_id: pid });
    const sf = (q, cookie) => storefront.onRequestGet({ env, request: new Request(ORIGIN + '/api/storefront?' + q, { headers: cookie ? { cookie } : {} }) });
    const k1 = await bookToken(env, 'CO-PHT01'), k2 = await bookToken(env, 'CO-PHT02');
    assert.equal((await sf('id=' + pid)).status, 401); assert.equal((await sf('ref=CO-PHT01&k=wrong')).status, 404); assert.equal((await sf(`ref=CO-PHT02&k=${k2}`)).status, 404);
    const good1 = await sf(`ref=CO-PHT01&k=${k1}`); assert.equal(good1.status, 200); assert.equal(good1.headers.get('content-type'), 'image/jpeg'); assert.equal((await sf('id=' + pid, owner)).status, 200);
    ok('storefront photo is served only to the owner or to a customer with a paid booking link');
    const mail = tpl.bookingConfirmed({ ref: 'CO-PHT01', name: 'Ana', place: 'X', address: 'Y', date: '2026-12-05', dropTime: '10:00', pickTime: '18:00', bags: 1, total: '5.00', qrUrl: 'https://q', bookingUrl: 'https://b', photoUrl: 'https://carryoff.eu/api/storefront?ref=CO-PHT01&k=' + k1 });
    assert.match(mail.html, /api\/storefront\?ref=CO-PHT01/); assert.ok(!tpl.bookingConfirmed({ ref: 'CO-PHT01', name: 'Ana', place: 'X', address: 'Y', date: '2026-12-05', dropTime: '10:00', pickTime: '18:00', bags: 1, total: '5.00', qrUrl: 'https://q', bookingUrl: 'https://b' }).html.includes('/api/storefront')); ok('confirmation email shows the photo only when the place has one');
    assert.equal((await upd({ photoRemove: true })).status, 200); assert.equal(tables.partners[0].photo, null); assert.equal((await sf(`ref=CO-PHT01&k=${k1}`)).status, 404); ok('photo can be removed');
    assert.equal((await upd({ eik: '12ab' })).status, 400); assert.equal((await upd({ eik: '208 765 853' })).status, 200); assert.equal(tables.partners[0].eik, '208765853');
    assert.equal((await upd({ eik: '', eikWas: true })).status, 200); assert.equal(tables.partners[0].eik, null); ok('partner ЕИК is validated, saved and can be cleared');
    assert.equal((await upd({ kind: 'person', egn: '1234567891' })).status, 400);
    const egnOk = (() => { const d = '751010001'.split('').map(Number), w = [2, 4, 8, 5, 10, 9, 7, 3, 6]; let s = d.reduce((a, x, i) => a + x * w[i], 0) % 11; if (s === 10) s = 0; return '751010001' + s; })();
    assert.equal((await upd({ kind: 'person', egn: egnOk })).status, 200); assert.equal(tables.partners[0].egn, egnOk); assert.equal(tables.partners[0].kind, 'person');
    assert.equal((await upd({ kind: 'company', eik: '208765853', kindWas: 'person', egnWas: true })).status, 200); assert.equal(tables.partners[0].egn, null); assert.equal(tables.partners[0].eik, '208765853'); ok('a partner can be a person (ЕГН checked) or a company');
    // also check the photo is on the booking lookup
    tables.partners[0].photo = jpg.split(',')[1]; tables.partners[0].photo_at = '1';
  }
}

// ---------- discount codes ----------
{
  const owner = (await cookieHeader((await makeToken(env, 'owner', 'owner')).token, 60)).split(';')[0];
  const get = (mod, cookie) => mod.onRequestGet({ env, request: new Request(ORIGIN + '/api/x', { headers: cookie ? { cookie } : {} }) });
  const adm = (b) => post(oCodes, b, owner);
  assert.equal((await post(oCodes, { code: 'WELCOME10', kind: 'percent', value: 10 })).status, 401); ok('only the owner can manage discount codes');
  assert.equal((await adm({ code: 'a', kind: 'percent', value: 10 })).status, 400);
  assert.equal((await adm({ code: 'BIG', kind: 'percent', value: 95 })).status, 400);
  assert.equal((await adm({ code: 'BIG', kind: 'fixed', value: 99 })).status, 400);
  assert.equal((await adm({ code: 'BAD', kind: 'percent', value: 10, startsOn: '2026-05-02', endsOn: '2026-05-01' })).status, 400);
  assert.equal((await adm({ code: 'welcome 10', kind: 'percent', value: 10, label: 'Door sticker' })).status, 200);
  assert.equal(tables.discount_codes[0].code, 'WELCOME10');
  assert.equal((await adm({ code: 'WELCOME10', kind: 'percent', value: 20 })).status, 409);
  assert.equal((await adm({ code: 'EURO1', kind: 'fixed', value: 1, minBags: 2 })).status, 200); assert.equal(tables.discount_codes.at(-1).value, 100);
  ok('owner can add codes (percent up to 90, fixed euro amounts); duplicates and bad values are refused');

  const today = nowInVarna().date;
  const day = new Date(Date.parse(today + 'T00:00:00Z') + 2 * 864e5).toISOString().slice(0, 10);
  const body = (extra = {}) => ({ partner: 'aurora', name: 'Code Test', email: 'code@example.com', phone: '+359 881234567', agree: true, source: 'google', items: { pack: 0, med: 1, large: 0 }, drop: { date: day, time: '10:00' }, pick: { date: day, time: '12:00' }, ...extra });
  const quote = (code, extra = {}) => post(discountApi, { code, items: { med: 1 }, drop: { date: day, time: '10:00' }, pick: { date: day, time: '12:00' }, ...extra });
  let r = await quote('welcome10'); let j = await r.json();
  assert.equal(r.status, 200); assert.equal(j.discountCents, 50); assert.equal(j.totalCents, 449); assert.equal(j.code, 'WELCOME10');
  ok('the booking page can ask what a code takes off (4.99 - 10% = 4.49), case does not matter');
  assert.equal((await (await quote('NOPE123')).json()).error, 'code_invalid');
  assert.equal((await (await quote('EURO1')).json()).error, 'code_min_bags'); ok('unknown codes and the minimum number of bags are refused');
  j = await (await quote('EURO1', { items: { med: 2 } })).json(); assert.equal(j.discountCents, 100); assert.equal(j.totalCents, 2 * 499 - 100);

  r = await post(checkout, body({ code: 'welcome10' })); assert.equal(r.status, 200);
  let bk = tables.bookings.at(-1);
  assert.equal(bk.total_cents, 449); assert.equal(bk.code, 'WELCOME10'); assert.equal(bk.discount_cents, 50);
  assert.equal(stripeCalls.at(-1)['line_items[0][price_data][unit_amount]'], '449'); assert.equal(stripeCalls.at(-1)['metadata[code]'], 'WELCOME10');
  ok('checkout charges the discounted price and saves the code and the discount');
  r = await post(checkout, body({ code: 'welcome10', total: 1, price: 1 })); assert.equal(tables.bookings.at(-1).total_cents, 449); ok('a price sent by the browser is ignored');
  assert.equal((await post(checkout, body({ code: 'NOPE123' }))).status, 400); ok('checkout refuses an invalid code instead of charging full price');

  // a code can never push a booking under Stripe's 0.50 minimum
  tables.discount_codes.push({ code: 'HUGE', kind: 'fixed', value: 5000, active: true, one_per_email: false });
  j = await (await quote('HUGE', { items: { pack: 1 } })).json(); assert.equal(j.totalCents, 50); ok('a discount never takes a booking below 0.50 euro');

  // limits
  tables.discount_codes.push({ code: 'ONCE', kind: 'percent', value: 50, active: true, max_uses: 1, one_per_email: false });
  assert.equal((await quote('ONCE')).status, 200);
  tables.bookings.push({ id: idc++, ref: 'CO-USE01', code: 'ONCE', status: 'booked', customer_email: 'x@example.com', discount_cents: 200 });
  assert.equal((await (await quote('ONCE')).json()).error, 'code_used_up'); ok('a code with a limit stops working when it is used up');
  tables.bookings.push({ id: idc++, ref: 'CO-USE02', code: 'ONCE2', status: 'cancelled', customer_email: 'x@example.com' });
  tables.discount_codes.push({ code: 'ONCE2', kind: 'percent', value: 50, active: true, max_uses: 1 });
  assert.equal((await quote('ONCE2')).status, 200); ok('cancelled bookings do not use up a code');
  tables.discount_codes.push({ code: 'PERSON', kind: 'percent', value: 10, active: true, one_per_email: true });
  tables.bookings.push({ id: idc++, ref: 'CO-USE03', code: 'PERSON', status: 'stored', customer_email: 'code@example.com' });
  assert.equal((await post(checkout, body({ code: 'PERSON' }))).status, 400); assert.equal((await post(checkout, body({ code: 'PERSON', email: 'other@example.com' }))).status, 200); ok('one use per email is enforced at checkout');
  tables.discount_codes.push({ code: 'FUTURE', kind: 'percent', value: 10, active: true, starts_on: '2999-01-01' }, { code: 'PAST', kind: 'percent', value: 10, active: true, ends_on: '2000-01-01' });
  assert.equal((await (await quote('FUTURE')).json()).error, 'code_expired'); assert.equal((await (await quote('PAST')).json()).error, 'code_expired'); ok('codes outside their dates are refused');

  assert.equal((await adm({ code: 'WELCOME10', action: 'toggle', active: false })).status, 200);
  assert.equal((await (await quote('WELCOME10')).json()).error, 'code_invalid'); ok('a switched-off code stops working');
  await adm({ code: 'WELCOME10', action: 'toggle', active: true });

  // admin list with usage
  tables.bookings.push({ id: idc++, ref: 'CO-USE04', code: 'WELCOME10', status: 'returned', customer_email: 'y@example.com', discount_cents: 50 });
  j = await (await get(oCodes, owner)).json(); const w = j.codes.find((c) => c.code === 'WELCOME10');
  assert.equal(w.uses, 1); assert.equal(w.givenCents, 50); assert.equal(w.label, 'Door sticker'); ok('owner list shows each code with its uses and the discount given');
  assert.equal((await adm({ code: 'EURO1', action: 'delete' })).status, 200); assert.ok(!tables.discount_codes.some((c) => c.code === 'EURO1')); ok('owner can delete a code');

  // late fee is based on the full price
  const lb = { id: idc++, ref: 'CO-LATE9', partner_id: 'aurora', customer_name: 'Late', customer_email: 'late@example.com', status: 'stored', total_cents: 449, discount_cents: 50, payment_intent: 'pi_l' };
  tables.bookings.push(lb);
  j = await (await post(oLate, { ref: 'CO-LATE9' }, owner)).json(); assert.equal(j.preview.feeCents, 499 * 3); ok('the late fee is 3x the full price, not the discounted one');
}

// ---------- pickup check and staff access ----------
{
  const today = nowInVarna().date, photo = 'data:image/jpeg;base64,' + 'A'.repeat(200);
  const shop = { id: 'pickshop', name: 'Pick Shop', email: 'pick@example.com', active: true, contact: 'Никола Петров' }, other = { id: 'othershop', name: 'Other', email: 'other@example.com', active: true };
  tables.partners.push(shop, other);
  const cookie = async (role, id) => cookieHeader((await makeToken(env, role, id)).token, 100).split(';')[0];
  const nik = await cookie('partner', 'pickshop'), oth = await cookie('partner', 'othershop');
  const mk = (ref, x = {}) => { const b = { id: idc++, ref, partner_id: 'pickshop', customer_name: 'Sophie Laurent', customer_email: 's@example.com', customer_phone: '1', drop_date: today, drop_time: '09:00', pick_date: today, pick_time: '15:00', n_pack: 1, n_med: 0, n_large: 0, total_cents: 500, status: 'stored', tags: ['101'], photo_data: photo, payment_intent: 'pi_' + ref, pin_fails: 0, created_at: new Date().toISOString(), ...x }; tables.bookings.push(b); return b; };
  const act = async (c, body) => { const r = await post(pAction, body, c); return { code: r.status, ...(await r.json()) }; };
  const list = async (c) => (await pBookings.onRequestGet({ env, request: new Request(ORIGIN + '/api/partner/bookings', { headers: { cookie: c } }) })).json();

  const N = mk('CO-PCKA2', { status: 'booked', tags: [] }); outbox.length = 0;
  let r = await act(nik, { ref: N.ref, action: 'checkin', tags: ['101'], photo });
  const pin = await pickupPin(env, N.ref), k = await bookToken(env, N.ref);
  assert.match(pin, /^\d{4}$/); assert.equal(N.stored_by, 'Никола'); assert.equal(r.by, 'Никола');
  assert.ok(outbox.at(-1).html.includes(pin) && outbox.at(-1).text.includes(pin)); ok('bags received: the customer gets a pickup PIN and the booking records who accepted');
  assert.ok(!JSON.stringify(r).includes(pin) && !JSON.stringify(await list(nik)).includes(pin) && !JSON.stringify(await list(nik)).includes(k)); ok('the partner is never sent the PIN or the QR secret');
  let c = await (await bookingApi.onRequestGet({ env, request: new Request(`${ORIGIN}/api/booking?ref=${N.ref}&k=${k}`) })).json(); assert.equal(c.pin, pin); ok('the customer sees the PIN on their booking page while the bags are stored');

  r = await act(nik, { ref: N.ref, action: 'return' }); assert.equal(r.code, 403); assert.equal(r.error, 'proof_needed'); assert.equal(N.status, 'stored'); ok('bags cannot be returned without a code');
  r = await act(nik, { ref: N.ref, action: 'return', proof: { k: 'x'.repeat(24) } }); assert.equal(r.error, 'wrong_qr'); r = await act(nik, { ref: N.ref, action: 'verify', proof: { k: await bookToken(env, 'CO-ZZZZ9') } }); assert.equal(r.error, 'wrong_qr'); assert.equal(N.status, 'stored'); ok('a QR code of another booking is refused');
  assert.equal((await act(oth, { ref: N.ref, action: 'verify', proof: { k } })).code, 404); assert.equal((await act(oth, { ref: N.ref, action: 'fullname' })).code, 404); ok('another partner cannot check the code or see the name');
  r = await act(nik, { ref: N.ref, action: 'verify', proof: { k } }); assert.equal(r.how, 'qr'); assert.equal(N.status, 'stored');
  r = await act(nik, { ref: N.ref, action: 'return', proof: { k } }); assert.equal(r.code, 200); assert.equal(N.status, 'returned'); assert.equal(N.return_proof, 'qr'); assert.equal(N.returned_by, 'Никола'); ok('the right QR code unlocks the bags and is recorded');

  const P = mk('CO-PCKB3'), good = await pickupPin(env, P.ref), bad = good === '0000' ? '1111' : '0000';
  for (let i = 0; i < 4; i++) assert.equal((await act(nik, { ref: P.ref, action: 'verify', proof: { pin: bad } })).error, 'wrong_pin');
  assert.equal((await act(nik, { ref: P.ref, action: 'verify', proof: { pin: bad } })).error, 'pin_locked');
  assert.equal((await act(nik, { ref: P.ref, action: 'return', proof: { pin: good } })).error, 'pin_locked'); assert.equal(P.status, 'stored'); ok('after 5 wrong PINs the PIN is locked, even the right one');
  const Q = mk('CO-PCKC4', { pin_fails: 3 }); r = await act(nik, { ref: Q.ref, action: 'verify', proof: { pin: await pickupPin(env, Q.ref) } }); assert.equal(r.how, 'pin'); assert.equal(Q.pin_fails, 0);
  r = await act(nik, { ref: Q.ref, action: 'return', proof: { pin: await pickupPin(env, Q.ref) } }); assert.equal(Q.return_proof, 'pin'); ok('the right PIN unlocks the bags');
  outbox.length = 0; r = await act(nik, { ref: P.ref, action: 'fullname' }); assert.equal(r.fullName, 'Sophie Laurent');
  r = await act(nik, { ref: P.ref, action: 'return', proof: { id: true } }); assert.equal(P.return_proof, 'id');
  const note = outbox.find((m) => /without a code/.test(m.subject)); assert.ok(note && JSON.stringify(note.to).toLowerCase().includes('owner@example.com') && note.text.includes('Никола') && !note.text.includes('Laurent')); ok('returned on photo ID: allowed, recorded, and the owner is told');
  const L = mk('CO-PCKD5'); delete L.pin_fails; assert.equal((await act(nik, { ref: L.ref, action: 'return' })).code, 200); ok('before the database script is run, hand-back works as before');

  // staff
  const st = async (cc, body) => { const x = await post(pStaff, body, cc); return { code: x.status, ...(await x.json()) }; };
  assert.equal((await post(pStaff, { op: 'add', name: 'Ivan' })).status, 401); assert.equal((await st(nik, { op: 'add', name: 'x' })).error, 'bad_name');
  const inv = await st(nik, { op: 'add', name: '  Иван   Иванов ' }); assert.equal(inv.name, 'Иван Иванов'); assert.match(inv.qr, /^data:image\/png;base64,/);
  const tok = inv.link.split('#staff=')[1]; assert.match(tok, /^[\w-]{24}$/); assert.ok(!JSON.stringify(tables.partner_staff).includes(tok)); ok('partner adds staff: one-time link, stored only as a hash');
  const join = (b) => post(staffJoin, b);
  r = await (await join({ token: tok, peek: true })).json(); assert.equal(r.partner.name, 'Pick Shop'); assert.equal(tables.partner_staff[0].joined_at, undefined);
  const jr = await join({ token: tok }); assert.equal(jr.status, 200); const ivan = cookieOf(jr);
  assert.equal((await join({ token: tok })).status, 404); assert.equal((await join({ token: 'A'.repeat(24) })).status, 404); ok('the link signs in one phone, once');
  const me2 = await getMe(ivan), mj = await me2.json(); assert.equal(mj.role, 'partner'); assert.equal(mj.staff.name, 'Иван Иванов'); assert.ok(cookieOf(me2)); ok('staff stay signed in (the login is renewed on each visit)');
  const S = mk('CO-PCKE6', { status: 'booked', tags: [] }), sl = await list(ivan);
  assert.ok(sl.bookings.some((x) => x.ref === S.ref)); assert.equal(sl.team, null); assert.deepEqual(sl.payouts, []); assert.ok(sl.bookings.every((x) => !x.totalCents)); assert.equal(sl.staff.name, 'Иван Иванов'); ok('staff see the bookings but no money and no staff list');
  assert.equal((await act(ivan, { ref: S.ref, action: 'checkin', tags: ['102'], photo })).code, 200); assert.equal(S.stored_by, 'Иван Иванов');
  assert.equal((await act(ivan, { ref: S.ref, action: 'return', proof: { k: await bookToken(env, S.ref) } })).code, 200); assert.equal(S.returned_by, 'Иван Иванов'); ok('staff accept and return bags, recorded under their name');
  const X = mk('CO-PCKF7', { partner_id: 'othershop' }); assert.equal((await act(ivan, { ref: X.ref, action: 'return', proof: { id: true } })).code, 404); ok('staff cannot touch another place');
  assert.equal((await post(pPause, { paused: true }, ivan)).status, 401); assert.equal((await post(pOff, { op: 'add', from: today, to: today }, ivan)).status, 401); assert.equal((await st(ivan, { op: 'add', name: 'Eve' })).code, 403);
  assert.equal((await statementApi.onRequestGet({ env, request: new Request(ORIGIN + '/x?month=2026-11', { headers: { cookie: ivan } }) })).status, 401);
  assert.equal((await oSummary.onRequestGet({ env, request: new Request(ORIGIN + '/x', { headers: { cookie: ivan } }) })).status, 401); ok('staff cannot pause, set days off, add staff, download statements or open admin');
  const team = (await list(nik)).team; assert.equal(team.length, 1); assert.equal(team[0].joined, true); assert.ok(!JSON.stringify(team).includes('hash'));
  assert.equal((await st(oth, { op: 'remove', id: team[0].id })).code, 404); assert.equal((await st(nik, { op: 'remove', id: team[0].id })).code, 200);
  assert.equal((await act(ivan, { ref: S.ref, action: 'refuse' })).code, 401); assert.equal((await (await getMe(ivan)).json()).role, null); ok('removing staff cuts their phone off at once; another partner cannot remove them');
  const old = await st(nik, { op: 'add', name: 'Late' }); tables.partner_staff.at(-1).invite_expires = new Date(Date.now() - 1000).toISOString(); assert.equal((await join({ token: old.link.split('#staff=')[1] })).status, 404); ok('an expired link does not work');
  const g = await st(nik, { op: 'add', name: 'Gina' }); const gina = cookieOf(await join({ token: g.link.split('#staff=')[1] })); shop.active = false;
  assert.equal((await act(gina, { ref: S.ref, action: 'refuse' })).code, 401); assert.equal((await act(nik, { ref: S.ref, action: 'refuse' })).code, 401); shop.active = true; ok('switching a partner off stops the partner and all their staff at once');
}

{
  // ---------- change booking ----------
  const change = await import('../functions/api/change.js'); const { bookToken: bt } = await import('../functions/_shared/booktoken.js');
  const { nowInVarna } = await import('../functions/_shared/pricing.js'); const { refundPayment } = await import('../functions/_shared/stripe.js');
  const day = (n) => new Date(Date.now() + n * 864e5).toISOString().slice(0, 10), W = [0, 1, 2, 3, 4, 5, 6].map(() => ['08:00', '20:00']);
  tables.partners.push({ id: 'chg', name: 'Change Shop', address: 'Street 1', email: 'chg@example.com', active: true, paused: false, cap: 5, hours: W, off_ranges: [{ from: day(9), to: day(9) }] });
  let n = 0;
  const mk = (x = {}) => { const b = { id: 'c' + ++n, ref: 'CO-CHG' + String(10 + n), partner_id: 'chg', customer_name: 'Ann Lee', customer_email: 'ann@example.com', customer_phone: '+359 1', drop_date: day(3), drop_time: '10:00', pick_date: day(3), pick_time: '12:00', n_pack: 1, n_med: 0, n_large: 0, total_cents: 399, status: 'booked', payment_intent: 'pi_A' + n, created_at: new Date().toISOString(), ...x }; tables.bookings.push(b); return b; };
  const call = async (b, x, k) => { const r = await post(change, { ref: b.ref, k: k ?? await bt(env, b.ref), date: b.drop_date, drop: b.drop_time, pick: b.pick_time, items: { pack: b.n_pack, med: b.n_med, large: b.n_large }, ...x }); return { s: r.status, ...(await r.json()) }; };
  const hook = async (obj, type = 'checkout.session.completed') => { const raw = JSON.stringify({ type, data: { object: obj } }); const t = Math.floor(Date.now() / 1000); const { hmacBytes, toHex } = await import('../functions/_shared/util.js'); const sig = toHex(await hmacBytes(env.STRIPE_WEBHOOK_SECRET, `${t}.${raw}`)); const { onRequestPost } = await import('../functions/api/stripe-webhook.js'); return onRequestPost({ env, request: new Request(ORIGIN + '/api/stripe-webhook', { method: 'POST', headers: { 'stripe-signature': `t=${t},v1=${sig}` }, body: raw }) }); };
  const paidSession = (pi) => { const c = stripeCalls.at(-1); return { id: 'cs_x_' + pi, payment_status: 'paid', currency: 'eur', amount_total: +c['line_items[0][price_data][unit_amount]'], payment_intent: pi, metadata: Object.fromEntries(Object.entries(c).filter(([k]) => /^metadata\[/.test(k)).map(([k, v]) => [k.slice(9, -1), v])) }; };

  let b = mk(), q;
  assert.equal((await call(b, { quote: true, pick: '13:00' }, 'bad')).s, 404);
  assert.equal((await call(b, { quote: true })).error, 'no_change');
  q = await call(b, { quote: true, date: day(4), pick: '13:00' }); assert.deepEqual([q.total, q.diff], [399, 0]); assert.equal(b.pick_time, '12:00');
  outbox.length = 0; refunds.length = 0; q = await call(b, { diff: 0, date: day(4), pick: '13:00' });
  assert.ok(q.saved); assert.deepEqual([b.drop_date, b.pick_date, b.pick_time, b.total_cents], [day(4), day(4), '13:00', 399]); assert.equal(refunds.length, 0);
  assert.deepEqual(outbox.map((m) => [m.to].flat()[0]), ['ann@example.com', 'chg@example.com', env.OWNER_EMAIL]);
  ok('changing the day at the same price saves at once and tells the customer, the partner and the owner');

  const c0 = stripeCalls.length; q = await call(b, { diff: 499, items: { pack: 1, med: 1, large: 0 } });
  assert.match(q.url, /stripe/); assert.equal(stripeCalls.length, c0 + 1); assert.equal(b.n_med, 0); assert.equal(stripeCalls.at(-1)['line_items[0][price_data][unit_amount]'], '499');
  assert.match(stripeCalls.at(-1).success_url, /\?changed=CO-CHG\d+&k=.+&t=898$/);
  const ses = paidSession('pi_X1'); await hook({ ...ses, payment_status: 'unpaid' }); assert.equal(b.n_med, 0);
  outbox.length = 0; await hook(ses); assert.deepEqual([b.n_med, b.total_cents, b.payment_intent], [1, 898, 'pi_A1:399,pi_X1:499']); assert.equal(outbox.length, 3);
  await hook(ses); assert.equal(outbox.length, 3); assert.equal(refunds.length, 0); assert.equal(b.total_cents, 898);
  ok('adding a bag asks for only the difference, and is saved once, after Stripe says it is paid');

  q = await call(b, { diff: -399, items: { pack: 0, med: 1, large: 0 } });
  assert.ok(q.saved); assert.equal(refunds.length, 1); assert.deepEqual([refunds[0].payment_intent, refunds[0].amount], ['pi_X1', '399']); assert.equal(b.payment_intent, 'pi_A1:399,pi_X1:100'); assert.equal(b.total_cents, 499);
  ok('removing a bag refunds only the difference');
  assert.equal((await call(b, { diff: 5, items: { pack: 3, med: 0, large: 0 } })).error, 'price_changed'); ok('a change is refused when the customer saw another price');
  await post(cancelApi, { ref: b.ref, k: await bt(env, b.ref) }); assert.equal(b.status, 'cancelled');
  assert.deepEqual(refunds.slice(1).map((x) => [x.payment_intent, x.amount]), [['pi_A1', undefined], ['pi_X1', undefined]]); assert.notEqual(refunds[1].key, refunds[2].key);
  ok('cancelling a changed booking refunds what is left on every payment');

  b = mk(); await call(b, { diff: 100, pick: '15:00' }); const s2 = paidSession('pi_X2'); b.status = 'cancelled'; refunds.length = 0; outbox.length = 0; await hook(s2);
  assert.deepEqual(refunds.map((x) => [x.payment_intent, x.key]), [['pi_X2', 'change-undo-pi_X2']]); assert.match(outbox[0].subject, /could not change/); assert.equal(b.pick_time, '12:00');
  b = mk({ drop_date: day(5), pick_date: day(5) }); await call(b, { diff: 4 * 399, items: { pack: 5, med: 0, large: 0 } }); const s3 = paidSession('pi_X3'); mk({ drop_date: day(5), pick_date: day(5) }); refunds.length = 0; await hook(s3);
  assert.equal(refunds.length, 1); assert.equal(b.n_pack, 1); ok('an extra payment goes back if the booking was cancelled or the place filled up meanwhile');

  b = mk({ drop_date: day(6), pick_date: day(6), n_pack: 2, total_cents: 798 }); refundFails = true; q = await call(b, { diff: -399, items: { pack: 1, med: 0, large: 0 } }); refundFails = false;
  assert.equal(q.s, 502); assert.deepEqual([b.n_pack, b.total_cents, b.payment_intent], [2, 798, 'pi_A' + n]); ok('if the refund fails the booking stays exactly as it was');
  for (const [x, e] of [[{ items: { pack: 6, med: 0, large: 0 } }, 'full'], [{ pick: '19:45' }, 'closed'], [{ date: day(9) }, 'closed'], [{ pick: '09:00' }, 'bad_time'], [{ items: { pack: 0, med: 0, large: 0 } }, 'no_bags'], [{ items: { pack: -1, med: 3, large: 0 } }, 'bad_items'], [{ date: day(90) }, 'bad_date'], [{ date: '2020-01-01' }, 'bad_date']]) assert.equal((await call(b, { quote: true, ...x })).error, e);
  assert.equal((await call(b, { quote: true, items: { pack: 5, med: 0, large: 0 } })).ok, true); ok('a change follows the same rules as a booking: hours, days off, free spaces, dates (its own bags do not count twice)');

  b = mk({ drop_date: day(7), pick_date: day(7), n_pack: 2, total_cents: 698, discount_cents: 100, code: 'EURO1' });
  q = await call(b, { quote: true, items: { pack: 1, med: 0, large: 0 } }); assert.equal(q.total, 349); q = await call(b, { quote: true, items: { pack: 4, med: 0, large: 0 } }); assert.equal(q.total, 4 * 399 - 100); ok('a discount stays after a change but never grows');

  const RealDate = Date, noon = RealDate.parse(day(1) + 'T10:00:00Z'); // the clock stands still at noon in Varna (13:00 in summer)
  globalThis.Date = class extends RealDate { constructor(...a) { a.length ? super(...a) : super(noon); } static now() { return noon; } };
  const now = nowInVarna(), hhmm = (m) => `${String(Math.floor(m / 60)).padStart(2, '0')}:${String(m % 60).padStart(2, '0')}`, { planChange, changeMode } = await import('../functions/_shared/change.js');
  {
    const d = Math.ceil((now.minutes + 20) / 15) * 15; tables.partners.at(-1).hours = [0, 1, 2, 3, 4, 5, 6].map(() => ['00:00', '24:00']);
    b = mk({ drop_date: now.date, pick_date: now.date, drop_time: hhmm(d), pick_time: hhmm(d + 60) }); const W2 = (x) => planChange(env, b, { date: b.drop_date, drop: b.drop_time, pick: b.pick_time, items: { pack: 1, med: 0, large: 0 }, ...x }).then((p) => p.diff, (e) => e.code);
    assert.equal(changeMode(b), 'late'); assert.equal(await W2({ pick: hhmm(d + 90) }), 0); assert.equal(await W2({ items: { pack: 2, med: 0, large: 0 } }), 399);
    assert.equal(await W2({ drop: hhmm(d + 30) }), 'late_limits'); assert.equal(await W2({ date: day(3) }), 'late_limits'); assert.equal(await W2({ items: { pack: 0, med: 1, large: 0 } }), 'late_limits');
    globalThis.Date = RealDate; ok('in the last 2 hours only a new pick-up time or more bags are possible');
  }
  assert.equal(changeMode({ ...b, status: 'stored' }), ''); assert.equal(changeMode({ ...b, status: 'booked', drop_date: '2020-01-01' }), ''); ok('a stored or past booking cannot be changed');
}
{
  const { build } = await import('../tools/build-langs.mjs'); const fs = await import('node:fs'); const root = new URL('../', import.meta.url);
  const { out, missing } = build(); assert.equal(Object.keys(out).length, 20); assert.deepEqual(missing, []);
  for (const f in out) assert.ok(fs.existsSync(new URL(f, root)) && fs.readFileSync(new URL(f, root), 'utf8') === out[f], f + ' is out of date: run node tools/build-langs.mjs');
  ok('the 20 language pages match index.html and i18n');
}
console.log(`\n${passed} checks passed`);
