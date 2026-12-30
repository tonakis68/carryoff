// Makes one page per language (de.html, bg.html, …) from index.html and i18n/<language>.json.
// Run after every change to index.html or i18n:  node tools/build-langs.mjs
// The tests fail when the pages are out of date (--check).
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
const read = (f) => fs.readFileSync(path.join(ROOT, f), 'utf8');
const attr = (s) => s.replace(/&/g, '&amp;').replace(/"/g, '&quot;').replace(/</g, '&lt;');
const text = (s) => s.replace(/&/g, '&amp;').replace(/</g, '&lt;');
const js = (o) => JSON.stringify(o).replace(/</g, '\\u003c');

export function build() {
  const src = read('index.html'), out = {}, missing = new Set();
  const title = src.match(/<title>([^<]*)<\/title>/)[1], desc = src.match(/<meta name="description" content="([^"]*)"/)[1];
  const cut = src.indexOf('<script src="/vendor/leaflet/leaflet.js">'), bodyAt = src.indexOf('<body>');
  for (const f of fs.readdirSync(path.join(ROOT, 'i18n')).filter((x) => x.endsWith('.json')).sort()) {
    const l = f.slice(0, -5), D = JSON.parse(read('i18n/' + f)), url = 'https://carryoff.eu/' + l, rev = { t: {}, a: {} };
    // rev: translated text -> its English originals in page order (two English texts can share one translation)
    const tr = (en, kind = 't') => {
      const t = D[en];
      if (!t) { missing.add(en); return en; }
      (rev[kind][t] ||= []).push(en); return t;
    };
    const once = (s, a, b) => { if (s.split(a).length !== 2) throw new Error('expected once: ' + a.slice(0, 70)); return s.replace(a, () => b); };
    // head
    let head = src.slice(0, bodyAt);
    head = once(head, '<html lang="en">', `<html lang="${l === 'sr' ? 'sr-Latn' : l}">`);
    head = once(head, `<title>${title}</title>`, `<title>${text(D[title])}</title>`);
    head = once(head, `property="og:title" content="${title}"`, `property="og:title" content="${attr(D[title])}"`);
    head = head.split(`content="${desc}"`).join(`content="${attr(D[desc])}"`);
    head = once(head, '<link rel="canonical" href="https://carryoff.eu/">', `<link rel="canonical" href="${url}">`);
    head = once(head, 'property="og:url" content="https://carryoff.eu/"', `property="og:url" content="${url}"`);
    head = head.replace(/(<script type="application\/ld\+json">)(.*?)(<\/script>)/s, (_, a, j, z) => {
      const o = JSON.parse(j), sv = o['@graph'].find((x) => x['@type'] === 'Service');
      sv.name = D[title].split(' | ')[0]; sv.description = D[desc]; sv.url = url;
      return a + js(o) + z;
    });
    // visible text
    let skip = 0;
    const body = src.slice(bodyAt, cut).replace(/(<!--.*?-->)|(<[^>]+>)|([^<]+)/gs, (all, com, tag, txt) => {
      if (com) return com;
      if (tag) {
        if (/^<(b|nav class="langs"|select)[ >]/.test(tag)) skip++;
        else if (skip && /^<\/(b|nav|select)>/.test(tag)) skip--;
        return tag.replace(/ (aria-label|title|placeholder|alt)="([^"]*[A-Za-z]{2}[^"]*)"/g, (m, k, v) => /^CarryOff/.test(v) ? m : ` ${k}="${attr(tr(v, 'a'))}"`);
      }
      const c = txt.trim();
      if (skip || c === 'CarryOff.' || !/[A-Za-z]{2}/.test(c) || /^&\w+;$|^[^\s@]+@[^\s@]+$/.test(c)) return txt;
      return txt.replace(c, () => text(tr(c)));
    }).replace('/img/how/en.webp', `/img/how/${l}.webp`).replace('class="brand" href="https://carryoff.eu/"', `class="brand" href="${url}"`);
    for (const k of ['t', 'a']) for (const t in rev[k]) if (new Set(rev[k][t]).size === 1) rev[k][t].length = 1;
    const tail = once(src.slice(cut), '<script>window.CARRY_PAGE="en";window.CARRY_I18N={};window.CARRY_REV={};</script>',
      `<script>window.CARRY_PAGE="${l}";window.CARRY_I18N=${js({ [l]: D })};window.CARRY_REV=${js(rev)};</script>`);
    out[l + '.html'] = head + body + tail;
  }
  return { out, missing: [...missing] };
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const { out, missing } = build();
  if (process.argv.includes('--check')) {
    const old = Object.keys(out).filter((f) => !fs.existsSync(path.join(ROOT, f)) || read(f) !== out[f]);
    if (old.length) { console.error('Out of date: ' + old.join(', ') + '. Run: node tools/build-langs.mjs'); process.exit(1); }
  } else for (const f in out) fs.writeFileSync(path.join(ROOT, f), out[f]);
  console.log(Object.keys(out).length + ' language pages. Not translated: ' + JSON.stringify(missing));
}
