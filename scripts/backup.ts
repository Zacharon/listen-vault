import { inspectVaultKey } from '../server/restore-key-identity';
import { assertRestoreReady } from '../server/restore-recovery';
import { openDb } from '../server/db';
import { mkdir,copyFile,writeFile,readFile,open } from 'node:fs/promises';
import { resolve } from 'node:path';
import { existsSync } from 'node:fs';
import { randomUUID } from 'node:crypto';
import { hash } from '../server/normalize';
export async function createBackup(data:string) {
assertRestoreReady(data);
const identity=inspectVaultKey(data);
const destination=resolve(data,'backups',new Date().toISOString().replace(/[:.]/g,'-')+'-'+randomUUID());await mkdir(destination,{recursive:true});
const db=openDb(resolve(data,'listenvault.sqlite'));db.prepare('VACUUM INTO ?').run(resolve(destination,'listenvault.sqlite'));db.close();
const key=resolve(data,'key.bin');const includesKey=identity.mode==='generated';if(includesKey)await copyFile(key,resolve(destination,'key.bin'));
const bytes=await readFile(resolve(destination,'listenvault.sqlite'));await writeFile(resolve(destination,'manifest.json'),JSON.stringify({schema:1,createdAt:new Date().toISOString(),databaseSha256:hash(bytes),includesKey,keySha256:includesKey?hash(await readFile(resolve(destination,'key.bin'))):null,keyMode:identity.mode,externalKeySha256:identity.mode==='external'?identity.fingerprint:null,note:'Private normalized listening data and encrypted Spotify identity tokens. Keep this directory private. External TOKEN_ENCRYPTION_KEY and .env are not copied.'},null,2));for(const name of ['listenvault.sqlite',...(includesKey?['key.bin']:[]),'manifest.json']){const file=await open(resolve(destination,name),'r+');try{await file.sync();}finally{await file.close();}}
return destination;
}
if(process.argv[1]&&resolve(process.argv[1])===resolve('scripts/backup.ts'))console.log('Backup created: '+await createBackup(resolve(process.env.DATA_DIR||'data')));
