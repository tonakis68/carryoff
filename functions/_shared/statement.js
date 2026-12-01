// Monthly payout statement for one partner, as a PDF (Bulgarian with English subtitles).
// Pure JS (pdf-lib), so it runs inside a Cloudflare Pages Function. The PDF library is loaded
// only when a statement is actually made.
import { db, eq } from './db.js';
import { FONT_BOLD, FONT_REGULAR, LOGO_PNG } from './pdfassets.js';

export const PAY_PER_BAG_CENTS = 50;

const b64 = (s) => Uint8Array.from(atob(s), (c) => c.charCodeAt(0));
const eur = (cents) => `${(cents / 100).toFixed(2).replace('.', ',')} €`;
const dmy = (iso) => (iso ? `${String(iso).slice(8, 10)}.${String(iso).slice(5, 7)}.${String(iso).slice(0, 4)}` : '');
const MONTHS_BG = ['януари', 'февруари', 'март', 'април', 'май', 'юни', 'юли', 'август', 'септември', 'октомври', 'ноември', 'декември'];
export const monthLabel = (month) => `${MONTHS_BG[Number(month.slice(5, 7)) - 1]} ${month.slice(0, 4)}`;

// Everything the statement says, gathered from the database. Kept separate so it can be tested without a PDF.
export async function statementData(env, partnerId, month, todayMonth) {
  const partner = (await db.select(env, 'partners', { filters: { id: eq(partnerId) }, limit: 1 }))[0];
  if (!partner) return null;
  const [y, m] = month.split('-').map(Number);
  const next = new Date(Date.UTC(y, m, 1)).toISOString().slice(0, 10);
  const rows = await db.select(env, 'bookings', {
    filters: { partner_id: eq(partnerId), status: 'in.(stored,returned)', drop_date: `gte.${month}-01`, and: `(drop_date.lt.${next})` },
    select: 'ref,drop_date,n_pack,n_med,n_large', order: 'drop_date.asc,drop_time.asc', limit: 5000,
  });
  const fees = await db.select(env, 'late_fees', {
    filters: { partner_id: eq(partnerId), month: eq(month), status: eq('paid') }, select: 'ref,partner_cents,partner_paid_at', limit: 1000,
  }).catch(() => []);
  const payout = (await db.select(env, 'payouts', { filters: { partner_id: eq(partnerId), month: eq(month) }, limit: 1 }))[0] || null;
  const lines = rows.map((r) => ({ ref: r.ref, date: r.drop_date, bags: r.n_pack + r.n_med + r.n_large }));
  const bags = lines.reduce((a, r) => a + r.bags, 0);
  const feeLines = fees.map((f) => ({ ref: f.ref, cents: f.partner_cents, early: !!f.partner_paid_at }));
  const feeDue = feeLines.filter((f) => !f.early).reduce((a, f) => a + f.cents, 0);
  const totalCents = bags * PAY_PER_BAG_CENTS + feeDue;
  const closed = !todayMonth || month < todayMonth;
  return { partner, month, lines, bags, feeLines, totalCents, payout, closed, paid: !!payout && payout.status === 'paid' };
}

