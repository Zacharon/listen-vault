import { it,expect } from 'vitest';
import { mkdirSync,mkdtempSync,writeFileSync,readFileSync,rmSync,existsSync,readdirSync } from 'node:fs';
import { resolve,join } from 'node:path';
import { execFileSync } from 'node:child_process';
import { openDb,owner,getSettings,one } from '../server/db';
import { acquireLifecycle } from '../server/lifecycle';
import { assertRestoreReady,beginRestore,boundaries,recoverRestore } from '../server/restore-recovery';
import { hash } from '../server/normalize';
const root=resolve('evidence/restore-phase2/testroots');mkdirSync(root,{recursive:true});
function temp(){return mkdtempSync(join(root,'case-'));}
function makeDb(path:string,revision:number){const db=openDb(path);owner(db);db.prepare('UPDATE settings SET revision=?').run(revision);db.close();return readFileSync(path);}
function setup(){delete process.env.TOKEN_ENCRYPTION_KEY;const data=temp();acquireLifecycle(data,'server').close();const before=makeDb(join(data,'listenvault.sqlite'),7);const key=Buffer.alloc(32,7);writeFileSync(join(data,'key.bin'),key);const next=makeDb(join(data,'source.sqlite'),9);return {data,before,key,next,nextKey:Buffer.alloc(32,9)};}
const env=(data:string):NodeJS.ProcessEnv=>({NODE_ENV:'test',PATH:process.env.PATH,DATA_DIR:data});
const command=(data:string,args:string[])=>execFileSync(process.execPath,['--import','tsx','scripts/restore.ts',...args,'--app-stopped-and-restore'],{env:env(data),stdio:'pipe',encoding:'utf8'});
function assertPair(data:string,db:Buffer,key:Buffer|null){expect(hash(readFileSync(join(data,'listenvault.sqlite')))).toBe(hash(db));expect(existsSync(join(data,'key.bin'))?readFileSync(join(data,'key.bin')):null).toEqual(key);}
it('refuses missing/corrupt receipts, incomplete staging and unrecorded destination changes with recovery instructions',()=>{
 const s=setup();try{const dir=join(s.data,'restore-operations','00000000-0000-4000-8000-000000000000');mkdirSync(dir,{recursive:true});expect(()=>assertRestoreReady(s.data)).toThrow('--recover-original');writeFileSync(join(dir,'receipt.sqlite'),'bad');expect(()=>recoverRestore(s.data,'original')).toThrow('ambiguous');}finally{rmSync(s.data,{recursive:true,force:true});}
});
for(const boundary of boundaries)for(const recovery of ['original','replacement'] as const)it(`process death at ${boundary}: ${recovery} preserves exact pair and excludes startup`,()=>{
 const s=setup();try {
 const code=`import {readFileSync} from 'node:fs';import {acquireLifecycle} from './server/lifecycle.ts';import {beginRestore} from './server/restore-recovery.ts';const data=${JSON.stringify(s.data)};acquireLifecycle(data,'restore');beginRestore(data,{db:readFileSync(data+'/source.sqlite'),key:Buffer.alloc(32,9),backup:'synthetic-original'},point=>{if(point===${JSON.stringify(boundary)})process.exit(73);});`;
 expect(()=>execFileSync(process.execPath,['--import','tsx','--input-type=module','-e',code],{env:env(s.data),stdio:'pipe'})).toThrow();
 if(boundary==='before-initial-receipt'){expect(()=>assertRestoreReady(s.data)).toThrow('receipt missing');expect(()=>command(s.data,['--resume'])).toThrow();expect(()=>command(s.data,['--recover-original'])).toThrow();assertPair(s.data,s.before,s.key);return;}
 if(boundary!=='after-final')expect(()=>assertRestoreReady(s.data)).toThrow('unfinished');
 const preparing=boundaries.indexOf(boundary)<boundaries.indexOf('after-prepared');
 if(preparing&&recovery==='replacement') {expect(()=>command(s.data,['--resume'])).toThrow();command(s.data,['--recover-original']);assertPair(s.data,s.before,s.key);}
 else {command(s.data,[recovery==='original'?'--recover-original':'--resume']);assertPair(s.data,recovery==='original'?s.before:s.next,recovery==='original'?s.key:s.nextKey);}
 assertRestoreReady(s.data); // admission is the only point where normal app mutation may start.
 const db=openDb(join(s.data,'listenvault.sqlite'));expect(getSettings(db,'owner').revision).toBe(preparing||recovery==='original'?7:9);db.close();
 }finally{rmSync(s.data,{recursive:true,force:true});}
});
it('does not reread mutable source bytes; staged tampering and unexpected sidecars refuse before further replacement',()=>{
 const s=setup();try {const lock=acquireLifecycle(s.data,'restore');try{expect(()=>beginRestore(s.data,{db:s.next,key:s.nextKey,backup:'synthetic'},point=>{if(point==='after-prepared')throw Error('cancel');})).toThrow('cancel');}finally{lock.close();}
 writeFileSync(join(s.data,'source.sqlite'),'source changed after staging');const dir=join(s.data,'restore-operations',readdirSync(join(s.data,'restore-operations'))[0]);
 writeFileSync(join(dir,'after.key'),Buffer.alloc(32,1));expect(()=>command(s.data,['--resume'])).toThrow();assertPair(s.data,s.before,s.key);
 writeFileSync(join(dir,'after.key'),s.nextKey);writeFileSync(join(s.data,'listenvault.sqlite-wal'),'unknown');expect(()=>command(s.data,['--recover-original'])).toThrow();assertPair(s.data,s.before,s.key);
 }finally{rmSync(s.data,{recursive:true,force:true});}
});
it('keyless replacement removes obsolete generated key and exception preserves originals',()=>{const s=setup();try{const lock=acquireLifecycle(s.data,'restore');try{beginRestore(s.data,{db:s.next,key:null,backup:'synthetic'});}finally{lock.close();}assertPair(s.data,s.next,null);assertRestoreReady(s.data);}finally{rmSync(s.data,{recursive:true,force:true});}});
it('pending recovery and resume cannot bypass an idle lifecycle owner',()=>{const s=setup();try{const lock=acquireLifecycle(s.data,'server');try{expect(()=>command(s.data,['--resume'])).toThrow();expect(()=>command(s.data,['--recover-original'])).toThrow();}finally{lock.close();}assertPair(s.data,s.before,s.key);}finally{rmSync(s.data,{recursive:true,force:true});}});
import { createBackup } from '../scripts/backup';
it('existing CLI verifies generated/missing/external keys and source sidecars; preserves durable snapshots',async()=>{
 const s=setup();try {
 const backup=async(external?:string)=>{delete process.env.TOKEN_ENCRYPTION_KEY;if(external)process.env.TOKEN_ENCRYPTION_KEY=external;return createBackup(s.data);};
 const source=await backup();const manifest=JSON.parse(readFileSync(join(source,'manifest.json'),'utf8'));expect(manifest.keySha256).toBe(hash(s.key));
 writeFileSync(join(source,'listenvault.sqlite-wal'),'synthetic sidecar');expect(()=>command(s.data,[source])).toThrow();rmSync(join(source,'listenvault.sqlite-wal'));
 rmSync(join(source,'key.bin'));expect(()=>command(s.data,[source])).toThrow();writeFileSync(join(source,'key.bin'),s.key);
 const db=openDb(join(s.data,'listenvault.sqlite'));db.prepare('UPDATE settings SET revision=8').run();db.close();
 command(s.data,[source]);assertRestoreReady(s.data);expect(readdirSync(join(s.data,'backups')).length).toBe(2);
 const externalKey=Buffer.alloc(32,3).toString('base64');
 // Tokenless generated/external mode ambiguity is now refused, never relabeled.
 await expect(backup(externalKey)).rejects.toThrow('key configuration');delete process.env.TOKEN_ENCRYPTION_KEY;
 }finally{delete process.env.TOKEN_ENCRYPTION_KEY;rmSync(s.data,{recursive:true,force:true});}
});
it('staged DB/original corruption, changed destination, and missing final receipt never infer success',()=>{
 for(const damage of ['after.sqlite','before.sqlite','destination','receipt.sqlite']) {const s=setup();try{const lock=acquireLifecycle(s.data,'restore');try{expect(()=>beginRestore(s.data,{db:s.next,key:s.nextKey,backup:'synthetic'},point=>{if(point==='after-prepared')throw Error('cancel');})).toThrow('cancel');}finally{lock.close();}
 const dir=join(s.data,'restore-operations',readdirSync(join(s.data,'restore-operations'))[0]);if(damage==='destination')writeFileSync(join(s.data,'key.bin'),Buffer.alloc(32,2));else if(damage==='receipt.sqlite')rmSync(join(dir,damage));else writeFileSync(join(dir,damage),'corrupt');
 expect(()=>command(s.data,['--resume'])).toThrow();expect(()=>assertRestoreReady(s.data)).toThrow();
 }finally{rmSync(s.data,{recursive:true,force:true});}}
});
it('keyless deletion interruption resumes without keeping obsolete key; admitted work cannot overwrite newer app state',()=>{const s=setup();try{const lock=acquireLifecycle(s.data,'restore');try{expect(()=>beginRestore(s.data,{db:s.next,key:null,backup:'synthetic'},point=>{if(point==='after-key-replace')throw Error('interrupted after deletion');})).toThrow('interrupted');}finally{lock.close();}
 expect(existsSync(join(s.data,'key.bin'))).toBe(false);command(s.data,['--resume']);assertPair(s.data,s.next,null);assertRestoreReady(s.data);
 const db=openDb(join(s.data,'listenvault.sqlite'));db.prepare('UPDATE settings SET revision=99').run();db.close();expect(()=>command(s.data,['--recover-original'])).toThrow();const current=openDb(join(s.data,'listenvault.sqlite'));expect(getSettings(current,'owner').revision).toBe(99);current.close();
 }finally{rmSync(s.data,{recursive:true,force:true});}});
it('verified original recovery remains possible when the new staged key is damaged',()=>{const s=setup();try{const lock=acquireLifecycle(s.data,'restore');try{expect(()=>beginRestore(s.data,{db:s.next,key:s.nextKey,backup:'synthetic'},point=>{if(point==='after-db-replace')throw Error('interruption');})).toThrow('interruption');}finally{lock.close();}const dir=join(s.data,'restore-operations',readdirSync(join(s.data,'restore-operations'))[0]);writeFileSync(join(dir,'after.key'),'damaged');command(s.data,['--recover-original']);assertPair(s.data,s.before,s.key);assertRestoreReady(s.data);}finally{rmSync(s.data,{recursive:true,force:true});}});
