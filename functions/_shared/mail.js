// ALL email leaves CarryOff through sendMail() in this file.
// To switch provider later (for example Brevo), change only the fetch() below.
import { db, eq } from './db.js';
import { esc } from './util.js';

const RESEND_DAILY_LIMIT = 100;   // Resend free plan
const WARN_AT = 80;               // warn the owner at this many emails in one UTC day
const RESEND_MONTHLY_LIMIT = 3000; // Resend free plan
const MONTH_WARN_AT = 2400;       // warn the owner once a month at this many emails (80%)

const FROM = (env) => env.MAIL_FROM || 'CarryOff <no-reply@carryoff.eu>';
const REPLY_TO = (env) => env.MAIL_REPLY_TO || 'hello@carryoff.eu';

async function sentToday(env) {
  const start = new Date();
  start.setUTCHours(0, 0, 0, 0);
  const rows = await db.select(env, 'email_log', {
    filters: { status: eq('sent'), created_at: `gte.${start.toISOString()}` },
    select: 'id,kind',
  });
  return rows;
}

async function log(env, to, kind, status, error) {
  try {
    await db.insert(env, 'email_log', { to_email: to, kind, status, error: error ? String(error).slice(0, 500) : null });
  } catch (e) {
    console.error('email_log write failed', e && e.message);
  }
}

async function resend(env, { to, subject, html, text, attachments }) {
  const res = await fetch('https://api.resend.com/emails', {
    method: 'POST',
    headers: { authorization: `Bearer ${env.RESEND_API_KEY}`, 'content-type': 'application/json' },
    body: JSON.stringify({ from: FROM(env), to: [to], reply_to: REPLY_TO(env), subject, html, text, ...(attachments && attachments.length ? { attachments } : {}) }),
  });
  if (!res.ok) throw new Error(`resend ${res.status} ${(await res.text().catch(() => '')).slice(0, 300)}`);
}

// Returns true if sent, false if not. Never throws: a failed email must not break a booking or a login.
// Resend wants attachments as base64 text.
export function b64Bytes(bytes) {
  let bin = '';
  for (let i = 0; i < bytes.length; i += 0x8000) bin += String.fromCharCode.apply(null, bytes.subarray(i, i + 0x8000));
  return btoa(bin);
}

export async function sendMail(env, { to, subject, html, text, kind, attachments }) {
  try {
    const rows = await sentToday(env);
    if (rows.length >= RESEND_DAILY_LIMIT - 1) {
      await log(env, to, kind, 'blocked', 'daily limit reached');
      return false;
    }
    await resend(env, { to, subject, html, text, attachments });
    await log(env, to, kind, 'sent');
    // Monthly check, once a day (on the first email of the UTC day): warn once per month at 80% of the free plan.
    if (rows.length === 0 && env.OWNER_EMAIL && kind !== 'monthly_warning' && kind !== 'limit_warning') {
      try {
        const m0 = new Date(); m0.setUTCDate(1); m0.setUTCHours(0, 0, 0, 0);
        const since = { status: eq('sent'), created_at: `gte.${m0.toISOString()}` };
        const n = await db.count(env, 'email_log', since);
        const warned = await db.select(env, 'email_log', { filters: { ...since, kind: eq('monthly_warning') }, select: 'id', limit: 1 });
        if (n >= MONTH_WARN_AT && !warned.length) {
          await resend(env, {
            to: env.OWNER_EMAIL,
            subject: `CarryOff: ${n} of ${RESEND_MONTHLY_LIMIT} monthly emails used`,
            text: `CarryOff has sent ${n} emails this month. The free Resend plan stops at ${RESEND_MONTHLY_LIMIT} per month. Upgrade to Pro ($20 a month, 50,000 emails, no daily limit) at resend.com before then.`,
            html: `<p>CarryOff has sent <b>${n}</b> emails this month. The free Resend plan stops at <b>${RESEND_MONTHLY_LIMIT}</b> per month.</p><p>Upgrade to Pro ($20 a month, 50,000 emails, no daily limit) at resend.com before then.</p>`,
          });
          await log(env, env.OWNER_EMAIL, 'monthly_warning', 'sent');
        }
      } catch (e) {
        console.error('monthly warning failed', e && e.message);
      }
    }
    // One warning per day when we get close to the free-plan limit.
    if (rows.length + 1 >= WARN_AT && env.OWNER_EMAIL && !rows.some((r) => r.kind === 'limit_warning') && kind !== 'limit_warning') {
      const n = rows.length + 1;
      try {
        await resend(env, {
          to: env.OWNER_EMAIL,
          subject: `CarryOff: ${n} of ${RESEND_DAILY_LIMIT} daily emails used`,
          text: `CarryOff has sent ${n} emails today. The free Resend plan stops at ${RESEND_DAILY_LIMIT} per day. If this keeps happening, move to a paid plan.`,
          html: `<p>CarryOff has sent <b>${n}</b> emails today. The free Resend plan stops at <b>${RESEND_DAILY_LIMIT}</b> per day.</p><p>If this keeps happening, move to a paid plan.</p>`,
        });
        await log(env, env.OWNER_EMAIL, 'limit_warning', 'sent');
      } catch (e) {
        await log(env, env.OWNER_EMAIL, 'limit_warning', 'failed', e.message);
      }
    }
    return true;
  } catch (e) {
    console.error('sendMail failed', kind, e && e.message);
    await log(env, to, kind, 'failed', e && e.message);
    return false;
  }
}

