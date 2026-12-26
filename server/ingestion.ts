import { createReadStream } from 'node:fs';
import { stat } from 'node:fs/promises';
import { Transform, type Readable } from 'node:stream';
import { randomUUID, createHash } from 'node:crypto';
import yauzl, {type Entry} from 'yauzl';
import { normalize } from './normalize';
import { type Db, receipt } from './db';

export const LIMITS={upload:512*1024*1024,json:512*1024*1024,total:2*1024*1024*1024,record:256*1024,entries:300,ratio:200};
export type SourceFile={path:string;name:string;sha256:string};
export type Progress={examined:number;accepted:number;excluded:number;duplicates:number;unmatched:number;file:string;warnings:string[];first_ts:number|null;last_ts:number|null};
// Spotify exports are top-level arrays of objects. Assemble at most one bounded object;
// JSON.parse validates each object, while this framing validates the full array and EOF.
export async function* jsonRecords(stream:Readable,maxBytes=LIMITS.json):AsyncGenerator<unknown> {
  const decoder=new TextDecoder('utf-8',{fatal:true}); let bytes=0,state:'open'|'value'|'object'|'separator'|'end'='open',record='',depth=0,quoted=false,escape=false,afterComma=false;
  const consume=function*(chunk:string) {
    for(const char of chunk) {
      if(state==='object') {
        record+=char; if(record.length>LIMITS.record) throw new Error('One record exceeds 256 KiB');
        if(quoted) {if(escape) escape=false; else if(char==='\\') escape=true; else if(char==='"') quoted=false;}
        else if(char==='"') quoted=true;
        else if(char==='{' || char==='[') depth++;
        else if(char==='}' || char===']') { if(--depth===0) { const value=JSON.parse(record); record='';state='separator'; yield value; } }
      } else if(/\s/.test(char)) continue;
      else if(state==='open' && char==='[') state='value';
      else if(state==='value' && char==='{') {state='object';record='{';depth=1;quoted=false;afterComma=false;}
      else if(state==='value' && char===']' && !afterComma) state='end';
      else if(state==='separator' && char===',') {state='value';afterComma=true;}
      else if(state==='separator' && char===']') state='end';
      else throw new Error('Expected a JSON array containing history objects');
    }
  };
  for await(const chunk of stream) {bytes+=Buffer.byteLength(chunk);if(bytes>maxBytes) {stream.destroy();throw new Error('JSON exceeds decompression limit');}yield* consume(decoder.decode(chunk,{stream:true}));}
  yield* consume(decoder.decode());
  if((state as string)!=='end') throw new Error('Incomplete JSON; import rolled back');
}
export function safeEntry(name:string) { return name.length<=512 && !name.includes('\\') && !name.startsWith('/') && !name.includes('\0') && !/^[A-Za-z]:/.test(name) && !name.split('/').some(p=>p==='..' || p==='.' || (p==='' && !name.endsWith('/'))); }
const isHistory=(name:string)=>/^(endsong.*|Streaming_History_(Audio|Video).*|StreamingHistory.*)\.json$/i.test(name.split('/').pop()||'');
export async function importSources(db:Db,user:string,importId:string,files:SourceFile[],onProgress:(p:Progress)=>void=()=>{},actor='authenticated-owner') {
  const p:Progress={examined:0,accepted:0,excluded:0,duplicates:0,unmatched:0,file:'',warnings:[],first_ts:null,last_ts:null};
  const warn=(v:string)=>{if(p.warnings.length<25&&!p.warnings.includes(v))p.warnings.push(v);};
  let totalBytes=0,found=0,peakRss=process.memoryUsage().rss;
  db.exec('BEGIN IMMEDIATE');
  try {
    db.prepare("UPDATE imports SET status='running' WHERE id=? AND user_id=?").run(importId,user);
    db.exec('CREATE TEMP TABLE IF NOT EXISTS occurrence_counts (play TEXT PRIMARY KEY,n INTEGER NOT NULL);');
    const artistStmt=db.prepare('INSERT OR IGNORE INTO artists VALUES (?,?)'),albumStmt=db.prepare('INSERT OR IGNORE INTO albums VALUES (?,?,?)'),trackStmt=db.prepare('INSERT OR IGNORE INTO tracks VALUES (?,?,?,?,?,?,?)'),rel=db.prepare('INSERT OR IGNORE INTO track_artists VALUES (?,?)');
    const counter=db.prepare('INSERT INTO occurrence_counts VALUES (?,1) ON CONFLICT(play) DO UPDATE SET n=n+1 RETURNING n');
    const add=db.prepare('INSERT INTO listening_events(user_id,track_id,ts,ms,platform,country,reason_start,reason_end,skipped,shuffle,offline,private_session,offline_ts,precision,fingerprint,occurrence) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)');
    // A play is its time, length and track. Album names and playback flags can change between exports.
    // The nth copy in one file pairs with the nth stored copy, so real repeats keep their count.
    const byTrack=db.prepare('SELECT id FROM listening_events WHERE user_id=? AND track_id=? AND ts=? AND ms=? AND precision=? ORDER BY id LIMIT 1 OFFSET ?');
    const byName=db.prepare('SELECT e.id FROM listening_events e INDEXED BY events_user_time CROSS JOIN tracks t ON t.id=e.track_id WHERE e.user_id=? AND e.ts=? AND e.ms=? AND e.precision=? AND t.uri IS NULL AND t.kind=? AND t.title=? AND t.artist_id=? ORDER BY e.id LIMIT 1 OFFSET ?');
    const provenance=db.prepare('INSERT INTO event_sources VALUES (?,?,?)');
    async function consume(stream:Readable,name:string) {
      found++;p.file=name;db.exec('DELETE FROM occurrence_counts');
      const fileId=randomUUID(),digest=createHash('sha256');let fileBytes=0,row=0;const before={...p};let format='empty';
      db.prepare('INSERT INTO import_files VALUES (?,?,?,?,?,?,?,?,?,?)').run(fileId,importId,name,'pending','pending',0,0,0,0,0);
      const limiter=new Transform({transform(chunk,_encoding,cb){ fileBytes+=chunk.length;totalBytes+=chunk.length;digest.update(chunk);if(totalBytes>LIMITS.total)cb(new Error('Archive exceeds total decompression limit'));else cb(null,chunk); }});
      stream.on('error',e=>limiter.destroy(e));stream.pipe(limiter);
      try {
        for await(const raw of jsonRecords(limiter)) {
          row++;p.examined++;const n=normalize(raw);
          if(!n) {p.excluded++;warn('Rows with unsupported content or invalid fields were excluded.');continue;}
          format=n.precision==='minute'?'legacy':'extended';
          if(n.precision==='minute')warn('Legacy records have minute precision, no album, and assumed UTC endTime. They cannot be safely deduplicated against extended format.');
          if(!n.uri) {p.unmatched++;warn('Some identities use exact names because Spotify URIs are unavailable.');}
          artistStmt.run(n.artistId,n.artist);if(n.albumId)albumStmt.run(n.albumId,n.album,n.artistId);
          trackStmt.run(n.trackId,n.title,n.artistId,n.albumId,n.uri,n.kind,n.uri?'uri':'name');rel.run(n.trackId,n.artistId);
          const play=JSON.stringify([n.ts,n.ms,n.precision,n.uri??[n.kind,n.title,n.artistId]]),occurrence=Number((counter.get(play) as {n:number}).n);
          const stored=(n.uri?byTrack.get(user,n.trackId,n.ts,n.ms,n.precision,occurrence-1):byName.get(user,n.ts,n.ms,n.precision,n.kind,n.title,n.artistId,occurrence-1)) as {id:number}|undefined;
          const eventId=stored?Number(stored.id):Number(add.run(user,n.trackId,n.ts,n.ms,n.platform,n.country,n.reason_start,n.reason_end,n.skipped,n.shuffle,n.offline,n.private_session,n.offline_ts,n.precision,n.fingerprint,occurrence).lastInsertRowid);
          if(stored)p.duplicates++;else p.accepted++;
          provenance.run(eventId,fileId,row);
          p.first_ts=p.first_ts===null?n.ts:Math.min(p.first_ts,n.ts);p.last_ts=p.last_ts===null?n.ts:Math.max(p.last_ts,n.ts);
          if(row%2000===0) {peakRss=Math.max(peakRss,process.memoryUsage().rss);onProgress({...p});}
        }
      } finally {stream.destroy();limiter.destroy();}
      db.prepare('UPDATE import_files SET sha256=?,format=?,examined=?,accepted=?,excluded=?,duplicates=?,bytes=? WHERE id=?').run(digest.digest('hex'),format,row,p.accepted-before.accepted,p.excluded-before.excluded,p.duplicates-before.duplicates,fileBytes,fileId);
      onProgress({...p});
    }
    for(const file of files) {
      if(/\.zip$/i.test(file.name)) {
        await new Promise<void>((resolve,reject)=>{
          yauzl.open(file.path,{lazyEntries:true,validateEntrySizes:true,strictFileNames:true},(error,zip)=>{
            if(error||!zip) return reject(new Error('Invalid ZIP archive'));let entries=0;let declared=0;let failed=false;
            const fail=(e:unknown)=>{if(!failed){failed=true;zip.close();reject(e);}};
            zip.on('error',()=>fail(new Error('ZIP validation failed')));zip.on('end',()=>{if(!failed)resolve();});
            zip.on('entry',(entry:Entry)=>{
              if(++entries>LIMITS.entries || !safeEntry(entry.fileName) || ((entry.externalFileAttributes>>>16)&0xf000)===0xa000 || (entry.generalPurposeBitFlag&1))return fail(new Error('Unsafe, encrypted, or excessive ZIP entries'));
              declared+=entry.uncompressedSize;
              if(entry.uncompressedSize>LIMITS.json || declared>LIMITS.total || entry.uncompressedSize>Math.max(1,entry.compressedSize)*LIMITS.ratio)return fail(new Error('ZIP decompression limits exceeded'));
              if(!isHistory(entry.fileName)){warn('Non-history ZIP entries were ignored.');zip.readEntry();return;}
              zip.openReadStream(entry,(err,stream)=>{if(err||!stream)return fail(new Error('Cannot read ZIP entry'));consume(stream,entry.fileName).then(()=>zip.readEntry(),fail);});
            });zip.readEntry();
          });
        });
      } else if(/\.json$/i.test(file.name)) {
        if((await stat(file.path)).size>LIMITS.json) throw new Error('JSON file too large');
        await consume(createReadStream(file.path,{highWaterMark:64*1024}),file.name);
      } else throw new Error('Only JSON or ZIP history files are supported');
    }
    if(!found)throw new Error('No supported history JSON found');
    warn('Observed first/last dates do not establish complete coverage. Export gaps cannot be verified.');
    db.prepare("UPDATE imports SET status='completed',finished_at=?,examined=?,accepted=?,excluded=?,duplicates=?,unmatched=?,warnings=?,first_ts=?,last_ts=?,revision=1 WHERE id=? AND user_id=?").run(new Date().toISOString(),p.examined,p.accepted,p.excluded,p.duplicates,p.unmatched,JSON.stringify(p.warnings),p.first_ts,p.last_ts,importId,user);
    const receiptId=receipt(db,user,'history.import.v1',importId,{examined:p.examined,accepted:p.accepted,duplicates:p.duplicates,files:found},0,1,'completed','Retry the same request key for this result; reimport is deduplicated. Restore a prior backup to reverse.',actor);
    db.exec('COMMIT');return {...p,receiptId,peakRss:Math.max(peakRss,process.memoryUsage().rss)};
  }catch(error){db.exec('ROLLBACK');throw error;}
}
