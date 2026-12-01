import {it,expect} from 'vitest';
import {mkdirSync,mkdtempSync,readFileSync,writeFileSync,rmSync,existsSync} from 'node:fs';
import {resolve,join} from 'node:path';
import {execFileSync} from 'node:child_process';
import {openDb,owner} from '../server/db';
import {encrypt,decrypt} from '../server/auth';
import {createBackup} from '../scripts/backup';
import {acquireLifecycle} from '../server/lifecycle';
import {assertRestoreReady} from '../server/restore-recovery';
const root=resolve('evidence/restore-phase2-cycle1/testroots');mkdirSync(root,{recursive:true});
const external=Buffer.alloc(32,3).toString('base64');
function config(data:string,key?:string){process.env.DATA_DIR=data;delete process.env.TOKEN_ENCRYPTION_KEY;if(key)process.env.TOKEN_ENCRYPTION_KEY=key;}
function tokenDb(data:string,key:string|undefined,revision:number){mkdirSync(data,{recursive:true});config(data,key);if(!key)writeFileSync(join(data,'key.bin'),Buffer.alloc(32,revision));const db=openDb(join(data,'listenvault.sqlite'));owner(db);const token=encrypt({refresh_token:'synthetic-only',revision});db.prepare('INSERT INTO spotify_accounts VALUES (?,?,?,?,?)').run('owner','synthetic-'+revision,'Synthetic',token,1234);db.close();return token;}
function cli(data:string,key:string|undefined,args:string[]){return execFileSync(process.execPath,['--import','tsx','scripts/restore.ts',...args,'--app-stopped-and-restore'],{env:{NODE_ENV:'test',PATH:process.env.PATH,DATA_DIR:data,...(key?{TOKEN_ENCRYPTION_KEY:key}:{})},stdio:'pipe'});}
for(const mode of ['generated-to-external','external-to-generated'])it(`refuses unsupported ${mode} CLI transition before replacement and preserves original token decryption`,async()=>{
 const base=mkdtempSync(join(root,'transition-')),data=join(base,'destination'),source=join(base,'source');try{
 const original=mode==='external-to-generated'?external:undefined,replacement=mode==='generated-to-external'?external:undefined;
 const token=tokenDb(data,original,7);acquireLifecycle(data,'server').close();tokenDb(source,replacement,9);config(source,replacement);const backup=await createBackup(source);
 const before=readFileSync(join(data,'listenvault.sqlite')),key=existsSync(join(data,'key.bin'))?readFileSync(join(data,'key.bin')):null;
 expect(()=>cli(data,replacement,[backup])).toThrow();expect(readFileSync(join(data,'listenvault.sqlite'))).toEqual(before);expect(existsSync(join(data,'key.bin'))?readFileSync(join(data,'key.bin')):null).toEqual(key);expect(existsSync(join(data,'backups'))).toBe(false);expect(existsSync(join(data,'restore-operations'))).toBe(false);
 expect(()=>cli(data,replacement,['--recover-original'])).toThrow();config(data,original);assertRestoreReady(data);expect(decrypt(token)).toEqual({refresh_token:'synthetic-only',revision:7});
 }finally{delete process.env.TOKEN_ENCRYPTION_KEY;rmSync(base,{recursive:true,force:true});}
});
import {beginRestore,recoverRestore,openSnapshot} from '../server/restore-recovery';
import {hash} from '../server/normalize';
import {DatabaseSync} from 'node:sqlite';
import {readdirSync} from 'node:fs';
const wrong=Buffer.alloc(32,5).toString('base64');
function receipt(data:string){const id=readdirSync(join(data,'restore-operations'))[0];return join(data,'restore-operations',id,'receipt.sqlite');}
function lastState(data:string){const db=new DatabaseSync(receipt(data),{readOnly:true});try{return JSON.parse(String(db.prepare('SELECT state FROM events ORDER BY sequence DESC LIMIT 1').get()!.state));}finally{db.close();}}
function restoredToken(data:string){const db=openSnapshot(join(data,'listenvault.sqlite'));try{return String(db.prepare('SELECT encrypted_tokens FROM spotify_accounts').get()!.encrypted_tokens);}finally{db.close();}}
function requireDecrypt(data:string,key:string|undefined,revision:number){config(data,key);expect(decrypt(restoredToken(data))).toEqual({refresh_token:'synthetic-only',revision});}
for(const mode of ['generated','external'])for(const direction of ['original','replacement'] as const)it(`actual ${mode} CLI restore/recovery ${direction} keeps original backup metadata and encrypted token identity`,async()=>{
 const base=mkdtempSync(join(root,'same-mode-')),data=join(base,'destination'),source=join(base,'source'),key=mode==='external'?external:undefined;
 try {tokenDb(data,key,7);acquireLifecycle(data,'server').close();tokenDb(source,key,9);config(source,key);const backup=await createBackup(source);
 cli(data,key,[backup]);const state=lastState(data);expect(state.version).toBe(2);expect(state.originalIdentity.mode).toBe(mode);expect(state.replacementIdentity.mode).toBe(mode);expect(state).not.toHaveProperty('externalKey');if(mode==='generated')expect(state.originalIdentity.fingerprint).not.toBe(state.replacementIdentity.fingerprint);expect(JSON.stringify(state)).not.toContain(external);expect(JSON.stringify(state)).not.toContain('synthetic-only');
 const manifest=JSON.parse(readFileSync(join(state.backup,'manifest.json'),'utf8'));expect(manifest.keyMode).toBe(mode);expect(manifest.includesKey).toBe(mode==='generated');expect(mode==='external'?manifest.externalKeySha256:manifest.keySha256).toBe(state.originalIdentity.fingerprint);
 const snapshot=readFileSync(receipt(data));const dbBefore=readFileSync(join(data,'listenvault.sqlite'));const keyBefore=existsSync(join(data,'key.bin'))?readFileSync(join(data,'key.bin')):null;
 expect(()=>cli(data,wrong,[direction==='original'?'--recover-original':'--resume'])).toThrow();expect(readFileSync(receipt(data))).toEqual(snapshot);expect(readFileSync(join(data,'listenvault.sqlite'))).toEqual(dbBefore);expect(existsSync(join(data,'key.bin'))?readFileSync(join(data,'key.bin')):null).toEqual(keyBefore);
 config(data,wrong);expect(()=>assertRestoreReady(data)).toThrow('configuration');expect(readFileSync(receipt(data))).toEqual(snapshot);
 cli(data,key,[direction==='original'?'--recover-original':'--resume']);const completeReceipt=readFileSync(receipt(data));config(data,wrong);expect(()=>assertRestoreReady(data)).toThrow('configuration');expect(readFileSync(receipt(data))).toEqual(completeReceipt);requireDecrypt(data,key,direction==='original'?7:9);assertRestoreReady(data);expect(lastState(data).direction).toBe(direction);expect(lastState(data).phase).toBe('admitted');
 config(data,wrong);expect(()=>assertRestoreReady(data)).toThrow('configuration');requireDecrypt(data,key,direction==='original'?7:9);
 // The verified pre-restore snapshot itself still decrypts under ORIGINAL config.
 const pre=join(base,'pre');mkdirSync(pre);writeFileSync(join(pre,'listenvault.sqlite'),readFileSync(join(state.backup,'listenvault.sqlite')));if(mode==='generated')writeFileSync(join(pre,'key.bin'),readFileSync(join(state.backup,'key.bin')));requireDecrypt(pre,key,7);
 }finally{delete process.env.TOKEN_ENCRYPTION_KEY;rmSync(base,{recursive:true,force:true});}
});
for(const direction of ['original','replacement'] as const)it(`preparing external ${direction} refuses wrong config before receipt/state writes`,()=>{
 const base=mkdtempSync(join(root,'preparing-')),data=join(base,'destination'),source=join(base,'source');try{
 tokenDb(data,external,7);tokenDb(source,external,9);acquireLifecycle(data,'server').close();config(data,external);const lock=acquireLifecycle(data,'restore');try{expect(()=>beginRestore(data,{db:readFileSync(join(source,'listenvault.sqlite')),key:null,backup:'synthetic'},point=>{if(point==='before-stage')throw Error('fault');})).toThrow('fault');}finally{lock.close();}
 const before=readFileSync(receipt(data));expect(()=>cli(data,wrong,[direction==='original'?'--recover-original':'--resume'])).toThrow();expect(readFileSync(receipt(data))).toEqual(before);
 if(direction==='replacement'){expect(()=>cli(data,external,['--resume'])).toThrow();expect(readFileSync(receipt(data))).toEqual(before);}
 cli(data,external,['--recover-original']);requireDecrypt(data,external,7);assertRestoreReady(data);
 }finally{delete process.env.TOKEN_ENCRYPTION_KEY;rmSync(base,{recursive:true,force:true});}
});
it('same-mode external different/missing original key refuses before backup/checkpoint; backup never relabels old tokens',async()=>{
 const base=mkdtempSync(join(root,'wrong-original-')),data=join(base,'destination'),source=join(base,'source');try{
 tokenDb(data,external,7);tokenDb(source,wrong,9);acquireLifecycle(data,'server').close();config(source,wrong);const backup=await createBackup(source);const before=readFileSync(join(data,'listenvault.sqlite'));
 expect(()=>cli(data,wrong,[backup])).toThrow();expect(()=>cli(data,undefined,[backup])).toThrow();expect(readFileSync(join(data,'listenvault.sqlite'))).toEqual(before);expect(existsSync(join(data,'backups'))).toBe(false);
 config(data,wrong);await expect(createBackup(data)).rejects.toThrow('cannot verify original');expect(existsSync(join(data,'backups'))).toBe(false);requireDecrypt(data,external,7);
 }finally{delete process.env.TOKEN_ENCRYPTION_KEY;rmSync(base,{recursive:true,force:true});}
});
it('legacy version-1 receipt cannot be inferred or silently migrated',()=>{
 const base=mkdtempSync(join(root,'legacy-')),data=join(base,'destination'),source=join(base,'source');try{
 tokenDb(data,external,7);tokenDb(source,external,9);acquireLifecycle(data,'server').close();config(data,external);const lock=acquireLifecycle(data,'restore');try{expect(()=>beginRestore(data,{db:readFileSync(join(source,'listenvault.sqlite')),key:null,backup:'synthetic'},point=>{if(point==='before-stage')throw Error('fault');})).toThrow('fault');}finally{lock.close();}
 const file=receipt(data),db=new DatabaseSync(file);const old=lastState(data);old.version=1;old.externalKey=old.replacementIdentity.fingerprint;delete old.originalIdentity;delete old.replacementIdentity;db.prepare('UPDATE events SET state=?').run(JSON.stringify(old));db.close();
 const before=readFileSync(file),destination=readFileSync(join(data,'listenvault.sqlite'));expect(()=>cli(data,external,['--recover-original'])).toThrow();expect(()=>assertRestoreReady(data)).toThrow('invalid/ambiguous');expect(readFileSync(file)).toEqual(before);expect(readFileSync(join(data,'listenvault.sqlite'))).toEqual(destination);
 }finally{delete process.env.TOKEN_ENCRYPTION_KEY;rmSync(base,{recursive:true,force:true});}
});
it('matching external/generated key bytes do not authorize inferred original mode or mislabeled backup',async()=>{
 const base=mkdtempSync(join(root,'same-bytes-')),data=join(base,'destination'),source=join(base,'source'),same=Buffer.alloc(32,7).toString('base64');try{
 tokenDb(data,undefined,7);tokenDb(source,same,9);acquireLifecycle(data,'server').close();config(source,same);const backup=await createBackup(source);const before=readFileSync(join(data,'listenvault.sqlite'));
 expect(()=>cli(data,same,[backup])).toThrow();config(data,same);await expect(createBackup(data)).rejects.toThrow('original mode ambiguous');expect(existsSync(join(data,'backups'))).toBe(false);expect(readFileSync(join(data,'listenvault.sqlite'))).toEqual(before);requireDecrypt(data,undefined,7);
 }finally{delete process.env.TOKEN_ENCRYPTION_KEY;rmSync(base,{recursive:true,force:true});}
});
