// Fotos con licencia de uso comercial para los luchadores que no tienen (todos los de la base de datos; primero los de la cartelera actual).
// Lo ejecuta el workflow "Fotos de luchadores" cada 6 horas y al cargar una cartelera nueva (hace commit de las imágenes).
// Fuentes, por orden (se queda con la primera que encuentre):
//   1) Wikidata: la persona con ocupación "luchador de MMA" (P106=Q11607585) con ese nombre o alias → su imagen (P18)
//   2) Commons: archivos marcados como "representa a" esa persona (P180) y los de su categoría (P373)
//   3) Imagen del artículo de Wikipedia en inglés (solo si el artículo es de un luchador)
//   4) Búsqueda en Commons con el nombre completo en el archivo y palabras de MMA en la descripción
//   5) Openverse (Flickr y otros): nombre completo en el título y palabras de MMA en título o etiquetas
// Solo licencias CC BY, CC BY-SA, CC0 o dominio público. Guarda public/fighters/<id>.webp (80x80), public/cards/<id>.jpg (300x360)
// y public/hero/<id>.jpg (estelar), y apunta la foto y el crédito en la base de datos.
// Fotos rechazadas: data/photo-blocklist.json ({ "id": ["File:...", "https://..."] } o { "id": "*" } para no buscarle más).
// Variables: FORCE (fotos concretas), HERO, REJECT (ids cuya foto actual está mal: se quita y se busca otra), ONLY (ids).
import fs from 'node:fs';
import { createClient } from '@supabase/supabase-js';
const sharp = process.env.TEST_NAMES ? null : (await import('sharp')).default;   // en la prueba no hace falta

const db = createClient(process.env.SUPABASE_URL || 'https://vizqrxhulaqzehtlnvpx.supabase.co', process.env.SUPABASE_SERVICE_KEY, { auth: { persistSession: false } });
const log = (m) => console.log(process.env.GITHUB_ACTIONS ? '::notice::' + m : m);
const UA = { 'User-Agent': 'LigaKO/1.0 (fantasy MMA entre amigos; https://github.com/lucasjimenezmartinez1-KO/ligako)' };
const norm = (s) => String(s || '').normalize('NFD').replace(/[̀-ͯ]/g, '').toLowerCase().replace(/[^a-z ]/g, ' ').replace(/\s+/g, ' ').trim();
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
// Solo palabras propias de las MMA: con "boxing", "judo" o "wrestling" salían boxeadores y judokas que se llaman igual
const MMA_WORDS = /\b(mma|ufc|mixed martial|octagon|bellator|pfl|fight night|cage warriors|lfa|ksw|one championship)\b/;
const TWO_PEOPLE = /\b(vs|versus|and|with|y|e|und|contre|face ?off)\b/;
const twoPeople = (title) => /&/.test(title) || TWO_PEOPLE.test(norm(String(title).replace(/\.[a-z]+$/i, '')));   // "Jake Matthews & Jon Jones"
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

