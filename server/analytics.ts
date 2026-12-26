import { DateTime, IANAZone } from 'luxon';
import { z } from 'zod';
import { type Db, getSettings, rows, one } from './db';
import type { SQLInputValue } from 'node:sqlite';

const day=z.string().regex(/^\d{4}-\d{2}-\d{2}$/).refine(v=>DateTime.fromISO(v).isValid,'Invalid calendar date');
const filterSchema=z.object({period:z.string().max(30).default('all'),start:day.optional(),end:day.optional(),q:z.string().max(200).default(''),kind:z.enum(['all','track','podcast']).default('all'),track:z.string().max(100).optional(),artist:z.string().max(100).optional(),album:z.string().max(100).optional(),platform:z.string().max(1000).optional(),skipped:z.enum(['all','yes','no','unknown']).default('all'),sourceImport:z.string().uuid().optional(),threshold:z.coerce.number().int().min(0).max(604800).optional(),page:z.coerce.number().int().min(1).max(1000000).default(1),size:z.coerce.number().int().min(1).max(100).default(50),sort:z.enum(['plays','time','first','last']).default('plays'),timezone:z.string().refine(IANAZone.isValidZone).optional()});
export function periodBounds(period:string,zone:string,start?:string,end?:string,now:DateTime=DateTime.now()):{start:number|null;end:number|null;label:string} {
  const n=now.setZone(zone);let a:DateTime|undefined,b:DateTime|undefined,label=period;
  if(period==='custom') {if(!start||!end)throw new Error('Choose both start and end dates');a=DateTime.fromISO(start,{zone});b=DateTime.fromISO(end,{zone}).plus({days:1});label=`${start} → ${end}`;}
  else if(/^\d{4}$/.test(period)){a=DateTime.fromObject({year:Number(period),month:1,day:1},{zone});b=a.plus({years:1});}
  else if(period==='today'){a=n.startOf('day');b=a.plus({days:1});}
  else if(period==='yesterday'){b=n.startOf('day');a=b.minus({days:1});}
  else if(/^last(7|30|90|365)$/.test(period)){b=n.startOf('day').plus({days:1});a=b.minus({days:Number(period.slice(4))});}
  else if(/^(current|previous)(week|month|year)$/.test(period)){const unit=period.replace(/^(current|previous)/,'') as 'week'|'month'|'year';b=n.startOf(unit);if(period.startsWith('current')){a=b;b=a.plus({[unit+'s']:1});}else a=b.minus({[unit+'s']:1});}
  else if(period!=='all')throw new Error('Unsupported date period');
  if(a&&b&&(!a.isValid||!b.isValid||a>=b))throw new Error('Invalid date range');
  return {start:a?.toMillis()??null,end:b?.toMillis()??null,label};
}
export function filters(db:Db,user:string,input:unknown={}) {
  const q=filterSchema.parse(input),settings=getSettings(db,user).value,zone=q.timezone||settings.timezone,threshold=q.threshold??settings.threshold,bounds=periodBounds(q.period,zone,q.start,q.end);
  const params:SQLInputValue[]=[user],where=['e.user_id=?'];
  if(bounds.start!==null){where.push('e.ts>=?');params.push(bounds.start);}if(bounds.end!==null){where.push('e.ts<?');params.push(bounds.end);}
  if(q.q){where.push("(t.title LIKE ? ESCAPE '\\' OR a.name LIKE ? ESCAPE '\\' OR COALESCE(al.title,'') LIKE ? ESCAPE '\\')");const term='%'+q.q.replace(/[\\%_]/g,'\\$&')+'%';params.push(term,term,term);}
  if(q.kind!=='all'){where.push('t.kind=?');params.push(q.kind);}
  for(const k of ['track','artist','album'] as const)if(q[k]){where.push(`${k==='track'?'t.id':k==='artist'?'a.id':'al.id'}=?`);params.push(q[k]);}
  if(q.platform){where.push('e.platform=?');params.push(q.platform);}
  if(q.skipped!=='all'){where.push(q.skipped==='unknown'?'e.skipped IS NULL':'e.skipped=?');if(q.skipped!=='unknown')params.push(q.skipped==='yes'?1:0);}
  if(q.sourceImport){where.push('EXISTS (SELECT 1 FROM event_sources es JOIN import_files f ON f.id=es.file_id WHERE es.event_id=e.id AND f.import_id=?)');params.push(q.sourceImport);}
  return {q,zone,threshold,bounds,where:where.join(' AND '),params};
}
export const joins=' FROM listening_events e JOIN tracks t ON t.id=e.track_id JOIN artists a ON a.id=t.artist_id LEFT JOIN albums al ON al.id=t.album_id ';
export function rankings(db:Db,user:string,input:unknown,entity:'tracks'|'artists'|'albums'='tracks') {
  const f=filters(db,user,input),group=entity==='tracks'?'t.id':entity==='artists'?'a.id':'al.id',name=entity==='tracks'?'t.title':entity==='artists'?'a.name':'al.title',extra=entity==='albums'?' AND al.id IS NOT NULL':'';
  const count=one<{total:number}>(db,`SELECT COUNT(DISTINCT ${group}) total ${joins} WHERE ${f.where}${extra}`,...f.params)!.total;
  const order={plays:'plays DESC,ms DESC',time:'ms DESC,plays DESC',first:'first_ts ASC',last:'last_ts DESC'}[f.q.sort];
  const list=rows(db,`SELECT ${group} id,${name} name,a.name artist,t.uri uri,t.kind kind,COUNT(*) events,SUM(CASE WHEN e.ms>=? THEN 1 ELSE 0 END) plays,SUM(e.ms) ms,MIN(e.ts) first_ts,MAX(e.ts) last_ts,SUM(e.skipped=1) skips,COUNT(e.skipped) skip_known ${joins} WHERE ${f.where}${extra} GROUP BY ${group} ORDER BY ${order},${group} LIMIT ? OFFSET ?`,f.threshold*1000,...f.params,f.q.size,(f.q.page-1)*f.q.size);
  return {list,total:count,page:f.q.page,size:f.q.size,timezone:f.zone,threshold:f.threshold};
}
export function history(db:Db,user:string,input:unknown) {
  const f=filters(db,user,input),total=one<{total:number}>(db,`SELECT COUNT(*) total ${joins} WHERE ${f.where}`,...f.params)!.total;
  const list=rows(db,`SELECT e.*,t.title,t.uri,t.kind,t.identity_confidence,a.name artist,al.title album,t.artist_id,t.album_id,(SELECT COUNT(*) FROM event_sources WHERE event_id=e.id) sources ${joins} WHERE ${f.where} ORDER BY e.ts DESC,e.id DESC LIMIT ? OFFSET ?`,...f.params,f.q.size,(f.q.page-1)*f.q.size);
  return {list,total,page:f.q.page,size:f.q.size,timezone:f.zone};
}
export function provenance(db:Db,user:string,id:number) {
  return rows(db,'SELECT f.name,f.sha256,f.format,s.row_index,i.id import_id,i.started_at FROM event_sources s JOIN import_files f ON f.id=s.file_id JOIN imports i ON i.id=f.import_id JOIN listening_events e ON e.id=s.event_id WHERE s.event_id=? AND e.user_id=?',id,user);
}
type Event={id:number;ts:number;ms:number;track_id:string;artist_id:string;album_id:string|null;skipped:number|null;platform:string|null;kind:string;precision:string};
type Bin={date:string;ms:number;plays:number;events:number};
export function analytics(db:Db,user:string,input:unknown) {
  const f=filters(db,user,input),firsts=new Map(rows<{track_id:string;id:number}>(db,'SELECT track_id,id FROM (SELECT track_id,id,ROW_NUMBER() OVER(PARTITION BY track_id ORDER BY ts,id) ordinal FROM listening_events WHERE user_id=?) WHERE ordinal=1',user).map(x=>[x.track_id,x.id]));
  const dates=new Map<string,Bin>(),hours=Array.from({length:24},(_,hour)=>({hour,ms:0,events:0})),weekdays=Array.from({length:7},(_,weekday)=>({weekday,ms:0,events:0})),hourlyHeatmap=Array.from({length:168},(_,i)=>({weekday:Math.floor(i/24),hour:i%24,ms:0,events:0})),months=new Map<string,Bin>(),years=new Set<string>(),devices=new Map<string,{name:string;ms:number;events:number}>(),tracks=new Set<string>(),artists=new Set<string>(),albums=new Set<string>(),active=new Set<string>();
  let events=0,plays=0,ms=0,skips=0,skipKnown=0,newEvents=0,podcasts=0,legacy=0,first:number|null=null,last:number|null=null;
  let session:{start:number;end:number;ms:number;events:number;artists:Map<string,number>}|null=null;const sessions:{start:number;end:number;ms:number;events:number;artist_id:string|null}[]=[];
  const finish=()=>{if(session){const most=[...session.artists.entries()].sort((a,b)=>b[1]-a[1])[0]?.[0]||null;sessions.push({start:session.start,end:session.end,ms:session.ms,events:session.events,artist_id:most});sessions.sort((a,b)=>b.ms-a.ms);if(sessions.length>20)sessions.pop();}};
  const query=db.prepare(`SELECT e.id,e.ts,e.ms,e.track_id,e.skipped,e.platform,e.precision,t.artist_id,t.album_id,t.kind ${joins} WHERE ${f.where} ORDER BY e.ts,e.id`);
  for(const row of query.iterate(...f.params)) {
    const e=row as unknown as Event,d=DateTime.fromMillis(e.ts,{zone:f.zone}),date=d.toISODate()!,month=d.toFormat('yyyy-MM'),qualifies=e.ms>=f.threshold*1000;
    events++;ms+=e.ms;if(qualifies){plays++;active.add(date);}if(e.kind==='podcast')podcasts++;if(e.precision==='minute')legacy++;
    tracks.add(e.track_id);artists.add(e.artist_id);if(e.album_id)albums.add(e.album_id);if(first===null)first=e.ts;last=e.ts;
    if(e.skipped!==null){skipKnown++;skips+=e.skipped;}if(firsts.get(e.track_id)===e.id)newEvents++;
    for(const [map,key] of [[dates,date],[months,month]] as const){const b=map.get(key)||{date:key,ms:0,plays:0,events:0};b.ms+=e.ms;b.events++;b.plays+=Number(qualifies);map.set(key,b);}
    hours[d.hour].ms+=e.ms;hours[d.hour].events++;weekdays[d.weekday-1].ms+=e.ms;weekdays[d.weekday-1].events++;hourlyHeatmap[(d.weekday-1)*24+d.hour].ms+=e.ms;hourlyHeatmap[(d.weekday-1)*24+d.hour].events++;years.add(String(d.year));
    const platform=e.platform||'Unknown',device=devices.get(platform)||{name:platform,ms:0,events:0};device.ms+=e.ms;device.events++;devices.set(platform,device);
    const estimatedStart=e.ts-e.ms;if(!session||estimatedStart-session.end>30*60000){finish();session={start:estimatedStart,end:e.ts,ms:0,events:0,artists:new Map()};}
    session.end=Math.max(session.end,e.ts);session.start=Math.min(session.start,estimatedStart);session.ms+=e.ms;session.events++;session.artists.set(e.artist_id,(session.artists.get(e.artist_id)||0)+1);
  }
  finish();
  let streak=0,longestStreak=0,previous:DateTime|null=null;
  for(const date of [...active].sort()){const d=DateTime.fromISO(date,{zone:f.zone});streak=previous&&d.diff(previous,'days').days===1?streak+1:1;longestStreak=Math.max(longestStreak,streak);previous=d;}
  const span=first===null?0:Math.max(1,Math.round(DateTime.fromMillis((f.bounds.end??last!) - (f.bounds.end===null?0:1),{zone:f.zone}).startOf('day').diff(DateTime.fromMillis(f.bounds.start??first,{zone:f.zone}).startOf('day'),'days').days)+1);
  const daily=[...dates.values()],monthly=[...months.values()],weeklyMap=new Map<string,Bin>();
  for(const d of daily){const key=DateTime.fromISO(d.date,{zone:f.zone}).startOf('week').toISODate()!,bin=weeklyMap.get(key)||{date:key,ms:0,plays:0,events:0};bin.ms+=d.ms;bin.plays+=d.plays;bin.events+=d.events;weeklyMap.set(key,bin);}const weekly=[...weeklyMap.values()];
  const yearlyWinners:({year:string}&Record<string,unknown>)[]=[...years].sort().map(year=>{
    const yearBounds=periodBounds(year,f.zone);
    const start=Math.max(yearBounds.start!,f.bounds.start??-Infinity);
    const end=Math.min(yearBounds.end!,f.bounds.end??Infinity);
    return {year,...rankings(db,user,{
      ...f.q,period:'custom',start:DateTime.fromMillis(start,{zone:f.zone}).toISODate()!,
      end:DateTime.fromMillis(end-1,{zone:f.zone}).toISODate()!,page:1,size:1,
    },'tracks').list[0]};
  });
  return {metrics:{events,plays,ms,seconds:ms/1000,minutes:ms/60000,hours:ms/3600000,days:ms/86400000,tracks:tracks.size,artists:artists.size,albums:albums.size,first,last,dailyAverageMs:span?ms/span:0,weeklyAverageMs:span?ms/span*7:0,spanDays:span,activeDays:active.size,longestStreak,skips,skipKnown,skipRate:skipKnown?skips/skipKnown:null,repeatRate:events?(events-newEvents)/events:0,newEvents,podcasts,legacy},daily,weekly,monthly,hours,weekdays,hourlyHeatmap,devices:[...devices.values()].sort((a,b)=>b.ms-a.ms),sessions:sessions.map(s=>({...s,artist:one<{name:string}>(db,'SELECT name FROM artists WHERE id=?',s.artist_id)?.name})),yearlyWinners,years:[...years].sort(),timezone:f.zone,threshold:f.threshold,period:f.bounds,coverage:{status:events?'observed':'empty',message:'These are observed imported records. First/last dates and inactive dates do not prove completeness.',identity:'URI when supplied; exact names otherwise. Artist and album names cannot establish canonical Spotify identity.',clock:'All duration is attributed to the local end time of each event; clocks do not split plays across hours.',sessions:'Estimated starts from recorded duration; sessions split at gaps greater than 30 minutes. Offline overlaps can distort session spans.',albumCompletion:'Unavailable: an export does not establish the complete album track list or track duration.',listenerRanking:'Unavailable: personal exports contain no population denominator.'}};
}
export function insights(db:Db,user:string,input:unknown) {
  const f=filters(db,user,input),data=analytics(db,user,input);
  const loyalty=rankings(db,user,{...f.q,size:100},'artists');
  const discovery=rows(db,`SELECT t.id,t.title,a.name artist,MIN(e.ts) first_ts,COUNT(*) events,SUM(e.ms) ms ${joins} WHERE e.user_id=? GROUP BY t.id HAVING MIN(e.ts)>=? AND MIN(e.ts)<? ORDER BY ms DESC LIMIT 20`,user,f.bounds.start??0,f.bounds.end??Date.now()+86400000);
  const forgotten=rows(db,`SELECT t.id,t.title,a.name artist,MAX(e.ts) last_ts,COUNT(*) events,SUM(e.ms) ms ${joins} WHERE e.user_id=? GROUP BY t.id HAVING MAX(e.ts)<? AND COUNT(*)>=5 ORDER BY ms DESC LIMIT 20`,user,DateTime.now().minus({days:180}).toMillis());
  db.function('lv_year',(timestamp)=>String(DateTime.fromMillis(Number(timestamp),{zone:f.zone}).year));
  const rankEntity=z.enum(['tracks','artists']).parse((input as Record<string,unknown>)?.rankEntity||'tracks'),rankId=rankEntity==='artists'?'a.id':'t.id',rankTitle=rankEntity==='artists'?'a.name':'t.title';
  const rankingHistory=rows(db,`WITH yearly AS (SELECT CAST(lv_year(e.ts) AS TEXT) year,${rankId} id,${rankTitle} title,a.name artist,SUM(e.ms>=?) plays,SUM(e.ms) ms ${joins} WHERE ${f.where} GROUP BY year,${rankId}), ranked AS (SELECT *,ROW_NUMBER() OVER(PARTITION BY year ORDER BY plays DESC,ms DESC,id) rank FROM yearly) SELECT * FROM ranked WHERE rank<=20 ORDER BY year,rank`,f.threshold*1000,...f.params);
  const shares:(Record<string,unknown>&{share:number})[]=loyalty.list.map(x=>({...x,share:data.metrics.ms?Number(x.ms)/data.metrics.ms:0}));
  return {discovery,forgotten,loyalty:shares,rankingHistory,rankingTimezone:f.zone+' calendar years; full rankings calculated before selecting chart leaders',definitions:{discovery:'First observed listen in this period, not proof of first-ever listen. Ranked by recorded time.',forgotten:'At least 5 observed events and none in the last 180 days, ranked by recorded time.',loyalty:'Share of recorded listening milliseconds for this artist.',repeat:'Events beyond each item’s first observed timestamp divided by all events.'}};
}
