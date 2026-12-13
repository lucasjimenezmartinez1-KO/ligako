// Cartelera según Wikipedia (plantillas {{MMAevent bout|División|A|vs.|B|...}} de la sección "Fight card").
// Los editores quitan las peleas caídas y ponen a los sustitutos a los pocos minutos de la noticia, a menudo antes que ESPN.
// Después del evento la sección se llama "Results". Devuelve { title, bouts: [{ division, a: [nombres], b: [nombres], note }],
// sentences: [frases del artículo en texto plano] } o null. note = la nota de la pelea ("For the UFC Lightweight Championship.").
// ¿La nota dice que es por un cinturón? Campeonato, interino o simbólico (BMF); no los "title eliminator".
export const isTitleNote = (note) => /\b(championship|title)\b/i.test(note || '') && !/eliminator/i.test(note || '');
const UA = { 'User-Agent': 'LigaKO/1.0 (fantasy MMA entre amigos; https://github.com/lucasjimenezmartinez1-KO/ligako)' };

const plain = (s) => String(s || '').replace(/<ref[^>]*\/>/g, '').replace(/<ref[\s\S]*?<\/ref>/g, '').replace(/'''?/g, '')
  .replace(/\[\[([^\]|]*\|)?([^\]]*)\]\]/g, '$2').replace(/\{\{[^{}]*\}\}/g, '').replace(/<[^>]+>/g, '').replace(/\s+/g, ' ').trim();
// Variantes de un nombre: el texto que se ve y el artículo enlazado ("[[Jun Yong Park|Park Jun-yong]]")
function variants(cell) {
  const c = String(cell || '').replace(/<ref[\s\S]*?(<\/ref>|\/>)/g, '').replace(/\{\{[^{}]*\}\}/g, '').replace(/\(c\)|\(ic\)/gi, '').trim();
  const out = [];
  const m = c.match(/\[\[([^\]|]*)(?:\|([^\]]*))?\]\]/);
  if (m) { out.push(m[1].replace(/\s*\([^)]*\)\s*$/, '').trim()); if (m[2]) out.push(m[2].trim()); }
  else if (c) out.push(c.replace(/[[\]]/g, '').trim());
  return out.filter(Boolean);
}

export async function fetchWikiCard(titles) {
  for (const t of titles.filter(Boolean)) {
    const u = `https://en.wikipedia.org/w/api.php?action=parse&page=${encodeURIComponent(t)}&prop=wikitext&redirects=1&format=json&formatversion=2&_=${Date.now()}`;
    const r = await fetch(u, { headers: { ...UA, 'Cache-Control': 'no-cache' }, signal: AbortSignal.timeout(15000) }).catch(() => null);
    const w = r?.ok ? (await r.json().catch(() => null))?.parse?.wikitext : null;
    if (!w) continue;
    const sec = w.split(/\n==\s*(?:Fight card|Results)\s*==/i)[1]?.split(/\n==[^=]/)[0];
    if (!sec) continue;
    const bouts = [];
    for (const m of sec.matchAll(/\{\{\s*MMAevent bout\s*\|([\s\S]*?)\n\}\}/gi)) {
      // Los nombres pueden llevar plantillas o referencias con "|": se parte por líneas que empiezan por "|"
      const cells = m[1].split(/\n\|/).map((x) => x.trim());
      const vs = cells.findIndex((x) => /^vs\.?$|^def\.?$/i.test(x));
      if (vs < 2) continue;
      const a = variants(cells[vs - 1]), b = variants(cells[vs + 1]);
      if (a.length && b.length) bouts.push({ division: plain(cells[0]), a, b, note: plain(cells.slice(vs + 2).join(' ')) });
    }
    const text = plain(w.split(/\n==\s*(See also|References)\s*==/i)[0]);
    return { title: t, bouts, sentences: text.split(/(?<=[.!?])\s+/) };
  }
  return null;
}

// ¿Dice el artículo que este luchador se ha caído de la pelea? Frase con su nombre o apellido y palabras de baja o cancelación,
// en esa frase o en la siguiente ("X y Y iban a pelear. Sin embargo, la pelea se canceló").
const OUT_WORDS = /withdr|pulled out|forced out|scrapped|cancel|called off|removed from|replaced by|was replaced|off the card|out of the (bout|fight)|injur|\bill(ness)?\b|health|visa|medical|hospital|weight cut|not medically cleared/i;
export function saysOut(sentences, name, norm) {
  const n = norm(name), last = n.split(' ').pop();
  return sentences.some((s, i) => {
    const t = ' ' + norm(s) + ' ';
    return (t.includes(' ' + n + ' ') || t.includes(' ' + last + ' ')) && (OUT_WORDS.test(s) || OUT_WORDS.test(sentences[i + 1] || ''));
  });
}