// ───────────── Fotos rechazadas ─────────────
const BLOCK_FILE = new URL('../data/photo-blocklist.json', import.meta.url);
const blocklist = fs.existsSync(BLOCK_FILE) ? JSON.parse(fs.readFileSync(BLOCK_FILE, 'utf8')) : {};
const blockKey = (s) => decodeURIComponent(String(s || '')).replace(/^https?:\/\/commons\.wikimedia\.org\/wiki\//, '').replace(/_/g, ' ').replace(/^File%3A/i, 'File:').trim();
// "nocard": la foto vale para el avatar pequeño, pero en grande se ve el logo de la promotora: sin carta ni portada
const noCard = (id) => blocklist[id] === 'nocard';
const blocked = (id, src) => blocklist[id] === '*' || (Array.isArray(blocklist[id]) && blocklist[id].some((b) => blockKey(b) === blockKey(src)));
const saveBlocklist = () => fs.writeFileSync(BLOCK_FILE, JSON.stringify(blocklist, null, 2) + '\n');

// ───────────── Commons ─────────────
async function fileInfo(titles) {
  const out = [];
  for (let i = 0; i < titles.length; i += 40) {
    const d = await api('commons.wikimedia.org', { action: 'query', titles: titles.slice(i, i + 40).join('|'), prop: 'imageinfo', iiprop: 'url|extmetadata|size|mime', iiurlwidth: '900' });
    out.push(...(d?.query?.pages || []).filter((p) => p.imageinfo?.[0]).map((p) => ({ title: p.title, ...p.imageinfo[0] })));
  }
  return out;
}
const commonsCredit = (f) => {
  const md = f.extmetadata || {};
  return `${strip(md.Artist?.value) || 'Autor desconocido'} · ${md.LicenseShortName?.value} · https://commons.wikimedia.org/wiki/${encodeURIComponent(f.title.replace(/ /g, '_'))}`;
};
// Archivo válido: licencia comercial, imagen de tamaño suficiente. strict = además nombre completo en el archivo y palabras de MMA.
function usable(f, name, { strict }) {
  const md = f.extmetadata || {};
  if (!OK_LICENSE(md.LicenseShortName?.value) || !/jpe?g|png|webp/.test(f.mime) || f.width < 250 || f.height < 250 || twoPeople(f.title)) return null;
  if (strict) {
    // Nombre completo en el archivo; los de una sola palabra ("Mizuki") son demasiado ambiguos
    if (norm(name).split(' ').length < 2 || !norm(f.title).includes(norm(name))) return null;
    const about = norm([md.ImageDescription?.value, md.Categories?.value, md.ObjectName?.value, f.title].map(strip).join(' '));
    if (!MMA_WORDS.test(about)) return null;
  }
  return { url: f.thumburl || f.url, credit: commonsCredit(f), src: f.title, from: 'Commons' };
}
// De varios archivos de la persona, el mejor: con su apellido en el nombre, sin otra persona, vertical y grande
function pickBest(files, names, id) {
  const surnames = [norm(names[0]).split(' ').pop()].filter((s) => s.length > 2);   // el apellido con el que la tenemos
  const score = (f) => {
    const t = norm(f.title.replace(/\.[a-z]+$/i, ''));
    return (surnames.some((s) => t.includes(s)) ? 4 : 0) + (TWO_PEOPLE.test(t) ? -5 : 0) + (f.height >= f.width * 0.9 ? 2 : 0) + (/cropped/i.test(f.title) ? 1 : 0) + Math.min(f.width, 1500) / 1500;
  };
  // Con su apellido en el nombre del archivo y sin otra persona (score >= 4)
  return files.filter((f) => !blocked(id, f.title) && usable(f, '', { strict: false }) && score(f) >= 4).sort((a, b) => score(b) - score(a))[0] || null;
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
  // Mismo nombre (etiqueta o alias en cualquier idioma); si no, un único resultado con el mismo apellido
  // Su nombre principal tiene que llevar el mismo apellido: un alias no basta ("Gabriel Santos" es alias de Gabriel Gonzaga)
  const cands = ents.filter((x) => Object.values(x.labels || {}).some((l) => norm(l.value).split(' ').pop() === last));
  const e = cands.find((x) => names(x).some((v) => norm(v) === n)) || (cands.length === 1 ? cands[0] : null);
  if (!e) return null;
  const claim = (p) => (e.claims?.[p] || []).filter((c) => c.rank !== 'deprecated').map((c) => c.mainsnak?.datavalue?.value).filter(Boolean);
  return { q: e.id, names: [name, ...names(e)], image: claim('P18'), category: claim('P373')[0] || null };
}

// ───────────── Openverse (Flickr y otros) ─────────────
let openverseLeft = Number(process.env.OPENVERSE_MAX || 40);   // el acceso sin clave tiene un límite diario
async function openverse(name, id) {
  if (openverseLeft-- <= 0) return null;
  const d = await getJson('https://api.openverse.org/v1/images/?' + new URLSearchParams({ q: `"${name}"`, license: 'by,by-sa,cc0,pdm', page_size: '20' }));
  for (const x of d?.results || []) {
    if (/wikimedia/i.test(x.source || '') || blocked(id, x.foreign_landing_url)) continue;   // Commons ya se ha mirado
    const title = norm(x.title), tags = norm((x.tags || []).map((t) => t.name).join(' '));
    if (norm(name).split(' ').length < 2 || !title.includes(norm(name)) || twoPeople(x.title || '') || !MMA_WORDS.test(title + ' ' + tags)) continue;
    if ((x.width && x.width < 250) || (x.height && x.height < 250) || !/^(by|by-sa|cc0|pdm)$/.test(x.license)) continue;
    const lic = x.license === 'pdm' ? 'Dominio público' : x.license === 'cc0' ? 'CC0' : `CC ${x.license.toUpperCase()} ${x.license_version || ''}`.trim();
    return { url: x.url, credit: `${strip(x.creator) || 'Autor desconocido'} · ${lic} · ${x.foreign_landing_url}`, src: x.foreign_landing_url, from: `Openverse (${x.source})` };
  }
  return null;
}

async function findPhoto(f) {
  const { id, name, photo_credit: credit } = f;
  // 0) Si ya tiene foto con crédito de Commons, el mismo archivo (para que carta y crédito coincidan)
  const m = String(credit || '').match(/commons\.wikimedia\.org\/wiki\/(File(?:%3A|:)[^\s]+)/);
  if (m) { const [fi] = await fileInfo([decodeURIComponent(m[1]).replace(/_/g, ' ')]); if (fi && !blocked(id, fi.title)) return { url: fi.thumburl || fi.url, credit, src: fi.title, from: 'Commons (la misma)', same: true }; }
  // 1) Wikidata: imagen principal de la persona
  const wd = await wikidataPerson(name).catch(() => null);
  if (wd) {
    const imgs = (await fileInfo(wd.image.map((t) => 'File:' + t))).filter((fi) => !blocked(id, fi.title));
    const u = imgs.map((fi) => usable(fi, name, { strict: false })).find(Boolean);
    if (u) return { ...u, from: 'Wikidata' };
    // 2) Commons: archivos que la representan y los de su categoría
    const dep = await api('commons.wikimedia.org', { action: 'query', list: 'search', srsearch: `haswbstatement:P180=${wd.q}`, srnamespace: '6', srlimit: '30' });
    let titles = (dep?.query?.search || []).map((x) => x.title);
    if (wd.category) {
      const cat = await api('commons.wikimedia.org', { action: 'query', list: 'categorymembers', cmtitle: 'Category:' + wd.category, cmtype: 'file', cmlimit: '50' });
      titles = [...new Set([...titles, ...(cat?.query?.categorymembers || []).map((x) => x.title)])];
    }
    if (titles.length) {
      const best = pickBest(await fileInfo(titles), wd.names, id);
      if (best) return { ...usable(best, name, { strict: false }), from: 'Commons (de la persona)' };
    }
  }
  // 3) Imagen del artículo de Wikipedia (solo si el artículo es de un luchador: hay muchos homónimos)
  for (const t of [`${name} (fighter)`, name]) {
    const w = await api('en.wikipedia.org', { action: 'query', titles: t, redirects: '1', prop: 'pageimages|description', piprop: 'name' });
    const pg = w?.query?.pages?.[0];
    if (!pg || pg.missing || !/martial|fighter|mma|kickbox|wrestl|boxer|jiu/i.test(pg.description || '')) continue;
    if (pg.pageimage) { const [fi] = await fileInfo(['File:' + pg.pageimage]); const u = fi && !blocked(id, fi.title) && usable(fi, name, { strict: true }); if (u) return { ...u, from: 'Wikipedia' }; }
    break;
  }
  // 4) Búsqueda en Commons
  const s = await api('commons.wikimedia.org', { action: 'query', list: 'search', srsearch: `"${name}" (UFC OR MMA OR fighter OR fight)`, srnamespace: '6', srlimit: '10' });
  const titles = (s?.query?.search || []).map((x) => x.title).filter((t) => !blocked(id, t));
  if (titles.length) {
    const infos = await fileInfo(titles);
    for (const t of titles) { const fi = infos.find((x) => x.title === t); const u = fi && usable(fi, name, { strict: true }); if (u) return u; }
  }
  // 5) Openverse
  return openverse(name, id).catch(() => null);
}

async function download(url) {
  const r = await fetch(url, { headers: UA, signal: AbortSignal.timeout(40000) }).catch(() => null);
  return r?.ok ? Buffer.from(await r.arrayBuffer()) : null;
}
async function writeImages(id, buf, { avatar, card, hero }) {
  for (const d of ['public/fighters', 'public/cards', 'public/hero']) fs.mkdirSync(d, { recursive: true });
  if (avatar) await sharp(buf).rotate().resize(80, 80, { fit: 'cover', position: sharp.strategy.attention }).webp({ quality: 80 }).toFile(`public/fighters/${id}.webp`);
  if (card) await sharp(buf).rotate().resize(300, 360, { fit: 'cover', position: sharp.strategy.attention }).jpeg({ quality: 84 }).toFile(`public/cards/${id}.jpg`);
  if (hero) await sharp(buf).rotate().resize(360, 480, { fit: 'cover', position: sharp.strategy.attention }).jpeg({ quality: 86 }).toFile(`public/hero/${id}.jpg`);
}

// ───────────── Prueba sin base de datos: TEST_NAMES="Nombre,Nombre" (solo muestra lo que encontraría) ─────────────
if (process.env.TEST_NAMES) {
  for (const name of process.env.TEST_NAMES.split(',').map((s) => s.trim())) {
    const p = await findPhoto({ id: norm(name).replace(/ /g, '-'), name }).catch((e) => ({ from: 'ERROR ' + e.message }));
    log(`${name}: ${p ? `${p.from} · ${p.src} · ${p.credit}` : 'nada'}`);
  }
  process.exit(0);
}

// ───────────── Foto concreta: FORCE="id|File:Nombre.jpg|x,y,w,h;..." (recorte opcional en fracciones 0–1 del original) ─────────────
if (process.env.FORCE) {
  for (const item of process.env.FORCE.split(';').filter(Boolean)) {
    const [id, file, box] = item.split('|');
    const [f] = await fileInfo([file]);
    if (!f) { log(`${id}: no encuentro ${file}`); continue; }
    const lic = f.extmetadata?.LicenseShortName?.value;
    if (!OK_LICENSE(lic)) { log(`${id}: licencia no válida (${lic})`); continue; }
    let img = sharp(await download(f.thumburl || f.url));
    const meta = await img.metadata();
    if (box) { const [x, y, w, h] = box.split(',').map(Number); img = sharp(await img.extract({ left: Math.round(x * meta.width), top: Math.round(y * meta.height), width: Math.round(w * meta.width), height: Math.round(h * meta.height) }).toBuffer()); }
    const buf = await img.toBuffer();
    await writeImages(id, buf, { avatar: true, card: true, hero: fs.existsSync(`public/hero/${id}.jpg`) || process.env.HERO?.split(',').includes(id) });
    await db.from('fighters').update({ photo: `/fighters/${id}.webp`, photo_credit: commonsCredit(f) }).eq('id', id);
    if (Array.isArray(blocklist[id])) { blocklist[id] = blocklist[id].filter((b) => blockKey(b) !== blockKey(f.title)); saveBlocklist(); }
    if (noCard(id)) { delete blocklist[id]; saveBlocklist(); }   // foto puesta a mano (con recorte): ya puede tener carta
    log(`${id}: foto puesta (${f.title})`);
  }
  process.exit(0);
}

// ───────────── Foto equivocada: REJECT="id,id" → se quita, no se vuelve a usar y se busca otra ─────────────
if (process.env.REJECT) {
  const ids = process.env.REJECT.split(',').map((s) => s.trim()).filter(Boolean);
  const rows = (await db.from('fighters').select('id,name,photo_credit').in('id', ids)).data || [];
  for (const id of ids) {
    const r = rows.find((x) => x.id === id);
    if (!r) { log(`${id}: no existe`); continue; }
    const src = String(r.photo_credit || '').split(' · ').pop();
    if (src) { blocklist[id] = blocklist[id] === '*' ? '*' : [...new Set([...(Array.isArray(blocklist[id]) ? blocklist[id] : []), blockKey(src)])]; }
    for (const p of [`public/fighters/${id}.webp`, `public/cards/${id}.jpg`, `public/hero/${id}.jpg`]) fs.rmSync(p, { force: true });
    await db.from('fighters').update({ photo: null, photo_credit: null }).eq('id', id);
    log(`${r.name}: foto quitada${src ? ` (${blockKey(src)} no se volverá a usar)` : ''}`);
  }
  saveBlocklist();
}

// ───────────── Búsqueda de los que no tienen foto ─────────────
const ev = (await db.from('events').select('id').neq('status', 'finished').order('starts_at').limit(1)).data?.[0];
const fights = ev ? (await db.from('fights').select('a,b,status,ord').eq('event_id', ev.id)).data.filter((f) => f.status !== 'cancelled') : [];
const mainIds = fights.filter((f) => f.ord === Math.min(...fights.map((x) => x.ord))).flatMap((f) => [f.a, f.b]);
const cardIds = new Set(fights.flatMap((f) => [f.a, f.b]));
const all = (await db.from('fighters').select('id,name,photo,photo_credit,rank')).data || [];
const only = process.env.ONLY ? process.env.ONLY.split(',').map((s) => s.trim()) : null;
const needs = (f) => !f.photo || !fs.existsSync(`public/fighters/${f.id}.webp`) || (!noCard(f.id) && (!fs.existsSync(`public/cards/${f.id}.jpg`) || (mainIds.includes(f.id) && !fs.existsSync(`public/hero/${f.id}.jpg`))));
const missing = all.filter((f) => (!only || only.includes(f.id)) && blocklist[f.id] !== '*' && needs(f))
  // Primero los de la cartelera actual, después los clasificados y el resto (en orden distinto cada vez, por si se corta)
  .map((f) => ({ f, k: (cardIds.has(f.id) ? 0 : f.rank != null ? 1 : 2) + Math.random() * 0.5 }))
  .sort((a, b) => a.k - b.k).map((x) => x.f);
log(`${all.length} luchadores, ${missing.length} sin foto o sin carta (${missing.filter((f) => cardIds.has(f.id)).length} de la cartelera actual)`);

const found = [], notFound = [];
const deadline = Date.now() + Number(process.env.MAX_MINUTES || 45) * 60e3;
for (const f of missing) {
  if (Date.now() > deadline) { log('Se acaba el tiempo: el resto, en la próxima búsqueda'); break; }
  await sleep(1200);
  const p = await findPhoto(f).catch((e) => { console.error(f.name, e.message); return null; });
  const buf = p && (await download(p.url));
  if (!buf) { notFound.push(f.name); continue; }
  // Nunca se sobrescribe una carta o portada que ya existe (algunas están retocadas a mano: logos tapados)
  // Avatar, carta y portada siempre de la foto del crédito: si la carta sale de otra foto, se cambian también avatar y crédito
  const newCard = !noCard(f.id) && !fs.existsSync(`public/cards/${f.id}.jpg`);
  const newAvatar = !f.photo || !fs.existsSync(`public/fighters/${f.id}.webp`) || (newCard && !p.same);
  const newHero = !noCard(f.id) && mainIds.includes(f.id) && !fs.existsSync(`public/hero/${f.id}.jpg`) && (p.same || newCard);
  if (!newAvatar && !newCard && !newHero) { notFound.push(f.name); continue; }
  try {
    await writeImages(f.id, buf, { avatar: newAvatar, card: newCard, hero: newHero });
  } catch (e) { console.error(f.name, e.message); notFound.push(f.name); continue; }
  if (newAvatar) await db.from('fighters').update({ photo: `/fighters/${f.id}.webp`, photo_credit: p.credit }).eq('id', f.id);
  found.push({ ...f, ...p, onCard: cardIds.has(f.id) });
}
log(`Con foto nueva: ${found.map((x) => `${x.name} (${x.from})`).join(', ') || 'ninguno'}`);
log(`Sin foto con licencia: ${notFound.length} (${notFound.slice(0, 40).join(', ')}${notFound.length > 40 ? '…' : ''})`);

// Resumen para revisar a mano (homónimos y logos de la promotora): en la página del workflow y para el commit
if (process.env.GITHUB_STEP_SUMMARY && found.length) {
  // Fotos de eventos, ruedas de prensa o pesajes: es fácil que salga el logo de la promotora
  const logoRisk = (x) => /ufc|press conference|weigh|octagon|fight night|freedom 250|event/i.test(`${x.src} ${x.url}`);
  const rows = found.map((x) => `| <img src="${x.url}" width="90"> | **${x.name}** \`${x.id}\`${x.onCard ? ' · cartelera' : ''}${logoRisk(x) ? ' · ⚠️ mira si sale algún logo' : ''} | ${x.from} | [origen](${x.credit.split(' · ').pop()}) |`);
  fs.appendFileSync(process.env.GITHUB_STEP_SUMMARY, `## Fotos nuevas: revísalas\nSi alguna es de otra persona o lleva logos, vuelve a lanzar el workflow con su id en **reject** (o pon la buena con **force**, con recorte si hace falta).\n\n| Foto | Luchador | Fuente | Licencia |\n|---|---|---|---|\n${rows.join('\n')}\n`);
}
if (process.env.FOUND_FILE) fs.writeFileSync(process.env.FOUND_FILE, found.map((x) => x.name).join(', '));
