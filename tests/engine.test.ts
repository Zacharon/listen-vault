import { describe,it,expect,beforeEach,afterEach } from 'vitest';
import { mkdtemp,writeFile,rm,stat } from 'node:fs/promises';
import { mkdirSync } from 'node:fs';
import { resolve } from 'node:path';
import { join } from 'node:path';
import { Readable } from 'node:stream';
import { randomUUID } from 'node:crypto';
import yazl from 'yazl';
import { createWriteStream } from 'node:fs';
import { once } from 'node:events';
import { openDb,owner,one,rows,getSettings,type Db } from '../server/db';
import { jsonRecords,importSources,safeEntry,LIMITS } from '../server/ingestion';
import { analytics,history,rankings,periodBounds,provenance,insights } from '../server/analytics';
import { normalize,hash } from '../server/normalize';
import { updateSettings } from '../server/commands';
import { fixtureRecord,writeFixture } from '../scripts/fixture';
import { DateTime } from 'luxon';
let dir:string,db:Db;
beforeEach(async()=>{mkdirSync('evidence/restore-guard/testroots',{recursive:true});dir=await mkdtemp(resolve('evidence/restore-guard/testroots/listenvault-test-'));db=openDb(join(dir,'test.sqlite'));owner(db);});
afterEach(async()=>{db.close();await rm(dir,{recursive:true,force:true});});
async function ingest(records:unknown[],name='endsong_test.json',user='owner') {const path=join(dir,randomUUID()+'.json'),text=JSON.stringify(records);await writeFile(path,text);return ingestFiles([{path,name,sha256:hash(text)}],user);}
async function ingestFiles(files:{path:string;name:string;sha256:string}[],user='owner'){const id=randomUUID();db.prepare("INSERT INTO imports(id,user_id,status,started_at) VALUES (?,?,'queued',?)").run(id,user,new Date().toISOString());const result=await importSources(db,user,id,files);return {id,...result};}
describe('normalization and streaming framing',()=>{
  it('discards sensitive identifiers and preserves available playback flags',()=>{const n=normalize(fixtureRecord(0))!;expect(n.offline).toBe(1);expect(n.skipped).toBe(1);expect(JSON.stringify(n)).not.toContain('DO-NOT-STORE');expect(normalize({ts:'bad'})).toBeNull();});
  it('accepts split UTF-8 and escaped JSON without buffering an array',async()=>{const text=JSON.stringify([{title:'Música { \\" \n \u2603',nested:{a:[1,2]}}]),bytes=Buffer.from(text),out=[];for await(const r of jsonRecords(Readable.from([...bytes].map(b=>Buffer.from([b])))))out.push(r);expect(out).toEqual(JSON.parse(text));});
  it('rejects malformed framing, truncated arrays and large individual records',async()=>{for(const text of ['[{"x":1},]','[{"x":1}','[1]','[]garbage','[{"x":"'+ 'a'.repeat(LIMITS.record)+'"}]'])await expect(async()=>{for await(const _ of jsonRecords(Readable.from([text]))) { /* exhaust */ }}).rejects.toThrow();});
  it('rejects invalid durations and timezone-free extended timestamps',()=>{expect(normalize({...fixtureRecord(1),ms_played:-1})).toBeNull();expect(normalize({...fixtureRecord(1),ts:'2026-01-01T00:00:00'})).toBeNull();});
});
describe('durable source analytics',()=>{
  it('selects yearly winners only from the selected date window',async()=>{
    const inside={...fixtureRecord(1),ts:'2024-07-03T17:00:00Z',ms_played:60000};
    const outside={...fixtureRecord(2),ts:'2024-01-03T17:00:00Z',ms_played:120000};
    await ingest([inside,outside,outside]);
    const partial=analytics(db,'owner',{period:'custom',start:'2024-07-01',end:'2024-07-31'});
    expect(partial.yearlyWinners).toMatchObject([{year:'2024',name:inside.master_metadata_track_name,plays:1}]);
    expect(analytics(db,'owner',{period:'2024'}).yearlyWinners).toMatchObject([{year:'2024',name:outside.master_metadata_track_name,plays:2}]);
  });
  it('counts one first observed event even when identical legitimate repeats share its timestamp',async()=>{const event=fixtureRecord(1);await ingest([event,event,event]);const d=analytics(db,'owner',{});expect(d.metrics.newEvents).toBe(1);expect(d.metrics.repeatRate).toBeCloseTo(2/3);expect(d.weekly.reduce((n,b)=>n+b.ms,0)).toBe(d.metrics.ms);expect(d.hourlyHeatmap.reduce((n,b)=>n+b.events,0)).toBe(3);});
  it('calculates artist ranking changes in the configured local year',async()=>{await ingest([{...fixtureRecord(1),ts:'2021-01-01T02:00:00Z'},{...fixtureRecord(2),ts:'2021-01-01T02:01:00Z'}]);const data=insights(db,'owner',{rankEntity:'artists'});expect(data.rankingHistory).toHaveLength(2);expect(data.rankingHistory[0].year).toBe('2020');expect(data.rankingHistory[0].title).toContain('Synthetic artist');});
  it('keeps newer state and rolls back settings when the receipt cannot commit; state survives reopen',async()=>{const old=getSettings(db,'owner');db.exec("CREATE TRIGGER receipt_failure BEFORE INSERT ON receipts BEGIN SELECT RAISE(ABORT,'synthetic receipt failure'); END;");expect(()=>updateSettings(db,'owner',randomUUID(),{revision:0,value:{...old.value,threshold:0}})).toThrow('receipt failure');expect(getSettings(db,'owner').revision).toBe(0);expect(rows(db,'SELECT * FROM request_keys')).toHaveLength(0);db.exec('DROP TRIGGER receipt_failure');await ingest([fixtureRecord(1)]);db.close();db=openDb(join(dir,'test.sqlite'));expect(analytics(db,'owner',{}).metrics.events).toBe(1);expect(rows(db,'SELECT * FROM receipts')).toHaveLength(1);});
  it('is idempotent while retaining close and identical legitimate repeat occurrences',async()=>{const a=fixtureRecord(1),b={...a,ts:new Date(Date.parse(a.ts)+1000).toISOString()},first=await ingest([a,a,b]);expect(first.accepted).toBe(3);const second=await ingest([a,a,b]);expect(second.duplicates).toBe(3);expect(analytics(db,'owner',{}).metrics.events).toBe(3);expect(provenance(db,'owner',Number(one(db,'SELECT id FROM listening_events')!.id))).toHaveLength(2);});
  it('matches a play by time, track and length when a later export changes its other fields',async()=>{
    const a=fixtureRecord(1),named={...fixtureRecord(2),spotify_track_uri:null};
    expect((await ingest([a,named])).accepted).toBe(2);
    const later=[{...a,master_metadata_album_album_name:'Renamed album',master_metadata_track_name:'Renamed track',skipped:!a.skipped,platform:'Android'},{...named,master_metadata_album_album_name:'Renamed album',skipped:null}];
    expect(await ingest(later)).toMatchObject({accepted:0,duplicates:2});
    expect(analytics(db,'owner',{}).metrics.events).toBe(2);
    expect(provenance(db,'owner',Number(one(db,'SELECT id FROM listening_events')!.id))).toHaveLength(2);
  });
  it('keeps repeats within one file even when their other fields differ, and re-imports them cleanly',async()=>{
    const a=fixtureRecord(1),b={...a,platform:'Android'};
    expect((await ingest([a,b,a])).accepted).toBe(3);
    expect(await ingest([b,a])).toMatchObject({accepted:0,duplicates:2});
    expect(await ingest([b,b,b,b])).toMatchObject({accepted:1,duplicates:3});
    expect(await ingest([a,a,b,b])).toMatchObject({accepted:0,duplicates:4});
    expect(analytics(db,'owner',{}).metrics.events).toBe(4);
  });
  it('still counts plays that differ in time, track, length, owner or source precision',async()=>{
    const a={...fixtureRecord(1),ts:'2024-01-01T00:00:00Z'};
    await ingest([a]);
    expect((await ingest([{...a,ts:'2024-01-01T00:00:01Z'}])).accepted).toBe(1);
    expect((await ingest([{...a,ms_played:a.ms_played+1}])).accepted).toBe(1);
    expect((await ingest([{...a,spotify_track_uri:fixtureRecord(2).spotify_track_uri}])).accepted).toBe(1);
    expect((await ingest([{endTime:'2024-01-01 00:00',trackName:a.master_metadata_track_name,artistName:a.master_metadata_album_artist_name,msPlayed:a.ms_played}])).accepted).toBe(1);
    db.prepare('INSERT INTO users VALUES (?,?,?)').run('other','Other','now');
    expect((await ingest([a],'endsong_test.json','other')).accepted).toBe(1);
  });
  it('handles overlapping files and reports exact source-backed totals',async()=>{const records=Array.from({length:3000},(_,i)=>fixtureRecord(i));await ingest(records);await ingest(records.slice(2000));const d=analytics(db,'owner',{});expect(d.metrics.ms).toBe(records.reduce((n,r)=>n+r.ms_played,0));expect(d.metrics.events).toBe(3000);expect(rankings(db,'owner',{size:100}).total).toBe(120);expect(rankings(db,'owner',{page:2,size:100}).list).toHaveLength(20);expect(rankings(db,'owner',{},'artists').total).toBe(12);expect(d.metrics.skipKnown).toBe(3000);});
  it('separates similar names, missing-URI fallbacks, legacy, podcasts and invalid rows',async()=>{await ingest([fixtureRecord(1),{...fixtureRecord(2),master_metadata_album_artist_name:'Synthetic artist 1 ',spotify_track_uri:null},{...fixtureRecord(3),master_metadata_album_artist_name:'Synthetic Artist 1'}, {endTime:'2023-01-01 00:00',trackName:'Old song',artistName:'Old artist',msPlayed:123456},{ts:'2023-01-01T00:00:00Z',ms_played:60000,episode_name:'Episode',episode_show_name:'Show',spotify_episode_uri:'spotify:episode:'+'a'.repeat(22)},{}]);const d=analytics(db,'owner',{});expect(d.metrics.events).toBe(5);expect(d.metrics.podcasts).toBe(1);expect(d.metrics.legacy).toBe(1);expect(d.metrics.artists).toBe(4);expect(history(db,'owner',{q:'Old song'}).total).toBe(1);});
  it('handles DST calendar boundaries, both repeated autumn hours and eligibility rules',async()=>{const spring=periodBounds('custom','America/New_York','2024-03-10','2024-03-10');expect(spring.end!-spring.start!).toBe(23*3600000);const fall=periodBounds('custom','America/New_York','2024-11-03','2024-11-03');expect(fall.end!-fall.start!).toBe(25*3600000);await ingest([{...fixtureRecord(1),ts:'2024-11-03T05:30:00Z'},{...fixtureRecord(1),ts:'2024-11-03T06:30:00Z'},{...fixtureRecord(0),ts:'2024-11-04T05:00:00Z'}]);const d=analytics(db,'owner',{period:'custom',start:'2024-11-03',end:'2024-11-03'});expect(d.metrics.events).toBe(2);expect(d.hours[1].events).toBe(2);expect(d.metrics.plays).toBe(2);expect(analytics(db,'owner',{threshold:0}).metrics.plays).toBe(3);expect(periodBounds('today','America/New_York',undefined,undefined,DateTime.fromISO('2024-11-03T12:00:00Z')).start).toBe(fall.start);});
  it('rolls back all archive records and receipts after a late parse failure',async()=>{const good=join(dir,'good.json'),bad=join(dir,'bad.json');await writeFile(good,JSON.stringify([fixtureRecord(1)]));await writeFile(bad,'[{"ts":');await expect(ingestFiles([{path:good,name:'endsong_good.json',sha256:'test'},{path:bad,name:'endsong_bad.json',sha256:'test'}])).rejects.toThrow();expect(one(db,'SELECT COUNT(*) n FROM listening_events')!.n).toBe(0);expect(one(db,'SELECT COUNT(*) n FROM receipts')!.n).toBe(0);});
  it('enforces per-user reads and source visibility',async()=>{db.prepare('INSERT INTO users VALUES (?,?,?)').run('other','Other','now');db.prepare('INSERT INTO settings SELECT ?,value,revision FROM settings WHERE user_id=?').run('other','owner');await ingest([fixtureRecord(1)]);expect(history(db,'other',{}).total).toBe(0);expect(analytics(db,'other',{}).metrics.events).toBe(0);expect(provenance(db,'other',1)).toEqual([]);});
  it('persists settings, recovers retries, refuses mismatch/stale writes and commits a receipt once',()=>{const old=getSettings(db,'owner'),key=randomUUID(),value={...old.value,threshold:0};const result=updateSettings(db,'owner',key,{value,revision:0});expect(updateSettings(db,'owner',key,{value,revision:0})).toEqual(result);expect(()=>updateSettings(db,'owner',key,{value:{...value,threshold:1},revision:0})).toThrow('different input');expect(()=>updateSettings(db,'owner',randomUUID(),{value,revision:0})).toThrow('another session');expect(rows(db,'SELECT * FROM receipts')).toHaveLength(1);});
});
async function zipFile(path:string,entries:{name:string;data:Buffer}[]) {const zip=new yazl.ZipFile();entries.forEach(e=>zip.addBuffer(e.data,e.name));zip.end();const stream=createWriteStream(path);zip.outputStream.pipe(stream);await once(stream,'finish');}
describe('archives and resource bounds',()=>{
  it('imports supported ZIP variants and ignores readme files',async()=>{const path=join(dir,'history.zip');await zipFile(path,[{name:'Streaming_History_Audio_2020.json',data:Buffer.from(JSON.stringify([fixtureRecord(1)]))},{name:'Read Me.txt',data:Buffer.from('readme')}]);const r=await ingestFiles([{path,name:'history.zip',sha256:'test'}]);expect(r.accepted).toBe(1);expect(r.warnings.some(x=>x.includes('ignored'))).toBe(true);});
  it('rejects path traversal, absolute paths, backslashes and decompression bombs',async()=>{for(const p of ['../endsong.json','/endsong.json','C:/endsong.json','folder\\endsong.json'])expect(safeEntry(p)).toBe(false);const path=join(dir,'bomb.zip');await zipFile(path,[{name:'endsong_bomb.json',data:Buffer.from(' '.repeat(1000000))}]);await expect(ingestFiles([{path,name:'bomb.zip',sha256:'test'}])).rejects.toThrow('decompression');expect(one(db,'SELECT COUNT(*) n FROM listening_events')!.n).toBe(0);});
  it('imports and verifies 200,000 source events within a bounded child-compatible memory envelope',async()=>{const path=join(dir,'large.json'),expected=await writeFixture(path,200000),start=performance.now();const r=await ingestFiles([{path,name:'Streaming_History_Audio_large.json',sha256:'test'}]);const importMs=performance.now()-start,queryStart=performance.now(),d=analytics(db,'owner',{}),queryMs=performance.now()-queryStart;expect(d.metrics.events).toBe(expected.events);expect(d.metrics.ms).toBe(expected.ms);expect(d.metrics.plays).toBe(expected.qualifying);expect(r.peakRss).toBeLessThan(550*1024*1024);expect((await stat(path)).size).toBeGreaterThan(50000000);const verify=await ingestFiles([{path,name:'Streaming_History_Audio_large.json',sha256:'test'}]);expect(verify.duplicates).toBe(200000);expect(one(db,'SELECT COUNT(*) n FROM listening_events')!.n).toBe(200000);await writeFile('evidence/large-history.json',JSON.stringify({events:200000,expectedMs:expected.ms,qualifying:expected.qualifying,importMs,analyticsMs:queryMs,peakRssMiB:r.peakRss/1048576,walBytes:(await stat(join(dir,'test.sqlite-wal'))).size,synthetic:true,node:process.version},null,2));},600000);
});
