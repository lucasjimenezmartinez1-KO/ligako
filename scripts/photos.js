// Fotos de los luchadores (solo con licencia de uso comercial: CC BY, CC BY-SA, CC0 o dominio público).
//
// La fuente de verdad es data/photos.json: por luchador, el archivo de origen, el recorte y las zonas a difuminar (logos).
// Las imágenes se generan siempre desde ahí, en alta resolución, así que se pueden regenerar sin perder los retoques:
//   public/cards/<id>.jpg 600x800 · public/fighters/<id>.webp 192x192 · public/hero/<id>.jpg 720x960 (estelar)
//
//   "alex-pereira": {
//     "src": "File:Alex Pereira 2025.jpg",      archivo de Commons (o URL de Openverse/Flickr en "url")
//     "credit": "Autor · CC BY 3.0 · https://…", lo que sale en Créditos
//     "crop": [x, y, w, h],                      recorte del original, en fracciones 0–1 (se calcula solo la primera vez)
//     "blur": [[x, y, w, h], …],                 zonas a difuminar, en fracciones de la carta (logos de la promotora)
//     "status": "ok" | "review" | "keep",        review = elegida sola, sin revisar; keep = imágenes hechas a mano, no se tocan
//     "alts": ["File:…", …],                     otras candidatas, por si se rechaza esta
//     "r": "…"                                   huella de lo último generado (si cambia algo, se regenera)
//   }
//
// Búsqueda (luchadores sin entrada): reúne candidatas de Wikidata (persona con ocupación luchador de MMA → imagen P18),
// Commons (archivos que la representan, P180, y su categoría), Wikipedia, búsqueda en Commons y Openverse, y elige la mejor:
// más resolución, retrato, reciente y que no sea de un evento o rueda de prensa (donde salen logos).
// Fotos rechazadas: data/photo-blocklist.json ({ "id": ["File:…"] } o { "id": "*" } para no buscarle más).
//
// Variables: FORCE ("id|File:…|x,y,w,h;…"), BLUR ("id|x,y,w,h|x,y,w,h;…", sustituye las zonas), REJECT ("id,id"),
// ONLY ("id,id"), RERENDER=1 (regenera todo), TEST_NAMES ("Nombre,Nombre": prueba la búsqueda sin base de datos),
// FIGHTERS_JSON (lista de luchadores en un archivo en vez de la base de datos; no escribe en ella).
import fs from 'node:fs';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';
const sharp = process.env.TEST_NAMES ? null : (await import(process.env.SHARP_PATH || 'sharp')).default;   // en la prueba no hace falta

const OFFLINE = !!process.env.FIGHTERS_JSON || !!process.env.TEST_NAMES;
const { createClient } = OFFLINE ? {} : await import('@supabase/supabase-js');
const db = OFFLINE ? null : createClient(process.env.SUPABASE_URL || 'https://vizqrxhulaqzehtlnvpx.supabase.co', process.env.SUPABASE_SERVICE_KEY || 'x', { auth: { persistSession: false } });
const log = (m) => console.log(process.env.GITHUB_ACTIONS ? '::notice::' + m : m);
const UA = { 'User-Agent': 'LigaKO/1.0 (fantasy MMA entre amigos; https://github.com/lucasjimenezmartinez1-KO/ligako)' };
const norm = (s) => String(s || '').normalize('NFD').replace(/[̀-ͯ]/g, '').toLowerCase().replace(/[^a-z ]/g, ' ').replace(/\s+/g, ' ').trim();
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const ROOT = new URL('../', import.meta.url);
const P = (rel) => fileURLToPath(new URL(rel, ROOT));
const RENDER_V = 4;                     // súbelo si cambia la forma de generar las imágenes: se regeneran todas
const CARD = [600, 800], HERO = [720, 960], AVATAR = 192;
const YEAR = new Date().getFullYear();