export async function buildStatement(env, partnerId, month, todayMonth) {
  const d = await statementData(env, partnerId, month, todayMonth);
  if (!d) return null;
  const { PDFDocument, rgb, fontkit } = await import('./vendor/pdf.mjs');
  const doc = await PDFDocument.create();
  doc.registerFontkit(fontkit);
  doc.setTitle(`CarryOff · Отчет за изплащане · ${d.partner.name} · ${d.month}`);
  doc.setAuthor('ТОНАКИС ЕООД / CarryOff');
  const reg = await doc.embedFont(b64(FONT_REGULAR), { subset: false });
  const bold = await doc.embedFont(b64(FONT_BOLD), { subset: false });
  const logo = await doc.embedPng(b64(LOGO_PNG));
  const INK = rgb(0.06, 0.11, 0.18), MUTED = rgb(0.37, 0.43, 0.51), LINE = rgb(0.85, 0.88, 0.92), BLUE = rgb(0.11, 0.31, 0.85);
  const W = 595, H = 842, M = 48;
  let page, y;

  const text = (s, x, size, font, color = INK, opts = {}) => {
    const str = String(s);
    const w = font.widthOfTextAtSize(str, size);
    page.drawText(str, { x: opts.right ? x - w : x, y, size, font, color });
  };
  const rule = (color = LINE) => page.drawLine({ start: { x: M, y }, end: { x: W - M, y }, thickness: 0.7, color });
  const newPage = () => {
    page = doc.addPage([W, H]);
    y = H - M;
    page.drawImage(logo, { x: M, y: y - 32, width: 128, height: 32 });
    y -= 68;
  };
  const tableHead = () => {
    y -= 4;
    text('Дата', M, 9, bold, MUTED); text('Резервация', M + 90, 9, bold, MUTED);
    text('Чанти', M + 300, 9, bold, MUTED, {}); text('Сума', W - M, 9, bold, MUTED, { right: true });
    y -= 6; rule(); y -= 14;
  };

  newPage();
  text('Отчет за изплащане', M, 20, bold);
  y -= 16; text('Payout statement', M, 10, reg, MUTED);
  y -= 28;
  text('Партньор', M, 9, bold, MUTED); text('Период', M + 300, 9, bold, MUTED);
  y -= 15; text(d.partner.name, M, 12, bold); text(monthLabel(d.month), M + 300, 12, bold);
  y -= 14; if (d.partner.address) text(String(d.partner.address).slice(0, 60), M, 9, reg, MUTED);
  text(d.paid ? `Изплатено на ${dmy(String(d.payout.paid_at).slice(0, 10))}` : d.closed ? 'Очаква изплащане' : 'Месецът не е приключил', M + 300, 9, reg, d.paid ? BLUE : MUTED);
  y -= 30;

  text('Съхранени чанти', M, 11, bold);
  y -= 14; tableHead();
  if (!d.lines.length) { text('Няма съхранени чанти през този месец.', M, 10, reg, MUTED); y -= 18; }
  for (const r of d.lines) {
    if (y < 150) { newPage(); tableHead(); }
    text(dmy(r.date), M, 10, reg); text(r.ref, M + 90, 10, reg); text(String(r.bags), M + 300, 10, reg);
    text(eur(r.bags * PAY_PER_BAG_CENTS), W - M, 10, reg, INK, { right: true });
    y -= 16;
  }
  y -= 2; rule(); y -= 16;
  text(`${d.bags} ${d.bags === 1 ? 'чанта' : 'чанти'} × ${eur(PAY_PER_BAG_CENTS)}`, M, 10, reg);
  text(eur(d.bags * PAY_PER_BAG_CENTS), W - M, 10, bold, INK, { right: true });
  y -= 22;

  if (d.feeLines.length) {
    if (y < 220) newPage();
    text('Вашият дял от такси за закъснение', M, 11, bold);
    y -= 18;
    for (const f of d.feeLines) {
      if (y < 150) newPage();
      text(f.ref, M, 10, reg);
      text(f.early ? 'изплатено веднага, не е включено в сумата' : 'включено в това изплащане', M + 90, 9, reg, MUTED);
      text(eur(f.cents), W - M, 10, reg, INK, { right: true });
      y -= 16;
    }
    y -= 8;
  }

  if (y < 170) newPage();
  y -= 4; rule(INK); y -= 22;
  text('Общо за изплащане', M, 13, bold);
  text(eur(d.paid ? d.payout.amount_cents : d.totalCents), W - M, 15, bold, BLUE, { right: true });
  y -= 14; text('Total payable', M, 9, reg, MUTED);
  y -= 34;
  const note = [
    'Чантите се броят, след като партньорът потвърди „Чантите са приети“. Отказаните чанти не се заплащат.',
    'Плащането се извършва по банков път в първата седмица на следващия месец.',
    'Този документ е отчет за изплащане и не е данъчен документ.',
  ];
  for (const n of note) { text(n, M, 9, reg, MUTED); y -= 13; }

  // Footer on every page
  doc.getPages().forEach((p, i, all) => {
    p.drawLine({ start: { x: M, y: 52 }, end: { x: W - M, y: 52 }, thickness: 0.7, color: LINE });
    p.drawText('ТОНАКИС ЕООД · ЕИК 208759663 · гр. Варна · hello@carryoff.eu · carryoff.eu', { x: M, y: 38, size: 8, font: reg, color: MUTED });
    p.drawText(`${i + 1} / ${all.length}`, { x: W - M - 24, y: 38, size: 8, font: reg, color: MUTED });
  });

  const bytes = await doc.save();
  return { bytes, filename: `CarryOff-statement-${d.partner.id}-${d.month}.pdf`, data: d };
}
