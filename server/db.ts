import { DatabaseSync, type SQLInputValue } from 'node:sqlite';
import { mkdirSync, readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { randomUUID } from 'node:crypto';
export const defaultSettings = { timezone: 'America/New_York', threshold: 30, theme: 'dark', sections: ['trend','tracks','clock'], hidden: [] as string[], savedFilters: [] as {name:string;start:string;end:string}[], defaultPeriod:'all', defaultChart:'daily' };
export type Settings = typeof defaultSettings;
export function openDb(path = resolve(process.env.DATA_DIR || './data', 'listenvault.sqlite')) {
  if (path !== ':memory:') mkdirSync(resolve(path, '..'), { recursive:true });
  const db = new DatabaseSync(path);
  db.exec('PRAGMA journal_mode=WAL; PRAGMA foreign_keys=ON; PRAGMA busy_timeout=5000; PRAGMA cache_size=-8192;');
  if (Number((db.prepare('PRAGMA user_version').get() as {user_version:number}).user_version) < 1) db.exec(readFileSync(resolve('migrations/001_initial.sql'),'utf8'));
  return db;
}
export type Db = ReturnType<typeof openDb>;
export function rows<T=Record<string,unknown>>(db:Db,sql:string,...params:SQLInputValue[]):T[] { return db.prepare(sql).all(...params) as T[]; }
export function one<T=Record<string,unknown>>(db:Db,sql:string,...params:SQLInputValue[]):T|undefined { return db.prepare(sql).get(...params) as T|undefined; }
export function owner(db:Db) {
  db.prepare('INSERT OR IGNORE INTO users VALUES (?,?,?)').run('owner','Your listening vault',new Date().toISOString());
  db.prepare('INSERT OR IGNORE INTO settings VALUES (?,?,0)').run('owner',JSON.stringify(defaultSettings));
  return 'owner';
}
export function getSettings(db:Db,user:string):{value:Settings;revision:number} {
  const row=one<{value:string;revision:number}>(db,'SELECT value,revision FROM settings WHERE user_id=?',user);
  if (!row) throw new Error('Settings unavailable');
  return {value:{...defaultSettings,...JSON.parse(row.value)},revision:row.revision};
}
export function transaction<T>(db:Db,fn:()=>T):T { db.exec('BEGIN IMMEDIATE'); try { const value=fn(); db.exec('COMMIT'); return value; } catch(e) { db.exec('ROLLBACK'); throw e; } }
export function receipt(db:Db,user:string,operation:string,target:string,summary:unknown,before:number|null=null,after:number|null=null,outcome='completed',recovery='Read committed result; restore a prior backup to reverse data changes',actor='authenticated-owner') {
  const id=randomUUID(); db.prepare('INSERT INTO receipts VALUES (?,?,?,?,?,?,?,?,?,?,?)').run(id,user,actor,operation,target,JSON.stringify(summary),before,after,outcome,recovery,new Date().toISOString()); return id;
}
