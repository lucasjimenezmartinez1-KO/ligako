// Actualizador automático de Liga KO. Lo ejecuta GitHub Actions; no hace falta tocar nada a mano.
// - Antes del evento: cierra mercados vencidos y sigue los cambios de cartelera (peleas caídas y sustitutos).
// - Durante el evento: lee resultados y estadísticas de ESPN y calcula los puntos.
// - Al terminar: lee los bonos de la noche de Wikipedia; el lunes siguiente liquida el evento (venta automática y dinero).
// Variables: SUPABASE_SERVICE_KEY (obligatoria), SUPABASE_URL. Opcional: EVENT_ID, FORCE=1, DRY=1.
import { createClient } from '@supabase/supabase-js';
import { writeFileSync, readFileSync, existsSync } from 'node:fs';
import { oddsProb, fightPrizes } from './pricing.js';
import { scoreFighter } from '../shared/scoring.js';
import { expectedPoints, rawPrice } from './pricing.js';
import { fetchBonusLines, parseBonuses, fetchDeductionLines, parseDeductions, fetchWeightLines, parseWeightMisses } from './bonuses.js';
import { substitute } from './substitute.js';
import { loadNextEvent, DIV } from './next-event.js';
import { recordsFor, espnRecords, norm as nrm } from './records.js';
import { fetchWikiCard, saysOut, isTitleNote } from './wiki-card.js';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

// Estado entre lecturas de la misma ejecución continua (el workflow repite live.js cada minuto en el mismo equipo)
const STATE_DIR = process.env.STATE_DIR || tmpdir();
const readState = (name) => { try { return JSON.parse(readFileSync(join(STATE_DIR, name), 'utf8')); } catch { return {}; } };
const writeState = (name, v) => { try { writeFileSync(join(STATE_DIR, name), JSON.stringify(v)); } catch { /* sin estado */ } };

const SUPABASE_URL = process.env.SUPABASE_URL || 'https://vizqrxhulaqzehtlnvpx.supabase.co';
const { SUPABASE_SERVICE_KEY } = process.env;
const DRY = process.env.DRY === '1';
if (!SUPABASE_SERVICE_KEY) { console.log('::error::Falta el secreto SUPABASE_SERVICE_KEY'); process.exit(1); }
const log = (m) => console.log(process.env.GITHUB_ACTIONS ? '::notice::' + m : m);
const db = createClient(SUPABASE_URL, SUPABASE_SERVICE_KEY, { auth: { persistSession: false } });

const SITE = 'https://site.api.espn.com/apis/site/v2/sports/mma/ufc/scoreboard';
const CORE = 'https://sports.core.api.espn.com/v2/sports/mma/leagues/ufc';
const norm = (s) => s.normalize('NFD').replace(/[̀-ͯ]/g, '').toLowerCase().replace(/[^a-z ]/g, ' ').replace(/\s+/g, ' ').trim();
const tokens = (s) => norm(s).split(' ').filter((t) => t.length > 1 && t !== 'jr');
const slug = (s) => norm(s).replace(/ /g, '-');

async function get(url) {
  for (let i = 0; i < 3; i++) {
    const sep = url.includes('?') ? '&' : '?';
    const r = await fetch(url.replace('http://', 'https://') + sep + '_=' + Date.now(), { headers: { 'User-Agent': 'Mozilla/5.0 LigaKO', 'Cache-Control': 'no-cache' }, signal: AbortSignal.timeout(15000) }).catch(() => null);
    if (r?.ok) return r.json();
    await new Promise((z) => setTimeout(z, 1500 * (i + 1)));
  }
  throw new Error('No se pudo leer ' + url);
}
async function q(p) { const { data, error } = await p; if (error) throw new Error(error.message); return data; }
async function rpc(fn, args) {
  if (DRY) return;
  const { error } = await db.rpc(fn, args);
  if (error) log(`Error en ${fn}: ${error.message}`);
}

// ¿Es este luchador de ESPN el mismo que el nuestro? (apellido o dos palabras en común)
function same(espnName, ours) {
  const a = tokens(espnName), b = tokens(ours);
  if (!a.length || !b.length) return false;
  if (a[a.length - 1] === b[b.length - 1]) return true;
  return a.filter((t) => b.includes(t)).length >= 2;
}
// Coincidencia estricta para buscar en toda la base de luchadores
const strict = (espnName, ours) => norm(espnName) === norm(ours) || tokens(espnName).filter((t) => tokens(ours).includes(t)).length >= 2;

function mapMethod(res) {
  const t = `${res?.name || ''} ${res?.displayName || ''} ${res?.shortDisplayName || ''}`.toLowerCase();
  if (/\bdq\b|disqual/.test(t)) return { method: 'DQ' };
  if (/ko|tko/.test(t)) return { method: 'KO' };
  if (/sub/.test(t)) return { method: 'SUB' };
  if (/split/.test(t)) return { method: 'DEC', decision: 'SD' };
  if (/major/.test(t)) return { method: 'DEC', decision: 'MD' };
  if (/dec|unan/.test(t)) return { method: 'DEC', decision: 'UD' };
  return { method: 'DEC', decision: 'SD' };
}