// ---------- Templates (plain, mobile-friendly, English; translations come later) ----------
const wrap = (title, body) =>
  `<!doctype html><html><body style="margin:0;background:#f4f6fb;font-family:Arial,Helvetica,sans-serif;color:#0f1b3d">` +
  `<div style="max-width:520px;margin:0 auto;padding:24px">` +
  `<div style="background:#fff;border-radius:12px;padding:24px"><img src="https://carryoff.eu/icons/email-logo.png" width="200" height="50" alt="CarryOff" style="display:block;border:0;width:200px;height:auto;margin:0 0 20px"><h1 style="font-size:20px;margin:0 0 12px">${esc(title)}</h1>${body}</div>` +
  `<p style="font-size:12px;color:#5b6784">© ${new Date().getFullYear()} CarryOff. All rights reserved. · Varna, Bulgaria</p></div></body></html>`;

// First name only, tidied; empty when we have none, so emails still read well.
const DAYBG = ['Нд', 'Пн', 'Вт', 'Ср', 'Чт', 'Пт', 'Сб'];
const hoursLines = (h) => [1, 2, 3, 4, 5, 6, 0].filter((d) => h[d]).map((d) => `${DAYBG[d]} ${h[d][0]}–${h[d][1]}${h[d][2] ? ` (почивка ${h[d][2]}–${h[d][3]})` : ''}`);
const first = (n) => String(n || '').trim().split(/\s+/)[0].slice(0, 40);
const hi = (n) => (first(n) ? `Hi ${esc(first(n))},` : 'Hello,');
const hiText = (n) => (first(n) ? `Hi ${first(n)},` : 'Hello,');

