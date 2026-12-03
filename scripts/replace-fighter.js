// Cambio a mano de un luchador por otro. Uso: node scripts/replace-fighter.js "idPelea|idQueSeCae|Nombre del sustituto|ranking"
import { createClient } from '@supabase/supabase-js';
import { substitute } from './substitute.js';
const db = createClient('https://vizqrxhulaqzehtlnvpx.supabase.co', process.env.SUPABASE_SERVICE_KEY, { auth: { persistSession: false } });
const log = (m) => console.log('::notice::' + m);
const [fid, out, name, rank] = process.argv[2].split('|');
const fight = (await db.from('fights').select('*').eq('id', fid)).data[0];
if (!fight || ![fight.a, fight.b].includes(out)) { log('No encuentro la pelea o el luchador'); process.exit(1); }
await substitute(db, fight, out, name, { manual: true, rank: rank ? Number(rank) : 16, log });
const after = (await db.from('fights').select('a,b,pa,manual').eq('id', fid)).data[0];
log('Pelea ahora: ' + JSON.stringify(after));
const own = (await db.from('ownership').select('league_id,fighter_id,owner,value,closes_at').eq('event_id', fight.event_id).in('fighter_id', [after.a, after.b])).data;
log('Mercado: ' + JSON.stringify(own));
