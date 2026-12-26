import type { Response } from 'express';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { type Db } from './db';
import { filters,joins,analytics,rankings } from './analytics';
const csv=(value:unknown)=>{let s=value===null||value===undefined?'':String(value);if(/^[=+@\-\t\r]/.test(s))s="'"+s;return '"'+s.replaceAll('"','""')+'"';};
export async function exportData(db:Db,user:string,input:unknown,res:Response,format='csv') {
  const f=filters(db,user,input);
  const columns=['id','ts','title','artist','album','uri','kind','ms','platform','country','skipped','shuffle','offline','private_session','reason_start','reason_end','precision'];
  const json=format==='json';
  res.setHeader('Content-Type',json?'application/json':'text/csv; charset=utf-8');
  res.setHeader('Content-Disposition',`attachment; filename="listenvault-history.${json?'json':'csv'}"`);
  const query=db.prepare(`SELECT e.id,e.ts,t.title,a.name artist,al.title album,t.uri,t.kind,e.ms,e.platform,e.country,e.skipped,e.shuffle,e.offline,e.private_session,e.reason_start,e.reason_end,e.precision ${joins} WHERE ${f.where} ORDER BY e.ts,e.id`);
  function* chunks() {
    yield json?'[':columns.join(',')+'\r\n';
    let first=true;
    for(const row of query.iterate(...f.params)) {
      const normalized={...row,ts:new Date(Number(row.ts)).toISOString()};
      yield json?(first?'':',')+JSON.stringify(normalized):columns.map(k=>csv(normalized[k as keyof typeof normalized])).join(',')+'\r\n';
      first=false;
    }
    if(json)yield ']';
  }
  try {
    await pipeline(Readable.from(chunks(),{objectMode:false}),res);
  } catch(error) {
    if((error as NodeJS.ErrnoException).code!=='ERR_STREAM_PREMATURE_CLOSE'||!res.destroyed)throw error;
  }
}
const escape=(v:unknown)=>String(v).replaceAll('&','&amp;').replaceAll('<','&lt;').replaceAll('>','&gt;').replaceAll('"','&quot;').slice(0,200);
export function recapSvg(db:Db,user:string,input:unknown) {
  const d=analytics(db,user,input),top=rankings(db,user,{...(input as object),size:5},'tracks').list;
  return `<svg xmlns="http://www.w3.org/2000/svg" width="1080" height="1350" viewBox="0 0 1080 1350"><rect width="1080" height="1350" fill="#101b1b"/><circle cx="930" cy="150" r="310" fill="#163b37"/><g fill="#e9f1ee" font-family="Arial,sans-serif"><text x="80" y="115" font-size="32" letter-spacing="6">LISTENVAULT</text><text x="80" y="230" font-size="66">Your listening, revisited.</text><text x="80" y="290" font-size="25" fill="#acd4c9">${escape(d.period.label)} · imported records only</text><text x="80" y="460" font-size="120" fill="#7cdbc2">${Math.round(d.metrics.minutes).toLocaleString('en-US')}</text><text x="80" y="510" font-size="32">minutes recorded</text><text x="80" y="610" font-size="30">${d.metrics.plays.toLocaleString('en-US')} qualifying plays · ${d.metrics.artists} artists</text>${top.map((t,i)=>`<text x="80" y="${750+i*83}" font-size="28">${i+1}. ${escape(t.name)} · ${escape(t.artist)}</text><text x="80" y="${784+i*83}" font-size="20" fill="#acd4c9">${t.plays} plays · ${Math.round(Number(t.ms)/60000)} min</text>`).join('')}<text x="80" y="1265" font-size="20" fill="#acd4c9">Observed export history · ${d.threshold}s eligibility · ${escape(d.timezone)}</text></g></svg>`;
}