// Solo palabras propias de las MMA: con "boxing", "judo" o "wrestling" salían boxeadores y judokas que se llaman igual
const MMA_WORDS = /\b(mma|ufc|mixed martial|octagon|bellator|pfl|fight night|cage warriors|lfa|ksw|one championship)\b/;
const TWO_PEOPLE = /\b(vs|versus|and|with|y|e|und|contre|face ?off)\b/;
const twoPeople = (title) => /&/.test(title) || TWO_PEOPLE.test(norm(String(title).replace(/^File:/, '').replace(/\.[a-z]+$/i, '')));
// Fotos de eventos, ruedas de prensa o pesajes: casi siempre sale el logo de la promotora
const EVENT_WORDS = /\b(ufc ?\d+|fight night|press conference|weigh ?in|media day|open workout|octagon|embedded|ceremonial|face ?off|post ?fight|pre ?fight|bmf)\b/i;
// No son retratos: firmas, logos, carteles, banderas…; ni fotos con políticos (salía Petr Yan con Putin)
const NOT_PHOTO = /signature|autograph|logo|poster|\bflag\b|\bmap\b|diagram|chart|\.svg$|putin|trump|oval office|white house|president|minister|meets with|meeting/i;
const OK_LICENSE = (l) => /^(cc[ -]by(-sa)?[ -]?[\d.]*|cc0|public domain|pd)/i.test(l || '') && !/nc|nd/i.test(l || '');
const strip = (h) => String(h || '').replace(/<[^>]*>/g, '').replace(/\s+/g, ' ').trim();

async function getJson(u) {
  for (let i = 0; i < 4; i++) {
    const r = await fetch(u, { headers: UA, signal: AbortSignal.timeout(20000) }).catch(() => null);
    if (r?.ok) return r.json().catch(() => null);
    if (r && r.status < 500 && r.status !== 429) return null;
    await sleep(2500 * (i + 1));
  }
  return null;
}
const api = (host, params) => getJson(`https://${host}/w/api.php?` + new URLSearchParams({ format: 'json', formatversion: '2', origin: '*', ...params }));
async function download(url) {
  for (let i = 0; i < 3; i++) {
    const r = await fetch(url, { headers: UA, signal: AbortSignal.timeout(60000) }).catch(() => null);
    if (r?.ok) return Buffer.from(await r.arrayBuffer());
    await sleep(3000 * (i + 1));
  }
  return null;
}

