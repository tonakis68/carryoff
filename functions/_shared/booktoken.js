// A booking link proves itself with a signed token, so nobody can read a booking by guessing a reference.
import { hmacBytes, toB64u } from './util.js';
// Four digits only the customer gets, in the "Your bags are stored" email and on their booking page.
export async function pickupPin(env, ref) {
  const h = await hmacBytes(env.SESSION_SECRET, 'pickup-pin:' + ref);
  return String((((h[0] << 24) >>> 0) + (h[1] << 16) + (h[2] << 8) + h[3]) % 10000).padStart(4, '0');
}
export async function bookToken(env, ref) {
  return toB64u(await hmacBytes(env.SESSION_SECRET, 'booking:' + ref)).slice(0, 24);
}
