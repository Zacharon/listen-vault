import { it,expect } from 'vitest';
import { mkdtempSync,mkdirSync,rmSync } from 'node:fs';
import { resolve,join } from 'node:path';
import { execFileSync } from 'node:child_process';
import { openDb,owner } from '../server/db';
it('refuses restore when lifecycle state is unknown',()=>{
 mkdirSync('evidence/restore-guard/testroots',{recursive:true});
 const dir=mkdtempSync(resolve('evidence/restore-guard/testroots/case-'));
 try {const db=openDb(join(dir,'listenvault.sqlite'));owner(db);db.close();const env={...process.env,DATA_DIR:dir};const run=(file:string,args:string[]=[])=>execFileSync(process.execPath,['--import','tsx',resolve(file),...args],{env,encoding:'utf8',stdio:'pipe'});const output=run('scripts/backup.ts');const backup=output.trim().split('Backup created: ')[1];expect(()=>run('scripts/restore.ts',[backup,'--app-stopped-and-restore'])).toThrow();}finally{rmSync(dir,{recursive:true,force:true});}
});
import { acquireLifecycle } from '../server/lifecycle';
import { writeFileSync } from 'node:fs';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
it('excludes idle, active and simultaneous owners; releases a crashed process without PID guesses',async()=>{
 const dir=mkdtempSync(resolve('evidence/restore-guard/testroots/lock-'));
 try {
 const lock=acquireLifecycle(dir,'server');
 expect(()=>acquireLifecycle(dir,'restore')).toThrow('Lifecycle unavailable');
 expect(()=>acquireLifecycle(dir,'server')).toThrow('Lifecycle unavailable');
 const db=openDb(join(dir,'listenvault.sqlite'));owner(db);db.exec('BEGIN IMMEDIATE');
 expect(()=>acquireLifecycle(dir,'restore')).toThrow();db.exec('ROLLBACK');db.close();lock.close();
 acquireLifecycle(dir,'restore').close();
 const child=spawn(process.execPath,['--import','tsx','--input-type=module','-e',`import {acquireLifecycle} from './server/lifecycle.ts'; acquireLifecycle(${JSON.stringify(dir)},'server'); console.log('locked'); setInterval(()=>{},1000);`],{stdio:['ignore','pipe','pipe']});
 try {await once(child.stdout!,'data');expect(()=>acquireLifecycle(dir,'restore')).toThrow();}finally{child.kill();await once(child,'exit');}
 acquireLifecycle(dir,'restore').close();
 // Old timestamps and reused PIDs cannot influence an OS lock; malformed state fails closed.
 writeFileSync(join(dir,'lifecycle.sqlite'),'corrupt');expect(()=>acquireLifecycle(dir,'restore')).toThrow();
 }finally{rmSync(dir,{recursive:true,force:true});}
});
