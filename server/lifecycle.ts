// WHY: docs/decisions/restore-safety.md#lifecycle-exclusion
import { DatabaseSync } from 'node:sqlite';
import { existsSync,mkdirSync } from 'node:fs';
import { resolve } from 'node:path';

// A separate OS-managed SQLite lock survives idle periods and is released on
// process death. Never infer liveness from PID, heartbeat age, or a missing file.
export function acquireLifecycle(data:string, mode:'server'|'restore') {
  mkdirSync(data,{recursive:true});
  const path=resolve(data,'lifecycle.sqlite');
  if(mode==='restore'&&!existsSync(path))throw new Error('Lifecycle state unknown. Start this version of ListenVault and stop it before restore.');
  const db=new DatabaseSync(path);
  try {
    db.exec('PRAGMA busy_timeout=0; PRAGMA locking_mode=EXCLUSIVE; BEGIN EXCLUSIVE;');
    if(mode==='server') db.exec('CREATE TABLE IF NOT EXISTS lifecycle (version INTEGER NOT NULL CHECK(version=1)); INSERT INTO lifecycle SELECT 1 WHERE NOT EXISTS (SELECT 1 FROM lifecycle);');
    const rows=db.prepare('SELECT version FROM lifecycle').all();
    if(rows.length!==1||rows[0].version!==1)throw new Error('Unknown lifecycle version');
    // Commit initialization then immediately retain the exclusive connection lock.
    db.exec('COMMIT; BEGIN EXCLUSIVE;');
    return {close(){db.close();}};
  } catch(error) {db.close();throw new Error('Lifecycle unavailable: server/restore is running, or state is invalid. Stop ListenVault; do not delete lifecycle files.',{cause:error});}
}
