// WHY: docs/decisions/restore-safety.md#staging-and-admission
import { inspectVaultKey,replacementIdentity,requireKeyConfiguration,requirePairIdentity,keyIdentitySchema } from './restore-key-identity';
import { DatabaseSync } from 'node:sqlite';
import { realpathSync, existsSync, mkdirSync, readdirSync, readFileSync, openSync, writeFileSync, fsyncSync, closeSync, renameSync, unlinkSync } from 'node:fs';
import { resolve,join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { randomUUID } from 'node:crypto';
import { z } from 'zod';
import { hash } from './normalize';
const digest=z.string().regex(/^[a-f0-9]{64}$/);
const pair=z.object({db:digest,key:digest.nullable()}).strict();
const stateSchema=z.object({version:z.literal(2),id:z.uuid(),data:z.string(),phase:z.enum(['preparing','prepared','db-intent','db-done','key-intent','key-done','complete','admitted']),direction:z.enum(['replacement','original']),before:pair,after:pair,originalIdentity:keyIdentitySchema,replacementIdentity:keyIdentitySchema,backup:z.string()}).strict();
type State=z.infer<typeof stateSchema>;
export type Fault=(boundary:string)=>void;
export const boundaries=['before-initial-receipt','after-initial-receipt','before-stage','after-stage-db','after-stage-key','after-stage-original-db','after-stage-original-key','before-verify','after-verify','before-prepared','after-prepared','before-db-intent','after-db-intent','before-db-replace','after-db-temp','after-db-replace','before-db-done','after-db-done','before-key-intent','after-key-intent','before-key-replace','after-key-temp','after-key-replace','before-key-done','after-key-done','before-final','after-final'] as const;
const instructions='Stop ListenVault. Run npm run restore -- --resume --app-stopped-and-restore (finish recorded pair), or --recover-original --app-stopped-and-restore (restore verified original pair). Keep restore-operations and backups; never delete receipts to bypass refusal.';
function refuse(reason:string):never {throw new Error(`Restore recovery refused: ${reason}. ${instructions}`);}
function durable(path:string,bytes:Buffer) {const fd=openSync(path,'wx',0o600);try{writeFileSync(fd,bytes);fsyncSync(fd);}finally{closeSync(fd);}}
function sidecars(path:string) {if(existsSync(path))path=realpathSync(path);for(const suffix of ['-wal','-shm','-journal'])if(existsSync(path+suffix))refuse(`SQLite sidecar exists: ${path+suffix}`);}
export function openSnapshot(path:string) {sidecars(path);return new DatabaseSync(pathToFileURL(resolve(path)).href+'?immutable=1',{readOnly:true});}
export function verifyDatabase(path:string) {sidecars(path);const db=openSnapshot(path);try{if(db.prepare('PRAGMA integrity_check').get()!.integrity_check!=='ok')refuse('SQLite integrity check failed');}finally{db.close();}}
function fingerprint(path:string) {return existsSync(path)?hash(readFileSync(path)):null;}
function current(data:string) {return {db:fingerprint(join(data,'listenvault.sqlite')),key:fingerprint(join(data,'key.bin'))};}
function journal(dir:string) {return join(dir,'receipt.sqlite');}
function save(dir:string,state:State) {
 const db=new DatabaseSync(journal(dir));try {db.exec('PRAGMA journal_mode=DELETE; PRAGMA synchronous=FULL; CREATE TABLE IF NOT EXISTS events (sequence INTEGER PRIMARY KEY, state TEXT NOT NULL, created_at TEXT NOT NULL);');db.prepare('INSERT INTO events(state,created_at) VALUES (?,?)').run(JSON.stringify(state),new Date().toISOString());}finally{db.close();}
}
function load(dir:string,data:string):State {
 try {if(!existsSync(journal(dir)))refuse('receipt missing');const db=new DatabaseSync(journal(dir),{readOnly:true});let value:unknown;
 try {if(db.prepare('PRAGMA integrity_check').get()!.integrity_check!=='ok')refuse('receipt integrity failed');const rows=db.prepare('SELECT state FROM events ORDER BY sequence').all();if(!rows.length)refuse('empty receipt');for(const row of rows)value=stateSchema.parse(JSON.parse(String(row.state)));}finally{db.close();}
 const state=stateSchema.parse(value);if(state.id!==dir.split(/[\\/]/).at(-1)||state.data!==resolve(data))refuse('receipt destination mismatch');return state;
 }catch(error){refuse(`invalid/ambiguous receipt (${error instanceof Error?error.message:'unknown'})`);}
}
function operations(data:string) {const root=join(data,'restore-operations');return existsSync(root)?readdirSync(root).map(id=>join(root,id)):[];}
function expected(state:State) {return state.direction==='replacement'?state.after:state.before;}
function exact(data:string,p:z.infer<typeof pair>) {sidecars(join(data,'listenvault.sqlite'));const actual=current(data);if(actual.db!==p.db||actual.key!==p.key)refuse('destination DB/key identity mismatch');}
function requireDirectionConfiguration(state:State) {
 const identity=state.direction==='original'?state.originalIdentity:state.replacementIdentity;
 requirePairIdentity(identity,expected(state).key);requireKeyConfiguration(identity);
}
export function assertRestoreReady(data:string) {
 for(const dir of operations(data)) {const state=load(dir,data);if(state.phase==='admitted'){requireDirectionConfiguration(state);continue;}if(state.phase!=='complete')refuse(`unfinished ${state.id}, phase ${state.phase}`);requireDirectionConfiguration(state);exact(data,expected(state));save(dir,{...state,phase:'admitted'});}
}
function staged(dir:string,label:'before'|'after',p:z.infer<typeof pair>) {
 const db=readFileSync(join(dir,label+'.sqlite'));if(hash(db)!==p.db)refuse('staged DB checksum mismatch');verifyDatabase(join(dir,label+'.sqlite'));
 const key=p.key===null?null:readFileSync(join(dir,label+'.key'));if(key&&hash(key)!==p.key)refuse('staged key checksum mismatch');return {db,key};
}
function replace(path:string,bytes:Buffer|null,fault:Fault,label:'db'|'key') {
 if(bytes===null){fault('after-'+label+'-temp');if(existsSync(path))unlinkSync(path);return;}
 const tmp=path+'.restore-'+randomUUID();durable(tmp,bytes);fault('after-'+label+'-temp');renameSync(tmp,path);
}
function install(data:string,dir:string,state:State,fault:Fault) {
 requireDirectionConfiguration(state);sidecars(join(data,'listenvault.sqlite'));
 const actual=current(data);if(![state.before.db,state.after.db].includes(actual.db as string)||![state.before.key,state.after.key].includes(actual.key))refuse('destination has unrecorded DB/key bytes');
 // Load and verify both immutable inputs before the first destination write.
 // Install from these exact buffers, never re-read an unchecked source file.
 staged(dir,'before',state.before);const next=staged(dir,state.direction==='replacement'?'after':'before',expected(state));
 const phase=(name:State['phase'],before:string,after:string)=>{fault(before);state={...state,phase:name};save(dir,state);fault(after);};
 phase('db-intent','before-db-intent','after-db-intent');fault('before-db-replace');replace(join(data,'listenvault.sqlite'),next.db,fault,'db');fault('after-db-replace');
 phase('db-done','before-db-done','after-db-done');
 phase('key-intent','before-key-intent','after-key-intent');fault('before-key-replace');replace(join(data,'key.bin'),next.key,fault,'key');fault('after-key-replace');
 phase('key-done','before-key-done','after-key-done');exact(data,expected(state));verifyDatabase(join(data,'listenvault.sqlite'));
 phase('complete','before-final','after-final');return state;
}
export function beginRestore(data:string,input:{db:Buffer;key:Buffer|null;backup:string},fault:Fault=()=>{}) {
 assertRestoreReady(data);const id=randomUUID(),dir=join(data,'restore-operations',id);sidecars(join(data,'listenvault.sqlite'));
 const beforeDb=readFileSync(join(data,'listenvault.sqlite')),beforeKey=existsSync(join(data,'key.bin'))?readFileSync(join(data,'key.bin')):null;
 verifyDatabase(join(data,'listenvault.sqlite'));
 const originalIdentity=inspectVaultKey(data),afterIdentity=replacementIdentity(input.key);
 requirePairIdentity(originalIdentity,beforeKey?hash(beforeKey):null);
 const state:State={version:2,id,data:resolve(data),phase:'preparing',direction:'replacement',before:{db:hash(beforeDb),key:beforeKey?hash(beforeKey):null},after:{db:hash(input.db),key:input.key?hash(input.key):null},originalIdentity,replacementIdentity:afterIdentity,backup:input.backup};
 mkdirSync(dir,{recursive:true});fault('before-initial-receipt');save(dir,state);fault('after-initial-receipt');fault('before-stage');
 durable(join(dir,'after.sqlite'),input.db);fault('after-stage-db');if(input.key)durable(join(dir,'after.key'),input.key);fault('after-stage-key');
 durable(join(dir,'before.sqlite'),beforeDb);fault('after-stage-original-db');if(beforeKey)durable(join(dir,'before.key'),beforeKey);fault('after-stage-original-key');
 fault('before-verify');staged(dir,'after',state.after);staged(dir,'before',state.before);fault('after-verify');
 fault('before-prepared');save(dir,{...state,phase:'prepared'});fault('after-prepared');
 return install(data,dir,{...state,phase:'prepared'},fault);
}
export function recoverRestore(data:string,direction:'replacement'|'original',fault:Fault=()=>{}) {
 const all=operations(data).map(dir=>({dir,state:load(dir,data)}));const pending=all.filter(x=>x.state.phase!=='admitted');if(pending.length!==1)refuse('expected exactly one unadmitted operation');let {dir,state}=pending[0];
 requireDirectionConfiguration({...state,direction});
 if(state.phase==='preparing') {
  // Staging never touched destination. Only a verified unchanged original pair
  // may be acknowledged; incomplete staging cannot be rolled forward.
  if(direction!=='original')refuse('staging incomplete; use --recover-original');exact(data,state.before);verifyDatabase(join(data,'listenvault.sqlite'));state={...state,direction:'original',phase:'complete'};save(dir,state);return state;
 }
 state={...state,direction};save(dir,state);return install(data,dir,state,fault);
}
