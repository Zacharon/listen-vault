// WHY: docs/decisions/restore-safety.md#original-proof-before-effects
import { inspectVaultKey } from '../server/restore-key-identity';
import { acquireLifecycle } from '../server/lifecycle';
import { assertRestoreReady,beginRestore,recoverRestore,verifyDatabase,openSnapshot } from '../server/restore-recovery';
import { createBackup } from './backup';
import { readFile } from 'node:fs/promises';
import { existsSync,realpathSync } from 'node:fs';
import { resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { hash } from '../server/normalize';
const source=process.argv[2],resume=process.argv.includes('--resume'),original=process.argv.includes('--recover-original');
if(!source||!process.argv.includes('--app-stopped-and-restore')||(resume&&original))throw new Error('Stop ListenVault first. Usage: npm run restore -- BACKUP_DIRECTORY | --resume | --recover-original --app-stopped-and-restore');
const data=resolve(process.env.DATA_DIR||'data'),lifecycle=acquireLifecycle(data,'restore');
try {
 if(resume||original) {
  const result=recoverRestore(data,original?'original':'replacement');console.log('Restore recovery completed: '+result.id+' ('+result.direction+'). Start ListenVault again.');
 } else {
 assertRestoreReady(data);
 const directory=resolve(source),input=resolve(directory,'listenvault.sqlite');
 if(input===resolve(data,'listenvault.sqlite')||(existsSync(input)&&existsSync(resolve(data,'listenvault.sqlite'))&&realpathSync(input)===realpathSync(resolve(data,'listenvault.sqlite'))))throw new Error('Backup cannot be the active database');
 verifyDatabase(input); // Standalone snapshots only: WAL/SHM/journal sidecars refuse.
 const manifest=JSON.parse(await readFile(resolve(directory,'manifest.json'),'utf8'));
 if(manifest.schema!==1||typeof manifest.includesKey!=='boolean')throw new Error('Unsupported backup manifest');
 const bytes=await readFile(input);if(hash(bytes)!==manifest.databaseSha256)throw new Error('Backup SHA-256 did not match');
 const key=manifest.includesKey?await readFile(resolve(directory,'key.bin')):null;
 if(key&&(key.length!==32||(manifest.keySha256&&hash(key)!==manifest.keySha256)))throw new Error('Backup key length/checksum mismatch');
 const external=process.env.TOKEN_ENCRYPTION_KEY;
 if(key&&external)throw new Error('Generated-key backup requires TOKEN_ENCRYPTION_KEY to be unset');
 if(manifest.keyMode==='external'&&(!external||Buffer.from(external,'base64').length!==32||hash(Buffer.from(external,'base64'))!==manifest.externalKeySha256))throw new Error('Supply the matching external TOKEN_ENCRYPTION_KEY before restore');
 // Legacy keyless snapshots have no verifiable external-key identity.
 if(!key&&manifest.keyMode!=='external') {
  if(external)throw new Error('Keyless backup has no external-key identity; refusing ambiguous pairing');
  const check=openSnapshot(input);try{if(Number(check.prepare('SELECT COUNT(*) n FROM spotify_accounts').get()!.n)>0)throw new Error('Backup contains identity tokens but no verifiable encryption key');}finally{check.close();}
 }
 if(!existsSync(resolve(data,'listenvault.sqlite')))throw new Error('Destination database missing; initialize and stop ListenVault first');
 // Prove the ORIGINAL effective key before checkpoint, backup or receipt writes.
 inspectVaultKey(data);
 // Recover/checkpoint the stopped destination before preserving its raw standalone
 // identity. SQLite handles a hot rollback journal; no sidecar is blindly discarded.
 const live=new DatabaseSync(resolve(data,'listenvault.sqlite'));
 try {live.exec('PRAGMA busy_timeout=0; BEGIN EXCLUSIVE; ROLLBACK;');const checkpoint=live.prepare('PRAGMA wal_checkpoint(TRUNCATE)').get();if(checkpoint&&Number(checkpoint.busy)!==0)throw new Error('Destination checkpoint busy');}finally{live.close();}
 for(const suffix of ['-wal','-shm','-journal'])if(existsSync(resolve(data,'listenvault.sqlite'+suffix)))throw new Error('Destination SQLite sidecar remains after checkpoint; refusing replacement');
 const saved=await createBackup(data);verifyDatabase(resolve(saved,'listenvault.sqlite'));
 const savedManifest=JSON.parse(await readFile(resolve(saved,'manifest.json'),'utf8'));
 if(hash(await readFile(resolve(saved,'listenvault.sqlite')))!==savedManifest.databaseSha256)throw new Error('Pre-restore backup checksum failed');
 if(savedManifest.includesKey&&hash(await readFile(resolve(saved,'key.bin')))!==savedManifest.keySha256)throw new Error('Pre-restore key checksum failed');
 console.log('Verified pre-restore backup: '+saved);
 const result=beginRestore(data,{db:bytes,key,backup:saved});console.log('Restored verified staged pair. Receipt: '+resolve(data,'restore-operations',result.id,'receipt.sqlite')+'. Start ListenVault again.');
 }
}finally{lifecycle.close();}