const toSec = (s) => { const [m, x] = String(s || '0:00').split(':').map(Number); return (m || 0) * 60 + (x || 0); };

async function statsFor(espnEvent, compId, athleteId) {
  try {
    const d = await get(`${CORE}/events/${espnEvent}/competitions/${compId}/competitors/${athleteId}/statistics`);
    const v = {}; const all = (d.splits?.categories || []).flatMap((c) => c.stats || []);
    all.forEach((s) => (v[s.name] = s.value ?? Number(s.displayValue)));
    return { sig: v.sigStrikesLanded || 0, kd: v.knockDowns || 0, td: v.takedownsLanded || 0, sub: v.submissions || 0,
      ctrl: toSec(all.find((s) => s.name === 'timeInControl')?.displayValue) };
  } catch { return null; }
}

const matchComp = (comps, f, F) => comps.find((c) => {
  const n = c.competitors.map((x) => x.athlete?.displayName || '');
  return (same(n[0], F[f.a].name) && same(n[1], F[f.b].name)) || (same(n[0], F[f.b].name) && same(n[1], F[f.a].name));
});
const isCancelled = (c) => /cancel|postpon/i.test(`${c.status?.type?.name || ''} ${c.status?.type?.description || ''}`);

// ───────────── Cambios de cartelera (antes del evento) ─────────────
async function syncCard(ev, fights, F, espnEv, recheck) {
  const comps = espnEv.competitions || [];
  if (comps.length < 6) return;   // cartelera incompleta en ESPN: no tocamos nada
  let wikiCard;   // solo se lee si hace falta la división de una pelea nueva
  const active = fights.filter((f) => f.status !== 'cancelled');

  const cnames = (c) => c.competitors.map((x) => x.athlete?.displayName || '');
  for (const f of active) {
    const c = matchComp(comps, f, F);
    if (c && f.manual) { f.manual = false; if (!DRY) await q(db.from('fights').update({ manual: false }).eq('id', f.id)); }
    if (!c && f.manual) { log(`${F[f.a].name} vs ${F[f.b].name}: cambio hecho a mano, ESPN aún no lo tiene`); continue; }
    // Sustituto: ESPN tiene a uno de los dos contra otro luchador que no está en ninguna pelea nuestra
    const sub = !c && comps.find((x) => !isCancelled(x) && !cnames(x).some((n) => !n || /tba/i.test(n)) &&
      [f.a, f.b].filter((id) => cnames(x).some((n) => strict(n, F[id].name))).length === 1 &&
      cnames(x).filter((n) => !active.some((g) => [g.a, g.b].some((id) => strict(n, F[id].name)))).length === 1);
    if (sub) {
      const stay = [f.a, f.b].find((id) => cnames(sub).some((n) => strict(n, F[id].name)));
      const out = stay === f.a ? f.b : f.a;
      const inName = cnames(sub).find((n) => !strict(n, F[stay].name));
      log(`Sustituto: ${inName} entra por ${F[out].name} contra ${F[stay].name}`);
      if (!DRY) {
        const nid = await substitute(db, f, out, inName, { log });
        const nf = (await q(db.from('fighters').select('*').eq('id', nid)))[0]; if (nf) F[nid] = nf;
        if (f.a === out) f.a = nid; else f.b = nid;
      }
      continue;
    }
    if (!c || isCancelled(c)) {
      // Se lee de nuevo antes de anularla: una respuesta incompleta de ESPN no debe tumbar una pelea
      if (!c && recheck) { const fresh = await recheck(); if (!fresh || matchComp(fresh, f, F)) { log(`${F[f.a].name} vs ${F[f.b].name}: ESPN no la tenía en una lectura, pero sí en la siguiente`); continue; } }
      log(`Se cae ${F[f.a].name} vs ${F[f.b].name}: se devuelve el dinero`);
      await rpc('cancel_fight', { p_fight: f.id });
      f.status = 'cancelled';
    }
  }

  const still = fights.filter((f) => f.status !== 'cancelled');
  let ord = Math.max(0, ...fights.map((f) => f.ord));
  for (const c of comps) {
    if (isCancelled(c) || fights.some((f) => matchComp([c], f, F))) continue;   // también las ya caídas: no se vuelven a añadir
    // Con alguno de los dos ya en otra pelea nuestra (p. ej. un cambio hecho a mano que ESPN aún no tiene): no se añade
    if (still.some((f) => [f.a, f.b].some((id) => cnames(c).some((n) => strict(n, F[id].name))))) continue;
    const names = c.competitors.map((x) => x.athlete?.displayName || '');
    if (names.some((n) => !n || /tba/i.test(n))) continue;
    // Buscar (o dar de alta) a los dos luchadores
    const ids = [];
    for (const n of names) {
      let f = Object.values(F).find((x) => strict(n, x.name));
      if (!f) {
        f = { id: slug(n), name: n, rank: 16, nr: true, division: null, photo: null, photo_credit: null };
        F[f.id] = f; f.isNew = true;
      }
      ids.push(f.id);
    }
    // División y parte de la cartelera: las de la pelea caída de uno de los dos, si la hay
    const prev = fights.find((f) => f.status === 'cancelled' && (ids.includes(f.a) || ids.includes(f.b)));
    // Si no: la de ESPN para esa pelea, la de Wikipedia o la que ya tenga uno de los dos
    const divOf = (s) => DIV[String(s || '').toLowerCase().replace(/^women'?s /, 'w ').replace(/ bout$/, '').trim()] || DIV[String(s || '').toLowerCase().trim()] || null;
    let division = prev?.division || divOf(c.type?.abbreviation) || divOf(c.type?.text);
    if (!division) {
      wikiCard ??= await fetchWikiCard([ev.wiki, ev.id < 1000 ? `UFC ${ev.id}` : null]).catch(() => null) || false;
      const wb = wikiCard && wikiCard.bouts.find((b) => (b.a.some((n) => same(n, names[0])) && b.b.some((n) => same(n, names[1]))) || (b.a.some((n) => same(n, names[1])) && b.b.some((n) => same(n, names[0]))));
      division = divOf(wb?.division);
    }
    division ||= ids.map((id) => F[id].division).find(Boolean);
    if (!division) { log(`Pelea nueva ${names.join(' vs ')}: no sé la división, se ignora`); continue; }
    for (const id of ids) if (F[id].isNew) {
      F[id].division = division; delete F[id].isNew;
      if (!DRY) await q(db.from('fighters').upsert({ id, name: F[id].name, division, rank: 16, nr: true }));
    }
    ord += 1;
    // Parte de la cartelera: la de su bloque de horario en ESPN; si ESPN no lo deja claro, la de la pelea caída
    const nf = { id: `${ev.id}-${String(ord).padStart(2, '0')}`, event_id: ev.id, ord, slot: espnSlot(c, comps) || prev?.slot || 'Preliminares',
      a: ids[0], b: ids[1], division, title: false, rounds: 3, part_at: c.date ? new Date(c.date).toISOString() : null };
    const rank = Object.fromEntries(Object.values(F).map((x) => [x.id, x.rank]));
    const exp = expectedPoints([{ ...nf, pA: 0.5 }], rank);
    nf.prizes = fightPrizes({ ...nf, pA: 0.5 });   // premios de las predicciones (por si es de la cartelera principal)
    log(`Pelea nueva: ${names.join(' vs ')} (${nf.slot}). Sale al mercado`);
    if (!DRY) {
      await q(db.from('fights').upsert(nf));
      await q(db.from('event_fighters').upsert(ids.map((id) => ({ event_id: ev.id, fighter_id: id, exp: +exp[id].toFixed(1), raw: +rawPrice(exp[id], rank[id]).toFixed(3) }))));
      await rpc('add_fight_to_markets', { p_fight: nf.id });
    }
    fights.push({ ...nf, status: 'scheduled' });   // syncSlots la coloca en su orden en esta misma lectura
  }
}

// ───────────── Parte de la cartelera y orden según ESPN ─────────────
// ESPN agrupa las peleas por la hora de inicio de cada parte: la última hora es la cartelera principal,
// la primera (si hay tres) las primeras preliminares y el resto las preliminares. El orden de ESPN va de la primera pelea a la estelar.
const MAIN_SLOTS = ['Estelar', 'Coestelar', 'Cartelera principal'];
function espnSlot(c, comps) {
  const live = comps.filter((x) => !isCancelled(x));
  if (live.length < 6) return null;
  const times = [...new Set(live.map((x) => x.date))].sort();
  if (times.length < 2) return null;   // todas a la misma hora: ESPN no lo dice
  const i = times.indexOf(c.date);
  if (i < 0) return null;
  if (i === times.length - 1) return 'Cartelera principal';
  return times.length >= 3 && i === 0 ? 'Primeras preliminares' : 'Preliminares';
}
async function syncSlots(ev, fights, F, espnEv) {
  const comps = (espnEv.competitions || []).filter((c) => !isCancelled(c));
  if (comps.length < 6) return;
  const rank = Object.fromEntries(Object.values(F).map((x) => [x.id, x.rank]));
  for (const f of fights) {
    if (f.status !== 'scheduled') continue;
    const c = matchComp(comps, f, F);
    if (!c) continue;
    const ch = {};
    const want = espnSlot(c, comps);
    // La estelar y la coestelar no se tocan; el resto se mueve a su parte
    if (want && f.slot !== want && !(want === 'Cartelera principal' && MAIN_SLOTS.includes(f.slot)) && !['Estelar', 'Coestelar'].includes(f.slot)) ch.slot = want;
    const ord = comps.length - comps.indexOf(c);
    if (f.ord !== ord) ch.ord = ord;
    if (c.date && (!f.part_at || new Date(f.part_at).getTime() !== new Date(c.date).getTime())) ch.part_at = new Date(c.date).toISOString();
    if (!Object.keys(ch).length) continue;
    if (ch.slot) {
      const nf = { ...f, ...ch, pA: f.pa ?? 0.5 };
      ch.prizes = fightPrizes(nf);
      const exp = expectedPoints([nf], rank);
      log(`${F[f.a].name} vs ${F[f.b].name}: pasa de ${f.slot} a ${ch.slot} (como en ESPN)`);
      if (!DRY) await q(db.from('event_fighters').upsert([f.a, f.b].map((id) => ({ event_id: ev.id, fighter_id: id, exp: +exp[id].toFixed(1), raw: +rawPrice(exp[id], rank[id]).toFixed(3) }))));
    }
    if (!DRY) await q(db.from('fights').update(ch).eq('id', f.id));
    Object.assign(f, ch);
  }
}

// ───────────── Horario del día del evento según ESPN ─────────────
// Si ESPN cambia la hora de la primera pelea (y se confirma en una segunda lectura), se mueven el inicio, el cierre de cláusulas
// y el mini mercado (la hora anterior) y, si hace falta, los clausulazos sin escudo (al menos 3 h antes del mini mercado).
// Solo lo que aún no ha pasado. El cierre del mercado no se toca (de él dependen las etapas); un cambio de más de 6 h se avisa.
async function syncTimes(ev, espnEv, day) {
  const first = (e) => { const cs = (e?.competitions || []).filter((c) => !isCancelled(c) && c.date); return cs.length >= 6 ? Math.min(...cs.map((c) => new Date(c.date).getTime())) : NaN; };
  const start = first(espnEv), old = new Date(ev.starts_at).getTime(), now = Date.now();
  if (!Number.isFinite(start) || Math.abs(start - old) < 5 * 60e3 || now >= old || now >= start) return;
  if (Math.abs(start - old) > 6 * 3600e3) { log(`::warning::ESPN cambia el inicio del evento ${ev.id} de ${ev.starts_at} a ${new Date(start).toISOString()}: es mucho, revísalo a mano`); return; }
  await new Promise((z) => setTimeout(z, 5000));
  const again = await get(`${SITE}?dates=${day}`).catch(() => null);
  const ev2 = again?.events?.find((e) => String(e.id) === String(espnEv.id));
  if (first(ev2) !== start) return;   // no se confirma: se espera a la siguiente lectura
  const iso = (t) => new Date(t).toISOString();
  const lastHour = start - 3600e3;
  const ch = { starts_at: iso(start) };
  for (const k of ['clauses_until', 'free_from']) if (new Date(ev[k]).getTime() > now && lastHour > now) ch[k] = iso(lastHour);
  const ns = new Date(ev.no_shield_from).getTime();
  if (ns > now && ns > lastHour - 3 * 3600e3 && lastHour - 3 * 3600e3 > now) ch.no_shield_from = iso(lastHour - 3 * 3600e3);
  log(`El evento ${ev.id} pasa a empezar a las ${new Date(start).toLocaleTimeString('es-ES', { hour: '2-digit', minute: '2-digit', timeZone: 'Europe/Madrid' })} (hora de Madrid), como en ESPN`);
  if (!DRY) await q(db.from('events').update(ch).eq('id', ev.id));
  Object.assign(ev, ch);
}

// ───────────── Cambios de cartelera según Wikipedia (suele ir por delante de ESPN) ─────────────
// Solo peleas que aún no se han disputado. Para no fiarse de un error o un vandalismo, hace falta todo esto:
// - el cartel de Wikipedia tiene al menos 6 peleas y coincide con al menos el 60 % de las nuestras (es el artículo bueno);
// - la pelea ya no está y el artículo dice que el luchador se ha caído (frase con su nombre y "withdrew", "scrapped"…);
// - lo mismo durante 3 minutos seguidos (WIKI_CONFIRM_MIN), en lecturas distintas.
const WIKI_CONFIRM_MS = Number(process.env.WIKI_CONFIRM_MIN || 3) * 60e3;
async function syncWiki(ev, fights, F) {
  const todo = fights.filter((f) => f.status === 'scheduled' && !f.manual);
  if (!todo.length) return;
  const card = await fetchWikiCard([ev.wiki, ev.id < 1000 ? `UFC ${ev.id}` : null]).catch(() => null);
  if (!card || card.bouts.length < 6) return;
  const active = fights.filter((f) => f.status !== 'cancelled');
  const has = (names, id) => names.some((n) => same(n, F[id].name));
  const inBout = (b, f) => (has(b.a, f.a) && has(b.b, f.b)) || (has(b.a, f.b) && has(b.b, f.a));
  const anywhere = (id) => card.bouts.some((b) => has(b.a, id) || has(b.b, id));
  const ok = active.filter((f) => card.bouts.some((b) => inBout(b, f))).length;
  if (ok < Math.max(4, active.length * 0.6)) { console.log(`Wikipedia (${card.title}): solo coinciden ${ok} de ${active.length} peleas, no se usa`); return; }

  const pending = readState('wiki-pending.json'), seen = {};
  const confirmed = (key) => { seen[key] = pending[key] || Date.now(); return Date.now() - seen[key] >= WIKI_CONFIRM_MS; };
  for (const f of todo) {
    if (card.bouts.some((b) => inBout(b, f))) continue;
    // Sustituto: uno de los dos sigue, contra alguien que no está en ninguna de nuestras peleas, y el otro ya no sale en el cartel
    const subs = card.bouts.map((b) => {
      const stayA = has(b.a, f.a) || has(b.b, f.a), stayB = has(b.a, f.b) || has(b.b, f.b);
      if (stayA === stayB) return null;
      const stay = stayA ? f.a : f.b, out = stayA ? f.b : f.a;
      const other = has(b.a, stay) ? b.b : b.a;
      if (active.some((g) => [g.a, g.b].some((id) => has(other, id)))) return null;
      return { stay, out, other };
    }).filter(Boolean);
    if (subs.length === 1) {
      const { stay, out, other } = subs[0];
      if (anywhere(out) || !saysOut(card.sentences, F[out].name, norm)) continue;
      const known = Object.values(F).find((x) => other.some((n) => strict(n, x.name)));
      const inName = known?.name || other[0];
      if (!confirmed(`sub:${f.id}:${norm(inName)}`)) { log(`Wikipedia: ${inName} sustituiría a ${F[out].name} contra ${F[stay].name} (esperando confirmación)`); continue; }
      log(`Sustituto (Wikipedia): ${inName} entra por ${F[out].name} contra ${F[stay].name}`);
      if (!DRY) {
        const nid = await substitute(db, f, out, inName, { log });
        const nf = (await q(db.from('fighters').select('*').eq('id', nid)))[0]; if (nf) F[nid] = nf;
        if (f.a === out) f.a = nid; else f.b = nid;
      }
      continue;
    }
    // Pelea caída: ninguno de los dos sigue en el cartel y el artículo dice que se ha caído
    if (subs.length || anywhere(f.a) || anywhere(f.b)) continue;   // casos raros (cambio de rivales): se espera a ESPN
    if (!saysOut(card.sentences, F[f.a].name, norm) && !saysOut(card.sentences, F[f.b].name, norm)) continue;
    if (!confirmed(`cancel:${f.id}`)) { log(`Wikipedia: se caería ${F[f.a].name} vs ${F[f.b].name} (esperando confirmación)`); continue; }
    log(`Se cae ${F[f.a].name} vs ${F[f.b].name} (Wikipedia): se devuelve el dinero`);
    await rpc('cancel_fight', { p_fight: f.id });
    f.status = 'cancelled';
  }
  writeState('wiki-pending.json', seen);
}

// ───────────── Récords (una vez al día antes del evento) ─────────────
async function syncRecords(fights, F, espnEv) {
  const ids = fights.filter((f) => f.status !== 'cancelled').flatMap((f) => [f.a, f.b]);
  const stale = ids.filter((id) => !F[id].records_at || Date.now() - new Date(F[id].records_at).getTime() > 20 * 3600e3);
  if (!stale.length) return;
  const espn = espnRecords(espnEv);
  let n = 0;
  for (const id of stale) {
    const r = (await recordsFor(F[id].name).catch(() => null)) || (espn[nrm(F[id].name)] ? { record: espn[nrm(F[id].name)], elite_record: null, streak: null } : null);
    if (!DRY) await q(db.from('fighters').update({ ...(r || {}), records_at: new Date().toISOString() }).eq('id', id));
    if (r) n++;
  }
  log(`Récords actualizados: ${n} de ${stale.length}`);
}

// Títulos posibles de la página de Wikipedia del evento: el de ESPN ("UFC 335: Oliveira vs. Lopes") a veces no existe y es "UFC 335"
const wikiPages = (ev, espnEv) => [...new Set([ev.id < 1000 ? `UFC ${ev.id}` : null, ev.wiki, espnEv?.name].filter(Boolean))];
async function wikiLines(fetcher, ev, espnEv) {
  for (const t of wikiPages(ev, espnEv)) { const l = await fetcher(t).catch(() => []); if (l.length) return l; }
  return [];
}

// ───────────── Bonos de la noche (Wikipedia) ─────────────
async function syncBonuses(ev, fights, F, espnEv, extrasRows) {
  if (extrasRows.some((x) => /noche/i.test(x.label))) return;
  const lines = await wikiLines(fetchBonusLines, ev, espnEv);
  const onCard = fights.filter((f) => f.status !== 'cancelled').flatMap((f) => [F[f.a], F[f.b]]);
  const found = parseBonuses(lines, onCard);
  const done = (re) => lines.some((l) => re.test(l) && l.replace(/^.*of the night\s*:?/i, '').trim().length > 2);
  if (!done(/fight of the night/i) || !done(/performance of the night/i) || !found.length) return;   // aún no están publicados
  log(`Bonos de la noche: ${found.map((b) => `${F[b.fighter_id].name} (${b.label})`).join(', ')}`);
  if (!DRY) await q(db.from('event_extras').insert(found.map((b) => ({ event_id: ev.id, ...b }))));
  found.forEach((b) => extrasRows.push(b));
}

// ───────────── Puntos restados por el árbitro (Wikipedia) ─────────────
async function syncDeductions(ev, fights, F, extrasRows, espnEv) {
  const lines = await wikiLines(fetchDeductionLines, ev, espnEv);
  if (!lines.length) return;
  const onCard = fights.filter((f) => f.status !== 'cancelled').flatMap((f) => [F[f.a], F[f.b]]);
  const found = parseDeductions(lines, onCard).filter((d) => !extrasRows.some((x) => x.fighter_id === d.fighter_id && /restado/.test(x.label)));
  if (!found.length) return;
  log(`Puntos restados: ${found.map((d) => `${F[d.fighter_id].name} (${d.pts})`).join(', ')}`);
  if (!DRY) await q(db.from('event_extras').insert(found.map((d) => ({ event_id: ev.id, ...d }))));
  found.forEach((d) => extrasRows.push(d));
}

// ───────────── No dar el peso (Wikipedia): −10 ─────────────
async function syncWeight(ev, fights, F, extrasRows, espnEv) {
  const lines = await wikiLines(fetchWeightLines, ev, espnEv);
  if (!lines.length) return;
  const onCard = fights.filter((f) => f.status !== 'cancelled').flatMap((f) => [F[f.a], F[f.b]]);
  const found = parseWeightMisses(lines, onCard, ev.id < 1000 ? ev.id : null).filter((d) => !extrasRows.some((x) => x.fighter_id === d.fighter_id && /peso/i.test(x.label)));
  if (!found.length) return;
  log(`No dan el peso: ${found.map((d) => F[d.fighter_id].name).join(', ')}`);
  if (!DRY) await q(db.from('event_extras').insert(found.map((d) => ({ event_id: ev.id, ...d }))));
  found.forEach((d) => extrasRows.push(d));
}

// ───────────── Peleas por un cinturón (nota de la pelea en Wikipedia) ─────────────
// Campeonato, interino o simbólico (BMF): cuentan como pelea por el título (multiplicador y bonus por ganarla).
// Solo se marcan (nunca se desmarcan); a 5 asaltos si aún no se ha disputado.
async function syncTitles(ev, fights, F, espnEv) {
  const todo = fights.filter((f) => !f.title && f.status !== 'cancelled');
  if (!todo.length) return;
  const card = await fetchWikiCard(wikiPages(ev, espnEv)).catch(() => null);
  if (!card) return;
  const has = (names, id) => names.some((n) => same(n, F[id].name));
  for (const f of todo) {
    const b = card.bouts.find((x) => (has(x.a, f.a) && has(x.b, f.b)) || (has(x.a, f.b) && has(x.b, f.a)));
    if (!b || !isTitleNote(b.note)) continue;
    const ch = { title: true, ...(f.status === 'scheduled' ? { rounds: 5 } : {}) };
    log(`${F[f.a].name} vs ${F[f.b].name}: pelea por un cinturón según Wikipedia («${b.note.replace(/^.*?(For the)/i, '$1')}»)`);
    if (!DRY) await q(db.from('fights').update(ch).eq('id', f.id));
    Object.assign(f, ch);
  }
}

const ymd = (d) => d.toISOString().slice(0, 10).replace(/-/g, '');

async function main() {
  await rpc('close_due_markets', {});

  const ev = process.env.EVENT_ID
    ? (await q(db.from('events').select('*').eq('id', Number(process.env.EVENT_ID))))[0]
    : (await q(db.from('events').select('*').neq('status', 'finished').order('starts_at').limit(1)))[0];
  if (!ev) {   // entre eventos: se carga la siguiente cartelera en cuanto ESPN la tiene
    if (process.env.LOOP_FLAG) writeFileSync(process.env.LOOP_FLAG, '1');
    log('No hay evento pendiente: busco la siguiente cartelera');
    if (!DRY) await loadNextEvent(db, { log }).catch((e) => log('No se pudo cargar la siguiente cartelera: ' + e.message));
    return;
  }
  const start = new Date(ev.starts_at).getTime();
  // Semana del evento (de 3 días antes a 10 h después del inicio): el workflow repite la lectura cada minuto, para ver al momento
  // las peleas que se caen a última hora y los resultados. Fuera de ella, una lectura cada 15 minutos.
  // Así cualquier lectura programada de esos días ya se queda leyendo, aunque GitHub retrase o se salte las siguientes.
  const LOOP_FROM = Number(process.env.LOOP_FROM_HOURS || 72) * 3600e3;
  if (process.env.LOOP_FLAG && !(Date.now() >= start - LOOP_FROM && Date.now() < start + 10 * 3600e3)) writeFileSync(process.env.LOOP_FLAG, '1');
  if (Date.now() < start - 8 * 864e5) { log(`Evento ${ev.id}: falta más de una semana`); return; }

  const fights = await q(db.from('fights').select('*').eq('event_id', ev.id).order('ord'));
  // Antes de que empiece ningún mercado: si alguna pelea aún no tiene probabilidad del mercado, se reintenta (Kalshi abre unos 6 días antes)
  // (como mucho cada 15 minutos: en la semana del evento live.js se repite cada minuto y recalcular precios es pesado)
  const st = readState('odds.json');
  if (!DRY && Date.now() < new Date(ev.market_closes_at).getTime() && fights.some((f) => f.status !== 'cancelled' && f.pa == null) && !(Date.now() - (st.at || 0) < 15 * 60e3)) {
    writeState('odds.json', { at: Date.now() });
    const started = (await q(db.from('league_events').select('started_at').eq('event_id', ev.id))).some((x) => x.started_at);
    if (!started) await loadNextEvent(db, { log, day: ymd(new Date(ev.starts_at)) }).catch((e) => log('No se pudieron refrescar las probabilidades: ' + e.message));
  }
  const F = Object.fromEntries((await q(db.from('fighters').select('*'))).map((f) => [f.id, f]));
  // Probabilidad de ganar antes de la pelea (para el bonus por ganar sin ser favorito): de la base de datos o del fichero del evento
  for (const f of fights) if (f.pa != null) f.pA = Number(f.pa);
  if (fights.some((f) => f.pA == null)) try {
    const file = new URL(`../data/event-${ev.id}.json`, import.meta.url);
    if (existsSync(file)) {
      const evj = JSON.parse(readFileSync(file, 'utf8'));
      for (const f of fights) for (const [na, nb, , , oa, ob] of evj.fights) {
        const key = `${na} vs ${nb}`, p = evj.prob?.[key] ?? (oa != null && ob != null ? oddsProb(oa, ob) : null);
        if (p == null) continue;
        if (norm(na) === norm(F[f.a]?.name || '') && norm(nb) === norm(F[f.b]?.name || '')) f.pA = p;
        else if (norm(na) === norm(F[f.b]?.name || '') && norm(nb) === norm(F[f.a]?.name || '')) f.pA = 1 - p;
      }
    }
  } catch (e) { log('Sin probabilidades: ' + e.message); }
  const extrasRows = await q(db.from('event_extras').select('*').eq('event_id', ev.id));

  const day = new Date(start).toISOString().slice(0, 10).replace(/-/g, '');
  const board = await get(`${SITE}?dates=${day}`);
  const espnEv = (board.events || []).find((e) => (ev.espn_id && String(e.id) === String(ev.espn_id)) || (ev.id < 1000 && new RegExp(`\\b${ev.id}\\b`).test(e.name))) ||
    (board.events || []).find((e) => (e.competitions || []).length >= 5);
  if (!espnEv) { log('ESPN no tiene el evento todavía'); return; }
  // Segunda lectura de ESPN (unos segundos después) para confirmar una pelea que ha desaparecido
  let fresh;
  const recheck = async () => {
    if (fresh === undefined) {
      await new Promise((z) => setTimeout(z, 8000));
      const b = await get(`${SITE}?dates=${day}`).catch(() => null);
      fresh = (b?.events || []).find((e) => String(e.id) === String(espnEv.id))?.competitions || null;
    }
    return fresh;
  };

  if (Date.now() < start) {
    await syncCard(ev, fights, F, espnEv, recheck);
    await syncSlots(ev, fights, F, espnEv).catch((e) => log('Partes de la cartelera: ' + e.message));
    await syncTimes(ev, espnEv, day).catch((e) => log('Horario: ' + e.message));
    await syncWiki(ev, fights, F).catch((e) => log('Wikipedia: ' + e.message));
    await syncTitles(ev, fights, F, espnEv).catch((e) => log('Cinturones: ' + e.message));
    await syncRecords(fights, F, espnEv);
    if (process.env.FORCE !== '1' && Date.now() < start - 30 * 60e3) { console.log(`Evento ${ev.id}: cartelera revisada, aún no ha empezado`); return; }
  } else {
    await syncSlots(ev, fights, F, espnEv).catch((e) => log('Partes de la cartelera: ' + e.message));   // solo peleas sin empezar
    await syncWiki(ev, fights, F).catch((e) => log('Wikipedia: ' + e.message));   // peleas que se caen con el evento empezado
    await syncTitles(ev, fights, F, espnEv).catch((e) => log('Cinturones: ' + e.message));
  }

  const anyDone = (espnEv.competitions || []).some((c) => c.status?.type?.completed);
  if (anyDone) await syncBonuses(ev, fights, F, espnEv, extrasRows);
  if (anyDone) await syncDeductions(ev, fights, F, extrasRows, espnEv);
  await syncWeight(ev, fights, F, extrasRows, espnEv).catch((e) => log('Peso: ' + e.message));
  const extras = {};
  extrasRows.forEach((x) => (extras[x.fighter_id] = extras[x.fighter_id] || []).push([x.label, Number(x.pts)]));
  const preRank = Object.fromEntries(Object.values(F).map((f) => [f.id, f.rank]));

  let changed = 0;
  for (const f of fights.filter((x) => x.status !== 'cancelled')) {
    const comp = matchComp(espnEv.competitions, f, F);
    if (!comp || isCancelled(comp)) {
      // Pelea que desaparece o se cancela el mismo día: se anula y se devuelve el dinero (si desaparece, tras confirmarlo con otra lectura)
      if (Date.now() > start && !comp) { const again = await recheck(); if (!again || matchComp(again, f, F)) continue; }
      if (Date.now() > start) { log(`Se cae ${F[f.a].name} vs ${F[f.b].name} durante el evento`); await rpc('cancel_fight', { p_fight: f.id }); f.status = 'cancelled'; }
      continue;
    }
    let st = comp.status?.type || {};
    // El marcador general tarda en actualizarse: para las peleas en curso o la siguiente, se mira el estado de la pelea directamente
    if (f.status !== 'finished' && Date.now() >= start - 10 * 60e3) {
      try { const cs = await get(`${CORE}/events/${espnEv.id}/competitions/${comp.id}/status`); if (cs?.type) { st = cs.type; comp.status = { ...comp.status, ...cs, type: cs.type }; } } catch { /* nos quedamos con el marcador */ }
    }
    const state = st.completed || st.state === 'post' ? 'finished' : st.state === 'in' ? 'live' : 'scheduled';
    if (state === 'scheduled') continue;

    const espnId = (fid) => comp.competitors.find((x) => same(x.athlete?.displayName || '', F[fid].name))?.id;
    const [sa, sb] = await Promise.all([statsFor(espnEv.id, comp.id, espnId(f.a)), statsFor(espnEv.id, comp.id, espnId(f.b))]);
    const stats = { [f.a]: sa || {}, [f.b]: sb || {} };

    let result = { winner: null, round: comp.status?.period || null, clock: comp.status?.displayClock || null };
    if (state === 'finished') {
      let w = comp.competitors.find((x) => x.winner);
      if (!w) {   // el marcador aún no dice quién ganó: se pregunta a la pelea
        for (const x of comp.competitors) {
          const d = await get(`${CORE}/events/${espnEv.id}/competitions/${comp.id}/competitors/${x.id}`).catch(() => null);
          if (d?.winner) { w = x; break; }
        }
      }
      const winner = w ? (same(w.athlete?.displayName || '', F[f.a].name) ? f.a : f.b) : null;
      if (!winner) { log(`${F[f.a].name} vs ${F[f.b].name}: terminada pero sin ganador todavía`); }
      let res = null;
      try { res = (await get(`${CORE}/events/${espnEv.id}/competitions/${comp.id}/status`)).result; } catch { /* sin método */ }
      const m = mapMethod(res);
      result = { winner, method: m.method, decision: m.decision || null, round: comp.status?.period || null, clock: comp.status?.displayClock || null };
      if (!winner) result = { ...result, method: null };   // empate o sin resultado: solo estadísticas
    }

    const fp = [f.a, f.b].map((fid) => {
      const sc = scoreFighter(fid, f, result, stats, preRank, extras);
      return { event_id: ev.id, fighter_id: fid, total: sc.total, lines: sc.lines, stats: stats[fid], updated_at: new Date().toISOString() };
    });
    const upd = { status: state, winner: result.winner, method: result.method || null, decision: result.decision || null, round: result.round, clock: result.clock };
    const was = f.status;
    if (was !== state || state === 'live') upd.updated_at = new Date().toISOString();
    if (was !== state) log(`${F[f.a].name} vs ${F[f.b].name}: ${state} ${result.method || ''} ${fp.map((x) => x.total).join(' / ')}`);
    if (!DRY) {
      await q(db.from('fighter_points').upsert(fp));
      await q(db.from('fights').update(upd).eq('id', f.id));
    }
    f.status = state; if (upd.updated_at) f.updated_at = upd.updated_at;
    changed++;
  }

  if (!DRY && changed) {
    await q(db.from('events').update({ status: 'live' }).eq('id', ev.id).eq('status', 'upcoming'));
    await rpc('recalc_event', { p_event: ev.id });
  }

  log(`Evento ${ev.id} (${espnEv.name}): ${fights.filter((x) => x.status !== 'cancelled').length} peleas, ${fights.filter((x) => x.status === 'finished').length} terminadas, ${fights.filter((x) => x.status === 'cancelled').length} caídas`);

  const now = fights.filter((x) => x.status !== 'cancelled');
  const allDone = now.length > 0 && now.every((x) => x.status === 'finished');
  // Un día después de la última pelea se cierra el evento y se carga el siguiente
  const end = Math.max(...now.map((x) => new Date(x.updated_at || ev.starts_at).getTime()));
  const settleAt = end + 864e5;   // un día después de la última pelea
  if (allDone && Date.now() >= settleAt) {
    log(`Evento ${ev.id} terminado: venta automática, reparto del dinero y siguiente cartelera`);
    await rpc('settle_event', { p_event: ev.id });
    if (!DRY) await loadNextEvent(db, { log }).catch((e) => log('No se pudo cargar la siguiente cartelera: ' + e.message));
  } else if (allDone) log(`Evento ${ev.id}: peleas terminadas; la venta será el ${new Date(settleAt).toISOString().slice(0, 16)} UTC`);
}

// Lunes siguiente al evento, 08:00 UTC (10:00 en España en horario de verano, 9:00 en invierno)
function mondayAfter(t) {
  const d = new Date(t);
  const add = ((8 - d.getUTCDay()) % 7) || 7;
  return Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate() + add, 8, 0);
}

main().catch((e) => {
  console.error(e);
  if (process.env.GITHUB_ACTIONS) console.log('::error::' + String(e?.message || JSON.stringify(e)).replace(/\n/g, ' '));
  process.exit(1);
});
