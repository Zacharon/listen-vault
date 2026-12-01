import { assertRestoreReady } from '../server/restore-recovery';
import { hash } from '../server/normalize';
import { acquireLifecycle } from '../server/lifecycle';
import { it,expect } from 'vitest';
import { mkdtemp,rm,readdir,readFile,writeFile,mkdir } from 'node:fs/promises';
import { join,resolve } from 'node:path';
import { tmpdir } from 'node:os';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { openDb,owner,getSettings,one } from '../server/db';
import { randomUUID } from 'node:crypto';
import { importSources } from '../server/ingestion';
import { fixtureRecord } from '../scripts/fixture';
const run=promisify(execFile);
it('creates a consistent backup, restores source state and rejects tampering before replacement',async()=>{
  await mkdir(resolve('evidence/restore-guard/testroots'),{recursive:true});
  const directory=await mkdtemp(resolve('evidence/restore-guard/testroots/recovery-')),dbPath=join(directory,'listenvault.sqlite');let db=openDb(dbPath);
  try {
    acquireLifecycle(directory,'server').close();owner(db);const input=join(directory,'endsong.json');await writeFile(input,JSON.stringify([fixtureRecord(1)]));const id=randomUUID();db.prepare("INSERT INTO imports(id,user_id,status,started_at) VALUES (?,'owner','queued','now')").run(id);await importSources(db,'owner',id,[{path:input,name:'endsong.json',sha256:'synthetic'}]);db.close();
    await writeFile(join(directory,'key.bin'),Buffer.alloc(32,7));
    const env={...process.env,DATA_DIR:directory};await run(process.execPath,['--import','tsx',resolve('scripts/backup.ts')],{env});const backupDir=join(directory,'backups',(await readdir(join(directory,'backups')))[0]);
    db=openDb(dbPath);db.prepare('DELETE FROM listening_events').run();db.prepare('UPDATE settings SET revision=revision+1').run();db.close();
    await run(process.execPath,['--import','tsx',resolve('scripts/restore.ts'),backupDir,'--app-stopped-and-restore'],{env});assertRestoreReady(directory);db=openDb(dbPath);expect(one(db,'SELECT COUNT(*) n FROM listening_events')!.n).toBe(1);expect(getSettings(db,'owner').revision).toBe(0);expect(one(db,'SELECT COUNT(*) n FROM event_sources')!.n).toBe(1);db.close();
    expect(await readFile(join(directory,'key.bin'))).toEqual(Buffer.alloc(32,7));
    const backups=await readdir(join(directory,'backups'));expect(backups).toHaveLength(2);
    const pre=openDb(join(directory,'backups',backups.find(b=>join(directory,'backups',b)!==backupDir)!,'listenvault.sqlite'));expect(getSettings(pre,'owner').revision).toBe(1);expect(one(pre,'SELECT COUNT(*) n FROM listening_events')!.n).toBe(0);pre.close();
    const manifestPath=join(backupDir,'manifest.json'),manifest=JSON.parse(await readFile(manifestPath,'utf8'));manifest.databaseSha256='tampered';await writeFile(manifestPath,JSON.stringify(manifest));await expect(run(process.execPath,['--import','tsx',resolve('scripts/restore.ts'),backupDir,'--app-stopped-and-restore'],{env})).rejects.toThrow();db=openDb(dbPath);expect(one(db,'SELECT COUNT(*) n FROM listening_events')!.n).toBe(1);db.close();
    await writeFile(join(backupDir,'listenvault.sqlite'),'synthetic corrupt sqlite');manifest.databaseSha256=hash('synthetic corrupt sqlite');await writeFile(manifestPath,JSON.stringify(manifest));await expect(run(process.execPath,['--import','tsx',resolve('scripts/restore.ts'),backupDir,'--app-stopped-and-restore'],{env})).rejects.toThrow();db=openDb(dbPath);expect(one(db,'SELECT COUNT(*) n FROM listening_events')!.n).toBe(1);
  } finally {try{db.close();}catch{/* already closed */}await rm(directory,{recursive:true,force:true});}
});