export const tpl = {
  loginCode: (code) => ({
    kind: 'login_code',
    subject: `Вашият код за вход в CarryOff: ${code}`,
    text: `Вашият код за вход в CarryOff е ${code}. Валиден е 10 минути. Ако не сте го поискали, игнорирайте този имейл.`,
    html: wrap('Вашият код за вход', `<p style="font-size:32px;letter-spacing:6px;font-weight:700;margin:8px 0">${esc(code)}</p><p>Кодът е валиден 10 минути. Ако не сте го поискали, игнорирайте този имейл.</p>`),
  }),
  applicationNotice: (a) => ({
    kind: 'application_notice',
    subject: `Ново заявление за партньор: ${a.venue || a.name}`,
    text: `Референция ${a.ref}\n${a.venue ? 'Обект: ' + a.venue + '\n' : ''}${a.heard ? 'Откъде научи за нас: ' + a.heard + '\n' : ''}${a.contacted ? 'Контактувани от CarryOff преди: ' + (a.contacted === 'yes' ? 'да' : 'не') + '\n' : ''}${a.name || a.venue} (${a.type || '-'}), ЕИК ${a.eik || '-'}\n${a.address}\nСедалище: ${a.reg_address || '-'}\nПредставлява: ${a.rep_name || 'лицето за контакт'}${a.rep_position ? ', ' + a.rep_position : ''}\nДДС регистрация: ${a.vat === 'yes' ? 'да' : a.vat === 'no' ? 'не' : '-'}\nКонтакт: ${a.contact}, ${a.phone}, ${a.email}\nКапацитет: ${a.cap_pack} раници, ${a.cap_med} ръчен багаж, ${a.cap_large} големи куфара\n${a.hours ? 'Работно време:\n' + hoursLines(a.hours).join('\n') : `Работно време: ${a.opens}-${a.closes}${a.bfrom ? `, обедна почивка ${a.bfrom}-${a.bto}` : ''}`}`,
    html: wrap('Ново заявление за партньор',
      `<p>${a.venue ? 'Обект: <b>' + esc(a.venue) + '</b><br>' : ''}${a.heard ? 'Откъде научи за нас: ' + esc(a.heard) + '<br>' : ''}${a.contacted ? 'Контактувани от CarryOff преди: ' + (a.contacted === 'yes' ? 'да' : 'не') + '<br>' : ''}<b>${esc(a.name || a.venue)}</b> (${esc(a.type || '-')})<br>ЕИК: ${esc(a.eik || '-')}<br>${esc(a.address)}<br>Седалище: ${esc(a.reg_address || '-')}<br>Представлява: ${esc(a.rep_name || 'лицето за контакт')}${a.rep_position ? ', ' + esc(a.rep_position) : ''}<br>ДДС регистрация: ${a.vat === 'yes' ? 'да' : a.vat === 'no' ? 'не' : '-'}</p><p>Контакт: ${esc(a.contact)}<br>${esc(a.phone)}<br>${esc(a.email)}</p>` +
      `<p>Капацитет: ${a.cap_pack} раници, ${a.cap_med} ръчен багаж, ${a.cap_large} големи куфара<br>${a.hours ? 'Работно време:<br>' + hoursLines(a.hours).map(esc).join('<br>') : `Работно време: ${esc(a.opens)}–${esc(a.closes)}${a.bfrom ? `<br>Обедна почивка: ${esc(a.bfrom)}–${esc(a.bto)}` : ''}`}</p><p>Референция: <b>${esc(a.ref)}</b></p>`),
  }),
  // Sent when the owner adds a partner: how to log in and what to do. Bulgarian only.
  partnerWelcome: (b) => {
    const nm = first(b.contact);
    return {
      kind: 'partner_welcome',
      subject: `Добре дошли в CarryOff, ${b.name}`,
      text: `Здравейте${nm ? ', ' + nm : ''}!\n\nБлагодарим ви, че се присъединихте към CarryOff, и че приемате пътници в ${b.name}. Радваме се да работим заедно.\n\n` +
        `Как работи:\n1. Отворете ${b.origin} на телефона и изберете „За партньори“.\n2. Въведете този имейл. Изпращаме ви 6-цифрен код. Останете влезли в телефона.\n3. Когато клиент дойде, натиснете „Сканирай QR кода“ и го насочете към кода му (или въведете кода на резервацията). Проверете чантите, запишете номер на етикет за всяка чанта, направете снимка и натиснете „Багажът е приет“.\n4. При връщане сканирайте QR кода отново (или въведете ПИН кода на клиента), проверете документа за самоличност и етикетите и натиснете „Багажът е върнат“.\n5. Имате служители? В таблото натиснете „Добави служител“. Те сканират един код и приемат багаж от своя телефон.\n\nВижте как става (1 минута): ${b.origin}/#video-dropoff\n\n` +
        `Искате първо да го пробвате? Отворете демото с примерни резервации: ${b.origin}/#demo (нищо не се записва и не се изпращат имейли).\n\n` +
        `Важно: добавете no-reply@carryoff.eu към контактите си. Ако някое наше писмо попадне в „Спам“, отворете го и натиснете „Не е спам“. Така кодът за вход и известията винаги ще стигат до вас.\n\n` +
        `Получавате 0,50 € за всяка съхранена чанта, с плащане веднъж месечно по банков път. Въпроси: hello@carryoff.eu`,
      html: wrap('Добре дошли в CarryOff',
        `<p>${nm ? `Здравейте, ${esc(nm)}!` : 'Здравейте!'}<br>Благодарим ви, че се присъединихте към CarryOff. Радваме се, че <b>${esc(b.name)}</b> е наш партньор за съхранение, и че ще работим заедно.</p>` +
        `<p><b>Как работи</b></p><ol style="padding-left:20px;margin:0 0 12px"><li>Отворете <a href="${esc(b.origin)}">${esc(b.origin.replace('https://', ''))}</a> на телефона и изберете <b>За партньори</b>.</li><li>Въведете този имейл. Изпращаме ви 6-цифрен код. Останете влезли в телефона.</li><li>Когато клиент дойде, натиснете „Сканирай QR кода“ и го насочете към кода му (или въведете кода на резервацията). Проверете чантите, запишете номер на етикет за всяка чанта, направете снимка и натиснете <b>Багажът е приет</b>.</li><li>При връщане сканирайте QR кода отново (или въведете ПИН кода на клиента), проверете документа за самоличност и етикетите и натиснете <b>Багажът е върнат</b>.</li><li>Имате служители? В таблото натиснете <b>Добави служител</b>. Те сканират един код и приемат багаж от своя телефон.</li></ol>` +
        `<p style="margin:0 0 14px"><a href="${esc(b.origin)}/#video-dropoff" style="display:inline-block;background:#1d4ed8;color:#fff;text-decoration:none;padding:10px 16px;border-radius:8px;font-weight:700">▶ Вижте как става (1 минута)</a></p>` +
        `<p>Искате първо да го пробвате? <a href="${esc(b.origin)}/#demo">Отворете демото</a> с примерни резервации. Нищо не се записва и не се изпращат имейли.</p>` +
        `<p><b>Важно:</b> добавете <b>no-reply@carryoff.eu</b> към контактите си. Ако някое наше писмо попадне в „Спам“, отворете го и натиснете „Не е спам“. Така кодът за вход и известията винаги ще стигат до вас.</p>` +
        `<p>Получавате <b>0,50 €</b> за всяка съхранена чанта, с плащане веднъж месечно по банков път. Въпроси: hello@carryoff.eu</p>`),
    };
  },
  // Sent when the owner marks a month as paid. The PDF statement is attached. Bulgarian only.
  partnerPayout: (b) => {
    const nm = first(b.contact);
    return {
      kind: 'partner_payout',
      subject: `CarryOff: изплащане за ${b.monthLabel}`,
      text: `Здравейте${nm ? ', ' + nm : ''}!\n\nИзпратихме плащане от ${b.amount} за ${b.monthLabel} (${b.bags === 1 ? '1 чанта' : b.bags + ' чанти'}) за ${b.name}. Парите са по банков път и може да отнеме до един работен ден да се появят по сметката ви.\n\nВ прикачения PDF е отчетът за месеца. Същият отчет можете да изтеглите и от „За партньори“, раздел „Приходи“.\n\nВъпроси: hello@carryoff.eu`,
      html: wrap('Изплащане за ' + b.monthLabel,
        `<p>${nm ? `Здравейте, ${esc(nm)}!` : 'Здравейте!'}</p>` +
        `<p>Изпратихме плащане от <b>${esc(b.amount)}</b> за <b>${esc(b.monthLabel)}</b> (${b.bags === 1 ? '1 чанта' : esc(String(b.bags)) + ' чанти'}) за <b>${esc(b.name)}</b>. Парите са по банков път и може да отнеме до един работен ден да се появят по сметката ви.</p>` +
        `<p>В прикачения PDF е отчетът за месеца. Същият отчет можете да изтеглите и от „За партньори“, раздел „Приходи“.</p>` +
        `<p>Въпроси: hello@carryoff.eu</p>`),
    };
  },
  // Booking confirmation, sent only after Stripe confirms the payment.
  bookingConfirmed: (b) => {
    const dir = b.lat != null && b.lng != null ? `https://www.google.com/maps/dir/?api=1&destination=${b.lat},${b.lng}` : '';
    const btn = (href, label) => `<a href="${esc(href)}" style="display:inline-block;background:#1d4ed8;color:#fff;text-decoration:none;padding:10px 16px;border-radius:8px;font-weight:700;margin:4px 8px 4px 0">${esc(label)}</a>`;
    return {
      kind: 'booking_confirmed',
      subject: `Your CarryOff booking ${b.ref} is confirmed`,
      text: `${hiText(b.name)}\n\nThank you for choosing CarryOff. Your booking ${b.ref} is confirmed and paid (EUR ${b.total}).\nPlace: ${b.place}, ${b.address}\nDrop-off ${b.date} at ${b.dropTime}. Pick up the same day by ${b.pickTime}.\n` +
        (dir ? `Directions: ${dir}\n` : '') + `Your booking: ${b.bookingUrl}\nShow the booking code ${b.ref} when you drop off. Keep your passport, keys, phone, cash, medication and electronics with you: bags cannot be opened while stored.`,
      html: wrap('Booking confirmed',
        `<p style="margin:0 0 12px">${hi(b.name)}<br>Thank you for choosing CarryOff. Your bags are in good hands, and everything you need is below.</p>` +
        `<p style="margin:0 0 4px">Your booking code:</p><p style="font-size:28px;font-weight:700;letter-spacing:3px;margin:0 0 12px">${esc(b.ref)}</p>` +
        `<p style="margin:0 0 12px"><img src="${esc(b.qrUrl)}" width="180" height="180" alt="QR code for booking ${esc(b.ref)}" style="display:block;border:1px solid #e3e8f4;border-radius:8px"></p>` +
        `<p style="margin:0 0 4px"><b>${esc(b.place)}</b><br>${esc(b.address)}</p>` +
        (b.photoUrl ? `<p style="margin:0 0 12px"><span style="font-size:13px;color:#5b6784">This is what the place looks like:</span><br><img src="${esc(b.photoUrl)}" width="360" alt="The entrance of ${esc(b.place)}" style="display:block;max-width:100%;height:auto;border:1px solid #e3e8f4;border-radius:8px;margin-top:4px"></p>` : '') +
        `<p style="margin:0 0 12px">Drop-off: <b>${esc(b.date)} at ${esc(b.dropTime)}</b><br>Pick up the same day by <b>${esc(b.pickTime)}</b><br>Bags: ${esc(b.bags)} · Paid: EUR ${esc(b.total)}</p>` +
        `<p style="margin:0 0 12px">${dir ? btn(dir, 'Get directions') : ''}${btn(b.bookingUrl, 'View my booking')}</p>` +
        `<p style="font-size:13px;color:#5b6784;margin:0 0 8px">Keep your passport, keys, phone, cash, medication and electronics with you. Bags cannot be opened or accessed while stored.</p>` +
        `<p style="font-size:13px;color:#5b6784;margin:0">You agreed to our <a href="https://carryoff.eu/terms" style="color:#1d4ed8">Terms and Conditions</a> when you booked.</p>`),
    };
  },
  // Sent to the partner when a customer has paid: a heads-up, not a replacement for the dashboard.
  partnerNewBooking: (b = {}) => {
    const n = Number(b.bags) || 0;
    const bagsBg = n === 1 ? '1 багаж' : `${n} багажа`;
    return {
      kind: 'partner_new_booking',
      subject: `Нова резервация ${b.ref}: ${bagsBg}, ${b.date}`,
      text: `Нова резервация за ${b.place || 'вашия обект'}.\n\nКод: ${b.ref}\nКлиент: ${first(b.name) || '—'}\nДата: ${b.date}\nПристигане: около ${b.dropTime}, вземане до ${b.pickTime}\nБагаж: ${bagsBg}\n\nОтворете резервацията в партньорския си профил (carryoff.eu, „За партньори“), когато клиентът дойде. При проблем: 0886 822 753.`,
      html: wrap('Нова резервация',
        `<p style="margin:0 0 12px">Нова резервация за <b>${esc(b.place || 'вашия обект')}</b>.</p>` +
        `<p style="margin:0 0 12px">Код: <b style="font-size:20px;letter-spacing:2px">${esc(b.ref)}</b><br>Клиент: ${esc(first(b.name) || '—')}<br>Дата: <b>${esc(b.date)}</b><br>Пристигане: около <b>${esc(b.dropTime)}</b>, вземане до <b>${esc(b.pickTime)}</b><br>Багаж: <b>${esc(bagsBg)}</b></p>` +
        `<p style="margin:0 0 12px">Когато клиентът дойде, отворете резервацията в партньорския си профил на <a href="https://carryoff.eu" style="color:#1d4ed8">carryoff.eu</a> („За партньори“).</p>` +
        `<p style="font-size:13px;color:#5b6784;margin:0">При проблем: 0886 822 753.</p>`),
    };
  },
  // Sent to the owner on every paid booking.
  ownerNewBooking: (b = {}) => ({
    kind: 'owner_new_booking',
    subject: `New booking ${b.ref}: ${b.partner}, ${b.bags} ${Number(b.bags) === 1 ? 'bag' : 'bags'}, EUR ${b.total}`,
    text: `New paid booking ${b.ref} at ${b.partner}.\nDate: ${b.date}, ${b.dropTime} to ${b.pickTime}\nBags: ${b.bags}\nPaid: EUR ${b.total}\nCustomer: ${first(b.name) || '-'}`,
    html: wrap('New booking', `<p>New paid booking <b>${esc(b.ref || '')}</b> at <b>${esc(b.partner || '')}</b>.</p><p>Date: ${esc(b.date || '')}, ${esc(b.dropTime || '')} to ${esc(b.pickTime || '')}<br>Bags: ${esc(b.bags)}<br>Paid: EUR ${esc(b.total || '')}<br>Customer: ${esc(first(b.name) || '-')}</p>`),
  }),
  bagsReceived: (b) => {
    const label = b.tagCount === 1 ? 'Tag number' : 'Tag numbers';
    return {
      kind: 'bags_received',
      subject: `Your bags are stored at ${b.place}`,
      text: `${hiText(b.name)}\n\nThank you for trusting us with your luggage. Your ${b.bags === 1 ? 'bag is' : `bags (${b.bags}) are`} stored at ${b.place}. ${label}: ${b.tags}. Last pick-up ${b.lastPickup}.\n` +
        `When you collect your bags, show the QR code in this email or this link: ${b.bookingUrl}` + (b.pin ? `\nIf the code will not scan, say this pickup PIN: ${b.pin}. Only you have it, so keep it private.` : ''),
      html: wrap('Your bags are stored',
        `<p style="margin:0 0 12px">${hi(b.name)}<br>Thank you for trusting us with your luggage. It is safe now, so enjoy your day.</p>` +
        `<p style="margin:0 0 12px">At <b>${esc(b.place)}</b>. ${label}: <b>${esc(b.tags)}</b>.</p>` +
        `<p style="margin:0 0 12px">Last pick-up: <b>${esc(b.lastPickup)}</b>.</p>` +
        `<p style="margin:0 0 4px"><b>When you collect your bags, show this QR code</b> and your photo ID. The place scans it to find your booking.</p>` +
        `<p style="margin:0 0 4px;font-size:24px;font-weight:700;letter-spacing:3px">${esc(b.ref)}</p>` +
        `<p style="margin:0 0 12px"><img src="${esc(b.qrUrl)}" width="180" height="180" alt="QR code for booking ${esc(b.ref)}" style="display:block;border:1px solid #e3e8f4;border-radius:8px"></p>` +
        (b.pin ? `<p style="margin:0 0 12px;background:#eef3ff;border-radius:8px;padding:10px 14px">If the code will not scan, say this PIN: <b style="font-size:24px;letter-spacing:5px;white-space:nowrap">${esc(b.pin)}</b><br><span style="font-size:13px;color:#5b6784">Only you have it, so keep it private until you collect your bags.</span></p>` : '') +
        `<p style="margin:0"><a href="${esc(b.bookingUrl)}" style="display:inline-block;background:#1d4ed8;color:#fff;text-decoration:none;padding:10px 16px;border-radius:8px;font-weight:700">View my booking</a></p>`),
    };
  },
  // Sent to the owner when bags were handed back on photo ID alone.
  returnedWithoutCode: (b = {}) => ({
    kind: 'returned_without_code',
    subject: `Bags returned without a code: ${b.ref} at ${b.partner}`,
    text: `${b.by || 'Someone'} at ${b.partner} handed back booking ${b.ref} (${b.bags} ${Number(b.bags) === 1 ? 'bag' : 'bags'}, tags ${b.tags}) without a QR code or PIN. They confirmed that the full name matches the photo ID.${b.pinFails ? `\nWrong PINs typed before that: ${b.pinFails}.` : ''}\n\nNothing to do if this looks normal, for example a dead phone. If it happens often at one place, give them a call.`,
    html: wrap('Bags returned without a code', `<p><b>${esc(b.by || 'Someone')}</b> at <b>${esc(b.partner || '')}</b> handed back booking <b>${esc(b.ref || '')}</b> (${esc(b.bags)} ${Number(b.bags) === 1 ? 'bag' : 'bags'}, tags ${esc(b.tags || '')}) without a QR code or PIN. They confirmed that the full name matches the photo ID.</p>${b.pinFails ? `<p>Wrong PINs typed before that: <b>${esc(b.pinFails)}</b>.</p>` : ''}<p>Nothing to do if this looks normal, for example a dead phone. If it happens often at one place, give them a call.</p>`),
  }),
  bagsReturned: (b = {}) => ({
    kind: 'bags_returned',
    subject: 'Your bags were handed back',
    text: `${hiText(b.name)}\n\nYour bags were handed back. Thank you for being our customer. We hope you enjoyed Varna, and we would be happy to look after your bags again.`,
    html: wrap('Thank you for being our customer', `<p>${hi(b.name)}</p><p>Your bags were handed back. Thank you for being our customer. We hope you enjoyed Varna, and we would be happy to look after your bags again.</p>`),
  }),
  bookingChanged: (b = {}) => {
    const money = b.paidMore ? `You paid EUR ${b.paidMore} more. ` : b.back ? `EUR ${b.back} is on its way back to your card. It usually arrives within 5 to 10 working days. ` : '';
    return {
      kind: 'booking_changed',
      subject: `Your CarryOff booking ${b.ref} is changed`,
      text: `${hiText(b.name)}\n\nYour booking ${b.ref} is changed. This replaces the times in our earlier email.\nPlace: ${b.place}, ${b.address}\nDrop-off ${b.date} at ${b.dropTime}. Pick up the same day by ${b.pickTime}.\nBags: ${b.bags}. Total: EUR ${b.total}. ${money}\nYour booking: ${b.bookingUrl}\nYour booking code and QR code stay the same.`,
      html: wrap('Your booking is changed',
        `<p style="margin:0 0 12px">${hi(b.name)}<br>Your booking is changed. This replaces the times in our earlier email.</p>` +
        `<p style="margin:0 0 12px"><b>${esc(b.place)}</b><br>${esc(b.address)}<br>Drop-off: <b>${esc(b.date)} at ${esc(b.dropTime)}</b><br>Pick up the same day by <b>${esc(b.pickTime)}</b><br>Bags: <b>${esc(b.bags)}</b> · Total: <b>EUR ${esc(b.total)}</b></p>` +
        (money ? `<p style="margin:0 0 12px">${esc(money)}</p>` : '') +
        `<p style="margin:0 0 4px">Your booking code and QR code stay the same:</p><p style="font-size:28px;font-weight:700;letter-spacing:3px;margin:0 0 12px">${esc(b.ref)}</p>` +
        `<p style="margin:0 0 12px"><img src="${esc(b.qrUrl)}" width="180" height="180" alt="QR code for booking ${esc(b.ref)}" style="display:block;border:1px solid #e3e8f4;border-radius:8px"></p>` +
        `<p style="margin:0"><a href="${esc(b.bookingUrl)}" style="display:inline-block;background:#1d4ed8;color:#fff;text-decoration:none;padding:10px 16px;border-radius:8px;font-weight:700">View my booking</a></p>`),
    };
  },
  changeFailed: (b = {}) => ({
    kind: 'change_failed',
    subject: `We could not change your booking ${b.ref}`,
    text: `${hiText(b.name)}\n\nThe change to your booking ${b.ref} was no longer possible, so nothing changed and your EUR ${b.amount} is on its way back to your card. It usually arrives within 5 to 10 working days. Your earlier booking is as it was. If you need help, reply to this email.`,
    html: wrap('We could not change your booking', `<p>${hi(b.name)}</p><p>The change to your booking <b>${esc(b.ref || '')}</b> was no longer possible, so nothing changed and your <b>EUR ${esc(b.amount || '')}</b> is on its way back to your card. It usually arrives within 5 to 10 working days.</p><p>Your earlier booking is as it was. If you need help, reply to this email.</p>`),
  }),
  partnerBookingChanged: (b = {}) => {
    const bg = (n) => (Number(n) === 1 ? '1 багаж' : `${n} багажа`), w = b.was || {};
    return {
      kind: 'partner_booking_changed',
      subject: `Променена резервация ${b.ref}: ${bg(b.bags)}, ${b.date}`,
      text: `Клиентът промени резервация ${b.ref}.\n\nКлиент: ${first(b.name) || '—'}\nСега: ${b.date}, ${b.dropTime}–${b.pickTime}, ${bg(b.bags)}\nПреди: ${w.date}, ${w.dropTime}–${w.pickTime}, ${bg(w.bags)}\n\nНе е нужно да правите нищо. При проблем: 0886 822 753.`,
      html: wrap('Променена резервация',
        `<p style="margin:0 0 12px">Клиентът промени резервация <b>${esc(b.ref || '')}</b> (${esc(first(b.name) || '—')}).</p>` +
        `<p style="margin:0 0 12px">Сега: <b>${esc(b.date)}, ${esc(b.dropTime)}–${esc(b.pickTime)}, ${esc(bg(b.bags))}</b><br>Преди: ${esc(w.date)}, ${esc(w.dropTime)}–${esc(w.pickTime)}, ${esc(bg(w.bags))}</p>` +
        `<p style="margin:0 0 12px">Не е нужно да правите нищо.</p><p style="font-size:13px;color:#5b6784;margin:0">При проблем: 0886 822 753.</p>`),
    };
  },
  ownerBookingChanged: (b = {}) => {
    const w = b.was || {}, money = b.paidMore ? `Paid EUR ${b.paidMore} more` : b.back ? `Refunded EUR ${b.back}` : 'Same price';
    return {
      kind: 'owner_booking_changed',
      subject: `Booking ${b.ref} changed: ${b.partner}, ${b.date}`,
      text: `Booking ${b.ref} at ${b.partner} was changed by the customer.\nNow: ${b.date}, ${b.dropTime} to ${b.pickTime}, bags: ${b.bags}\nBefore: ${w.date}, ${w.dropTime} to ${w.pickTime}, bags: ${w.bags}\n${money}. New total: EUR ${b.total}`,
      html: wrap('Booking changed', `<p>Booking <b>${esc(b.ref || '')}</b> at <b>${esc(b.partner || '')}</b> was changed by the customer.</p><p>Now: <b>${esc(b.date)}, ${esc(b.dropTime)} to ${esc(b.pickTime)}, bags: ${esc(b.bags)}</b><br>Before: ${esc(w.date)}, ${esc(w.dropTime)} to ${esc(w.pickTime)}, bags: ${esc(w.bags)}<br>${esc(money)}. New total: EUR ${esc(b.total)}</p>`),
    };
  },
  ownerRefundProblem: (b = {}) => ({
    kind: 'owner_refund_problem',
    subject: `Refund EUR ${b.amount} by hand: booking ${b.ref}`,
    text: `Part of a refund for booking ${b.ref} did not go through. Please refund EUR ${b.amount} in Stripe on payment ${b.pi}.`,
    html: wrap('Refund by hand', `<p>Part of a refund for booking <b>${esc(b.ref || '')}</b> did not go through. Please refund <b>EUR ${esc(b.amount || '')}</b> in Stripe on payment ${esc(b.pi || '')}.</p>`),
  }),
  bookingCancelled: (b = {}) => ({
    kind: 'booking_cancelled',
    subject: 'Your booking was cancelled and refunded',
    text: `${hiText(b.name)}\n\nYour booking ${b.ref} is cancelled and your payment is refunded in full to the card you used. It usually arrives within 5 to 10 working days. You are welcome to book again any time.`,
    html: wrap('Booking cancelled', `<p>${hi(b.name)}</p><p>Your booking <b>${esc(b.ref || '')}</b> is cancelled and your payment is refunded in full to the card you used. It usually arrives within 5 to 10 working days. You are welcome to book again any time.</p>`),
  }),
  lateFeeRequest: (b = {}) => ({
    kind: 'late_fee',
    subject: 'Late collection fee for your booking ' + (b.ref || ''),
    text: `${hiText(b.name)}\n\nYour bags for booking ${b.ref} were collected after the agreed time, so the late collection fee in our terms applies: EUR ${b.fee}. Please pay it here: ${b.url}\n\nThe link works for 23 hours. If you have a question, reply to this email.`,
    html: wrap('Late collection fee', `<p>${hi(b.name)}</p><p>Your bags for booking <b>${esc(b.ref || '')}</b> were collected after the agreed time, so the late collection fee in our terms applies: <b>€${esc(b.fee || '')}</b>.</p><p style="margin:0 0 14px"><a href="${esc(b.url)}" style="display:inline-block;background:#1d4ed8;color:#fff;text-decoration:none;padding:10px 16px;border-radius:8px;font-weight:700">Pay the late fee</a></p><p>The link works for 23 hours. If you have a question, reply to this email.</p>`),
  }),
  lateFeeDue: (b = {}) => ({
    kind: 'late_fee_due',
    subject: `Pay ${b.partner} EUR ${b.amount} now (late fee ${b.ref})`,
    text: `A late collection fee for booking ${b.ref} was paid. Its month is over, so send ${b.partner} their half now: EUR ${b.amount}. Then tap "Mark as paid" in the owner view (Earnings > Late collection fee).`,
    html: wrap('Pay the partner now', `<p>A late collection fee for booking <b>${esc(b.ref || '')}</b> was paid. Its month is over, so send <b>${esc(b.partner || '')}</b> their half now: <b>€${esc(b.amount || '')}</b>.</p><p>Then tap “Mark as paid” in the owner view (Earnings &gt; Late collection fee).</p>`),
  }),
  lateFeePaid: (b = {}) => ({
    kind: 'late_fee_paid',
    subject: 'Late fee received for booking ' + (b.ref || ''),
    text: `${hiText(b.name)}\n\nWe received your late collection fee of EUR ${b.fee} for booking ${b.ref}. Thank you.`,
    html: wrap('Late fee received', `<p>${hi(b.name)}</p><p>We received your late collection fee of <b>€${esc(b.fee || '')}</b> for booking <b>${esc(b.ref || '')}</b>. Thank you.</p>`),
  }),
  bagsRefused: (b = {}) => ({
    kind: 'bags_refused',
    subject: 'Your bags could not be stored',
    text: `${hiText(b.name)}\n\nWe are sorry: the place could not accept your bags. Your payment is refunded in full. Thank you for your understanding, and please book another place if you still need storage.`,
    html: wrap('Your bags could not be stored', `<p>${hi(b.name)}</p><p>We are sorry: the place could not accept your bags. Your payment is refunded in full. Thank you for your understanding, and please book another place if you still need storage.</p>`),
  }),
};
