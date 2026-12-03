// Sustituto en una pelea: cambia solo al luchador que se cae (el rival conserva su dueño), pone precio al nuevo y lo saca al mercado.
import { expectedPoints, rawPrice, fightPrizes } from './pricing.js';
import { kalshiPrices } from './next-event.js';

const norm = (s) => s.normalize('NFD').replace(/[̀-ͯ]/g, '').toLowerCase().replace(/[^a-z ]/g, ' ').replace(/\s+/g, ' ').trim();
const slug = (s) => norm(s).replace(/ /g, '-');

export async function substitute(db, fight, outId, inName, { manual = false, rank = 16, log = console.log, dry = false } = {}) {
  const q = async (p) => { const { data, error } = await p; if (error) throw new Error(error.message); return data; };
  const all = await q(db.from('fighters').select('id,name,rank,division'));
  let nf = all.find((x) => norm(x.name) === norm(inName));
  if (!nf) {
    nf = { id: slug(inName), name: inName, division: fight.division, rank, nr: rank >= 16 };
    log(`Alta de luchador: ${inName} (${nf.division}, ${rank >= 16 ? 'sin clasificar' : '#' + rank})`);
    if (!dry) await q(db.from('fighters').upsert(nf));
    all.push(nf);
  }
  const other = fight.a === outId ? fight.b : fight.a;
  const F = Object.fromEntries(all.map((x) => [x.id, x]));
  const f2 = { ...fight, a: fight.a === outId ? nf.id : fight.a, b: fight.b === outId ? nf.id : fight.b };
  const kalshi = await kalshiPrices().catch(() => ({}));
  const ka = kalshi[norm(F[f2.a].name)], kb = kalshi[norm(F[f2.b].name)];
  const pA = ka && kb ? ka / (ka + kb) : 0.5;
  const rk = Object.fromEntries(all.map((x) => [x.id, x.rank ?? 16]));
  const exp = expectedPoints([{ ...f2, pA }], rk);
  log(`${F[outId]?.name || outId} → ${nf.name} contra ${F[other].name}. Probabilidad ${ka && kb ? 'de Kalshi' : 'sin mercado (50 %)'}; esperados ${exp[nf.id].toFixed(1)}`);
  if (dry) return nf.id;
  await q(db.from('event_fighters').upsert([nf.id, other].map((id) => ({ event_id: fight.event_id, fighter_id: id, exp: +exp[id].toFixed(1), raw: +rawPrice(exp[id], rk[id]).toFixed(3) }))));
  const { error } = await db.rpc('replace_fighter', { p_fight: fight.id, p_out: outId, p_in: nf.id, p_manual: manual });
  if (error) throw new Error('replace_fighter: ' + error.message);
  await q(db.from('fights').update({ pa: ka && kb ? Math.round(pA * 1000) / 1000 : null, prizes: fightPrizes({ ...f2, pA }) }).eq('id', fight.id));
  return nf.id;
}