// ───────────── Archivos de datos ─────────────
const readJson = (rel, def) => (fs.existsSync(P(rel)) ? JSON.parse(fs.readFileSync(P(rel), 'utf8')) : def);
const writeJson = (rel, v) => fs.writeFileSync(P(rel), JSON.stringify(v, null, 2) + '\n');
const manifest = readJson('data/photos.json', {});
const blocklist = readJson('data/photo-blocklist.json', {});
const saveAll = () => { writeJson('data/photos.json', Object.fromEntries(Object.entries(manifest).sort(([a], [b]) => a.localeCompare(b)))); writeJson('data/photo-blocklist.json', blocklist); };
const blockKey = (s) => decodeURIComponent(String(s || '')).replace(/^https?:\/\/commons\.wikimedia\.org\/wiki\//, '').replace(/_/g, ' ').replace(/^File%3A/i, 'File:').trim();
const blocked = (id, src) => blocklist[id] === '*' || (Array.isArray(blocklist[id]) && blocklist[id].some((b) => blockKey(b) === blockKey(src)));
const files = (id) => ({ card: P(`public/cards/${id}.jpg`), avatar: P(`public/fighters/${id}.webp`), hero: P(`public/hero/${id}.jpg`) });

// ───────────── Commons ─────────────
async function fileInfo(titles) {
  const out = [];
  for (let i = 0; i < titles.length; i += 40) {
    const d = await api('commons.wikimedia.org', { action: 'query', titles: titles.slice(i, i + 40).join('|'), prop: 'imageinfo', iiprop: 'url|extmetadata|size|mime', iiurlwidth: '1280' });   // tamaño estándar: Wikimedia limita los demás
    out.push(...(d?.query?.pages || []).filter((p) => p.imageinfo?.[0]).map((p) => ({ title: p.title, ...p.imageinfo[0] })));
  }
  return out;
}
const commonsCredit = (f) => {
  const md = f.extmetadata || {};
  return `${strip(md.Artist?.value) || 'Autor desconocido'} · ${md.LicenseShortName?.value} · https://commons.wikimedia.org/wiki/${encodeURIComponent(f.title.replace(/ /g, '_'))}`;
};
// Candidata de Commons válida: licencia comercial, imagen, al menos 300 px y una sola persona
function candidate(f, from, extra = 0) {
  const md = f.extmetadata || {};
  if (!OK_LICENSE(md.LicenseShortName?.value) || !/jpe?g|png|webp/.test(f.mime) || Math.min(f.width, f.height) < 300 || twoPeople(f.title) || NOT_PHOTO.test(f.title)) return null;
  const about = [f.title, strip(md.ImageDescription?.value), strip(md.ObjectName?.value)].join(' ');
  const date = strip(md.DateTimeOriginal?.value) + ' ' + f.title;
  const year = Math.max(0, ...(date.match(/\b(19|20)\d\d\b/g) || []).map(Number).filter((y) => y <= YEAR));
  return { src: f.title, url: f.thumburl || f.url, credit: commonsCredit(f), w: f.width, h: f.height, year, event: EVENT_WORDS.test(about), from, extra };
}
// Puntuación: resolución, retrato, reciente, sin pinta de evento (logos)
function score(c) {
  const m = Math.min(c.w, c.h);
  return (m >= 1000 ? 4 : m >= 700 ? 3 : m >= 500 ? 2 : m >= 380 ? 1 : -1)
    + (c.h >= c.w * 0.9 ? 1 : 0)
    + (c.year >= YEAR - 3 ? 1.5 : c.year && c.year < YEAR - 8 ? -1 : 0)
    + (c.event ? -3.5 : 0)
    + (/cropped/i.test(c.src) ? 0.5 : 0)
    + c.extra;
}

// ───────────── Wikidata ─────────────
async function wikidataPerson(name) {
  const s = await api('www.wikidata.org', { action: 'query', list: 'search', srsearch: `${name} haswbstatement:P106=Q11607585`, srlimit: '5' });
  const ids = (s?.query?.search || []).map((x) => x.title);
  if (!ids.length) return null;
  const d = await api('www.wikidata.org', { action: 'wbgetentities', ids: ids.join('|'), props: 'labels|aliases|claims' });
  const ents = ids.map((q) => d?.entities?.[q]).filter(Boolean);
  const names = (e) => [...Object.values(e.labels || {}).map((l) => l.value), ...Object.values(e.aliases || {}).flat().map((a) => a.value)];
  const n = norm(name), last = n.split(' ').pop();
  // Su nombre principal tiene que llevar el mismo apellido: un alias no basta ("Gabriel Santos" es alias de Gabriel Gonzaga)
  const cands = ents.filter((x) => Object.values(x.labels || {}).some((l) => norm(l.value).split(' ').pop() === last));
  const e = cands.find((x) => names(x).some((v) => norm(v) === n)) || (cands.length === 1 ? cands[0] : null);
  if (!e) return null;
  const claim = (p) => (e.claims?.[p] || []).filter((c) => c.rank !== 'deprecated').map((c) => c.mainsnak?.datavalue?.value).filter(Boolean);
  return { q: e.id, image: claim('P18'), category: claim('P373')[0] || null };
}

// ───────────── Openverse (Flickr y otros) ─────────────
let openverseLeft = Number(process.env.OPENVERSE_MAX || 40);   // el acceso sin clave tiene un límite diario
async function openverse(name, id) {
  if (openverseLeft-- <= 0 || norm(name).split(' ').length < 2) return [];
  const d = await getJson('https://api.openverse.org/v1/images/?' + new URLSearchParams({ q: `"${name}"`, license: 'by,by-sa,cc0,pdm', page_size: '20' }));
  const out = [];
  for (const x of d?.results || []) {
    if (/wikimedia/i.test(x.source || '') || blocked(id, x.foreign_landing_url)) continue;   // Commons ya se ha mirado
    const title = norm(x.title), tags = norm((x.tags || []).map((t) => t.name).join(' '));
    if (!title.includes(norm(name)) || twoPeople(x.title || '') || !MMA_WORDS.test(title + ' ' + tags)) continue;
    if (!x.width || !x.height || Math.min(x.width, x.height) < 300 || !/^(by|by-sa|cc0|pdm)$/.test(x.license)) continue;
    const lic = x.license === 'pdm' ? 'Dominio público' : x.license === 'cc0' ? 'CC0' : `CC ${x.license.toUpperCase()} ${x.license_version || ''}`.trim();
    out.push({ src: x.foreign_landing_url, url: x.url, credit: `${strip(x.creator) || 'Autor desconocido'} · ${lic} · ${x.foreign_landing_url}`,
      w: x.width, h: x.height, year: 0, event: EVENT_WORDS.test(x.title || ''), from: `Openverse (${x.source})`, extra: -0.5 });
  }
  return out;
}

// Todas las candidatas de un luchador, de mejor a peor
async function findCandidates({ id, name }) {
  const all = [];
  const add = (list) => list.filter(Boolean).filter((c) => !blocked(id, c.src) && !all.some((x) => x.src === c.src)).forEach((c) => all.push(c));
  const surname = norm(name).split(' ').pop();
  // 1) Wikidata: su imagen principal y los archivos de Commons que la representan o están en su categoría
  const wd = await wikidataPerson(name).catch(() => null);
  if (wd) {
    add((await fileInfo(wd.image.map((t) => 'File:' + t))).map((f) => candidate(f, 'Wikidata', 1.5)));
    const dep = await api('commons.wikimedia.org', { action: 'query', list: 'search', srsearch: `haswbstatement:P180=${wd.q}`, srnamespace: '6', srlimit: '30' });
    let titles = (dep?.query?.search || []).map((x) => x.title);
    if (wd.category) {
      const cat = await api('commons.wikimedia.org', { action: 'query', list: 'categorymembers', cmtitle: 'Category:' + wd.category, cmtype: 'file', cmlimit: '50' });
      titles = [...new Set([...titles, ...(cat?.query?.categorymembers || []).map((x) => x.title)])];
    }
    // Con su apellido en el nombre del archivo (en su categoría también hay fotos de rivales y carteles)
    titles = titles.filter((t) => surname.length > 2 && norm(t).includes(surname));
    if (titles.length) add((await fileInfo(titles)).map((f) => candidate(f, 'Commons (de la persona)')));
  }
  // 2) Imagen del artículo de Wikipedia (solo si el artículo es de un luchador: hay muchos homónimos)
  for (const t of [`${name} (fighter)`, name]) {
    const w = await api('en.wikipedia.org', { action: 'query', titles: t, redirects: '1', prop: 'pageimages|description', piprop: 'name' });
    const pg = w?.query?.pages?.[0];
    if (!pg || pg.missing || !/martial|fighter|mma|kickbox|wrestl|boxer|jiu/i.test(pg.description || '')) continue;
    if (pg.pageimage) add((await fileInfo(['File:' + pg.pageimage])).map((f) => norm(f.title).includes(surname) ? candidate(f, 'Wikipedia', 1) : null));
    break;
  }
  // 3) Búsqueda en Commons: nombre completo en el archivo y palabras de MMA (los de una sola palabra, como "Mizuki", no)
  if (norm(name).split(' ').length >= 2) {
    const s = await api('commons.wikimedia.org', { action: 'query', list: 'search', srsearch: `"${name}" (UFC OR MMA OR fighter OR fight)`, srnamespace: '6', srlimit: '15' });
    const titles = (s?.query?.search || []).map((x) => x.title).filter((t) => norm(t).includes(norm(name)));
    if (titles.length) add((await fileInfo(titles)).map((f) => {
      const md = f.extmetadata || {};
      const about = norm([md.ImageDescription?.value, md.Categories?.value, md.ObjectName?.value, f.title].map(strip).join(' '));
      return MMA_WORDS.test(about) ? candidate(f, 'Commons') : null;
    }));
  }
  // 4) Openverse, solo si no hay nada en Commons
  if (!all.length) add(await openverse(name, id).catch(() => []));
  return all.sort((a, b) => score(b) - score(a));
}

// ───────────── Generar las imágenes ─────────────
const hashOf = (e, hero) => crypto.createHash('sha1').update(JSON.stringify([RENDER_V, e.src, e.url || null, e.crop || null, e.blur || [], !!hero])).digest('hex').slice(0, 12);
async function sourceUrl(e) {
  if (e.url) return e.url;
  const [f] = await fileInfo([e.src]);
  return f ? f.thumburl || f.url : null;
}
// Recorte automático: el mayor rectángulo 3:4 del original, colocado donde sharp ve lo más llamativo (la cara, casi siempre)
async function autoCrop(buf) {
  const { width: W, height: H } = await sharp(buf).metadata();
  let w = W, h = Math.round(W * 4 / 3);
  if (h > H) { h = H; w = Math.round(H * 3 / 4); }
  // Retratos muy altos (cuerpo entero): un 3:4 algo más cerrado, para que la cara no quede pequeña
  if (H > W * 1.6) { w = Math.round(W * 0.85); h = Math.round(w * 4 / 3); }
  const { info } = await sharp(buf).resize(w, h, { fit: 'cover', position: sharp.strategy.attention }).toBuffer({ resolveWithObject: true });
  let x = Math.abs(info.cropOffsetLeft || 0), y = Math.abs(info.cropOffsetTop || 0);
  if (h < H) y = Math.max(0, Math.min(y, Math.round(H * 0.12)));   // la cara suele estar arriba: no bajar mucho el recorte
  x = Math.min(x, W - w); y = Math.min(y, H - h);
  return [x / W, y / H, w / W, h / H].map((v) => +v.toFixed(4));
}
async function render(id, e, { hero }) {
  const url = await sourceUrl(e);
  const raw = url && (await download(url));
  if (!raw) throw new Error('no se pudo descargar ' + e.src);
  const buf = await sharp(raw).rotate().toBuffer();   // orientación EXIF
  const { width: W, height: H } = await sharp(buf).metadata();
  if (!e.crop) e.crop = await autoCrop(buf);
  const [cx, cy, cw, ch] = e.crop;
  const box = { left: Math.round(cx * W), top: Math.round(cy * H), width: Math.round(cw * W), height: Math.round(ch * H) };
  box.width = Math.min(box.width, W - box.left); box.height = Math.min(box.height, H - box.top);
  // Base 3:4 a la resolución del original (como mucho 1200x1600): sobre ella se difuminan los logos
  const bw = Math.min(1200, box.width, Math.round(box.height * 3 / 4)), bh = Math.round(bw * 4 / 3);
  let base = await sharp(buf).extract(box).resize(bw, bh, { fit: 'cover', position: 'top' }).toBuffer();
  const layers = [];
  for (const [x, y, w, h] of e.blur || []) {
    const r = { left: Math.max(0, Math.round(x * bw)), top: Math.max(0, Math.round(y * bh)) };
    r.width = Math.max(1, Math.min(bw - r.left, Math.round(w * bw))); r.height = Math.max(1, Math.min(bh - r.top, Math.round(h * bh)));
    // Pixelado fuerte y difuminado: el logo no se puede leer. En dos pasos (sharp solo aplica el último resize de cada cadena)
    const px = Math.max(6, Math.round(Math.min(r.width, r.height) / 4), Math.round(bw * 0.045));
    const small = await sharp(base).extract(r).resize(Math.max(1, Math.round(r.width / px)), Math.max(1, Math.round(r.height / px))).toBuffer();
    const patch = await sharp(await sharp(small).resize(r.width, r.height, { kernel: 'nearest' }).toBuffer()).blur(Math.max(2, px * 0.8)).toBuffer();
    layers.push({ input: patch, left: r.left, top: r.top });
  }
  if (layers.length) base = await sharp(base).composite(layers).toBuffer();
  for (const d of ['public/fighters', 'public/cards', 'public/hero']) fs.mkdirSync(P(d), { recursive: true });
  const F = files(id);
  await sharp(base).resize(...CARD, { fit: 'cover' }).jpeg({ quality: 82, mozjpeg: true }).toFile(F.card);
  // Avatar: el cuadrado de arriba de la carta (cabeza y hombros)
  await sharp(base).extract({ left: 0, top: Math.round(bh * 0.03), width: bw, height: bw }).resize(AVATAR, AVATAR).webp({ quality: 80 }).toFile(F.avatar);
  if (hero) await sharp(base).resize(...HERO, { fit: 'cover' }).jpeg({ quality: 84, mozjpeg: true }).toFile(F.hero);
  e.r = hashOf(e, hero);
  return { lowres: bw < 450 };
}

// ───────────── Prueba sin base de datos: TEST_NAMES="Nombre,Nombre" ─────────────
if (process.env.TEST_NAMES) {
  for (const name of process.env.TEST_NAMES.split(',').map((s) => s.trim())) {
    const c = await findCandidates({ id: norm(name).replace(/ /g, '-'), name }).catch((e) => (console.error(e), []));
    log(`${name}: ${c.length ? c.slice(0, Number(process.env.TOP || 3)).map((x) => `[${score(x).toFixed(1)}] ${x.from} · ${x.src} (${x.w}x${x.h}${x.event ? ', evento' : ''}${x.year ? ', ' + x.year : ''})`).join('  |  ') : 'nada'}`);
  }
  process.exit(0);
}

// ───────────── Luchadores ─────────────
const all = OFFLINE ? JSON.parse(fs.readFileSync(process.env.FIGHTERS_JSON, 'utf8')) : (await db.from('fighters').select('id,name,photo,photo_credit,rank')).data || [];
const byId = Object.fromEntries(all.map((f) => [f.id, f]));
let mainIds = [], cardIds = new Set();
if (!OFFLINE) {
  const ev = (await db.from('events').select('id').neq('status', 'finished').order('starts_at').limit(1)).data?.[0];
  const fights = ev ? (await db.from('fights').select('a,b,status,ord').eq('event_id', ev.id)).data.filter((f) => f.status !== 'cancelled') : [];
  mainIds = fights.filter((f) => f.ord === Math.min(...fights.map((x) => x.ord))).flatMap((f) => [f.a, f.b]);
  cardIds = new Set(fights.flatMap((f) => [f.a, f.b]));
} else if (process.env.MAIN_IDS) mainIds = process.env.MAIN_IDS.split(',');
const only = process.env.ONLY ? process.env.ONLY.split(',').map((s) => s.trim()) : null;
const START = Date.now(), MAX = Number(process.env.MAX_MINUTES || 45) * 60e3;
const deadline = START + MAX;
const deadlineAt = (minLeft) => deadline - minLeft * 60e3;
const setDb = async (id, e) => { if (!OFFLINE) await db.from('fighters').update(e ? { photo: `/fighters/${id}.webp`, photo_credit: e.credit } : { photo: null, photo_credit: null }).eq('id', id); };
const removeFiles = (id) => Object.values(files(id)).forEach((p) => fs.rmSync(p, { force: true }));

// Entradas para las fotos que ya estaban (de cuando no había data/photos.json): mismo archivo, se regenera en alta resolución
for (const f of all) {
  if (manifest[f.id] || !f.photo_credit) continue;
  const m = String(f.photo_credit).match(/commons\.wikimedia\.org\/wiki\/(File(?:%3A|:)[^\s]+)/);
  if (m) manifest[f.id] = { src: decodeURIComponent(m[1]).replace(/_/g, ' '), credit: f.photo_credit, status: 'ok' };
}

// RESEARCH=1: vuelve a buscar para las que ya tienen foto elegida sola y cambia a una claramente mejor
if (process.env.RESEARCH) {
  let changed = 0;
  for (const [id, e] of Object.entries(manifest)) {
    if (e.status === 'keep' || e.blur || !byId[id] || (only && !only.includes(id))) continue;
    if (only == null && Date.now() > deadlineAt(20)) break;
    const c = await findCandidates(byId[id]).catch(() => []);
    if (!c.length || c[0].src === e.src) continue;
    const [fi] = e.src.startsWith('File:') ? await fileInfo([e.src]) : [];
    const cur = fi ? candidate(fi, '') : null;
    if (cur && score(c[0]) < score(cur) + 1.5) continue;
    manifest[id] = { src: c[0].src, ...(c[0].src.startsWith('File:') ? {} : { url: c[0].url }), credit: c[0].credit, status: 'review', from: c[0].from,
      alts: [e.src, ...c.slice(1, 3).map((x) => x.src)].filter((s, i, a) => a.indexOf(s) === i) };
    log(`${byId[id].name}: mejor foto ${c[0].src} (antes ${e.src})`);
    changed++;
    await sleep(800);
  }
  log(`Fotos mejoradas: ${changed}`);
}

// FORCE="id|File:Nombre.jpg|x,y,w,h;…": foto concreta (recorte opcional en fracciones del original)
for (const item of (process.env.FORCE || '').split(';').filter(Boolean)) {
  const [id, file, crop] = item.split('|').map((s) => s.trim());
  const [f] = await fileInfo([file]);
  if (!f) { log(`${id}: no encuentro ${file}`); continue; }
  if (!OK_LICENSE(f.extmetadata?.LicenseShortName?.value)) { log(`${id}: licencia no válida (${f.extmetadata?.LicenseShortName?.value})`); continue; }
  manifest[id] = { src: f.title, credit: commonsCredit(f), status: 'ok', ...(crop ? { crop: crop.split(',').map(Number) } : {}) };
  if (Array.isArray(blocklist[id])) blocklist[id] = blocklist[id].filter((b) => blockKey(b) !== blockKey(f.title));
  log(`${id}: foto puesta a mano (${f.title})`);
}
// BLUR="id|x,y,w,h|x,y,w,h;…": zonas a difuminar en la carta (sustituye las que hubiera; "id|" las quita)
for (const item of (process.env.BLUR || '').split(';').filter(Boolean)) {
  const [id, ...boxes] = item.split('|').map((s) => s.trim());
  if (!manifest[id]) { log(`${id}: no tiene foto`); continue; }
  manifest[id].blur = boxes.filter(Boolean).map((b) => b.split(',').map(Number));
  if (!manifest[id].blur.length) delete manifest[id].blur;
  manifest[id].status = 'ok';
}
// REJECT="id,id": foto equivocada (otra persona, logos imposibles de tapar…): no se vuelve a usar y se busca otra
for (const id of (process.env.REJECT || '').split(',').map((s) => s.trim()).filter(Boolean)) {
  const e = manifest[id];
  if (!e) { log(`${id}: no tenía foto`); continue; }
  blocklist[id] = blocklist[id] === '*' ? '*' : [...new Set([...(Array.isArray(blocklist[id]) ? blocklist[id] : []), blockKey(e.src)])];
  delete manifest[id]; removeFiles(id); await setDb(id, null);
  log(`${byId[id]?.name || id}: foto rechazada (${blockKey(e.src)})`);
}

// ───────────── Búsqueda para los que no tienen foto ─────────────
const missing = all.filter((f) => !manifest[f.id] && blocklist[f.id] !== '*' && (!only || only.includes(f.id)))
  .map((f) => ({ f, k: (cardIds.has(f.id) ? 0 : f.rank != null && !f.nr ? 1 : 2) + Math.random() * 0.5 })).sort((a, b) => a.k - b.k).map((x) => x.f);
if (!process.env.NO_SEARCH) {
  log(`${all.length} luchadores, ${Object.keys(manifest).length} con foto, ${missing.length} sin foto (${missing.filter((f) => cardIds.has(f.id)).length} de la cartelera actual)`);
  let n = 0;
  for (const f of missing) {
    if (Date.now() > deadline - 10 * 60e3) { log('Se acaba el tiempo: el resto, en la próxima búsqueda'); break; }
    await sleep(1000);
    const c = await findCandidates(f).catch((e) => (console.error(f.name, e.message), []));
    if (!c.length) continue;
    manifest[f.id] = { src: c[0].src, ...(c[0].src.startsWith('File:') ? {} : { url: c[0].url }), credit: c[0].credit, status: 'review', from: c[0].from,
      alts: c.slice(1, 4).map((x) => x.src) };
    n++;
  }
  log(`Fotos nuevas encontradas: ${n}`);
}

// ───────────── Generar lo que haga falta ─────────────
const done = [], failed = [];
for (const [id, e] of Object.entries(manifest)) {
  if (only && !only.includes(id)) continue;
  if (e.status === 'keep') continue;
  if (!byId[id]) continue;   // luchador que ya no está en la base de datos
  const hero = mainIds.includes(id);
  const F = files(id);
  const fresh = e.r === hashOf(e, hero) && fs.existsSync(F.card) && fs.existsSync(F.avatar) && (!hero || fs.existsSync(F.hero));
  const dbOk = byId[id].photo === `/fighters/${id}.webp` && byId[id].photo_credit === e.credit;
  if (fresh && !process.env.RERENDER) { if (!dbOk) await setDb(id, e); continue; }   // generada en local: falta apuntarla
  if (Date.now() > deadline) { log('Se acaba el tiempo: el resto se genera en la próxima'); break; }
  try {
    const { lowres } = await render(id, e, { hero });
    if (!dbOk) await setDb(id, e);
    done.push({ id, e, lowres });
  } catch (err) { failed.push(`${byId[id].name} (${err.message})`); }
  await sleep(300);
}
// Foto apuntada en la base de datos sin entrada en data/photos.json (rechazada en local): se quita, para que no salga rota
for (const f of all) if (f.photo && !manifest[f.id] && !fs.existsSync(files(f.id).avatar)) await setDb(f.id, null);
saveAll();
log(`Imágenes generadas: ${done.length}${failed.length ? ` · fallos: ${failed.join(', ')}` : ''}`);

// Resumen para revisar a mano (otra persona, logos de la promotora): en la página del workflow
const toReview = done.filter((x) => x.e.status === 'review');
if (process.env.GITHUB_STEP_SUMMARY && toReview.length) {
  const raw = `https://raw.githubusercontent.com/${process.env.GITHUB_REPOSITORY}/main/public/cards`;
  const rows = toReview.map(({ id, e, lowres }) => `| <img src="${raw}/${id}.jpg" width="90"> | **${byId[id].name}** \`${id}\`${cardIds.has(id) ? ' · cartelera' : ''}${EVENT_WORDS.test(e.src) ? ' · ⚠️ mira si sale algún logo' : ''}${lowres ? ' · baja resolución' : ''} | ${e.from || ''} | [origen](${e.credit.split(' · ').pop()}) |`);
  fs.appendFileSync(process.env.GITHUB_STEP_SUMMARY, `## Fotos nuevas: revísalas\nSi alguna es de otra persona, lanza el workflow con su id en **reject**. Si sale un logo, ponle una zona en **blur** (\`id|x,y,w,h\`, fracciones de la carta).\n\n| Carta | Luchador | Fuente | Licencia |\n|---|---|---|---|\n${rows.join('\n')}\n`);
}
if (process.env.FOUND_FILE) fs.writeFileSync(process.env.FOUND_FILE, toReview.map((x) => byId[x.id].name).join(', '));
