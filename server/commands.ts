import { z } from 'zod';
import { IANAZone } from 'luxon';
import { type Db, getSettings, transaction, one, receipt } from './db';
import { hash } from './normalize';
export const conflict=(message:string)=>Object.assign(new Error(message),{status:409});
export const requestKey=(input:unknown)=>z.string().uuid().parse(input);
export function prior(db:Db,user:string,key:string,operation:string,payloadHash:string) {
  const row=one<{operation:string;payload_hash:string;result:string}>(db,'SELECT * FROM request_keys WHERE user_id=? AND key=?',user,key);
  if(row){if(row.operation!==operation||row.payload_hash!==payloadHash)throw conflict('This retry key was used with different input');return JSON.parse(row.result);}return null;
}
export function saveResult(db:Db,user:string,key:string,operation:string,payloadHash:string,result:unknown) {db.prepare('INSERT INTO request_keys VALUES (?,?,?,?,?)').run(user,key,operation,payloadHash,JSON.stringify(result));}
const settingsSchema=z.object({revision:z.number().int().nonnegative(),value:z.object({timezone:z.string().refine(IANAZone.isValidZone),threshold:z.number().int().min(0).max(604800),theme:z.enum(['dark','light','system']),sections:z.array(z.enum(['trend','tracks','clock'])).length(3).refine(v=>new Set(v).size===3),hidden:z.array(z.enum(['trend','tracks','clock'])).max(3),savedFilters:z.array(z.object({name:z.string().min(1).max(60),start:z.string().regex(/^\d{4}-\d{2}-\d{2}$/),end:z.string().regex(/^\d{4}-\d{2}-\d{2}$/)})).max(50),defaultPeriod:z.string().max(30),defaultChart:z.enum(['daily','monthly'])}).strict()}).strict();
export function updateSettings(db:Db,user:string,key:string,input:unknown,actor='authenticated-owner') {
  const payload=settingsSchema.parse(input),payloadHash=hash(JSON.stringify(payload));
  return transaction(db,()=>{const previous=prior(db,user,key,'settings.update.v1',payloadHash);if(previous)return previous;
    const current=getSettings(db,user);if(current.revision!==payload.revision)throw conflict('Settings changed in another session. Reload before saving.');
    db.prepare('UPDATE settings SET value=?,revision=revision+1 WHERE user_id=?').run(JSON.stringify(payload.value),user);
    const result={...getSettings(db,user),receiptId:receipt(db,user,'settings.update.v1','settings',{fields:Object.keys(payload.value)},current.revision,current.revision+1,'completed','Retry identical key and payload to recover; stale writes conflict.',actor)};
    saveResult(db,user,key,'settings.update.v1',payloadHash,result);return result;
  });
}
export function deleteHistory(db:Db,user:string,input:unknown,key:string) {
  const p=z.object({confirmation:z.literal('DELETE MY LISTENING HISTORY'),revision:z.number().int()}).parse(input);
  const payloadHash=hash(JSON.stringify(p));
  return transaction(db,()=>{const previous=prior(db,user,key,'data.delete.v1',payloadHash);if(previous)return previous;const s=getSettings(db,user);if(s.revision!==p.revision)throw conflict('Settings revision changed. Reload first.');
    db.prepare('DELETE FROM listening_events WHERE user_id=?').run(user);db.prepare('DELETE FROM imports WHERE user_id=?').run(user);
    db.prepare("DELETE FROM request_keys WHERE user_id=? AND operation='history.import.v1'").run(user);
    db.exec('DELETE FROM track_artists WHERE track_id NOT IN (SELECT track_id FROM listening_events); DELETE FROM tracks WHERE id NOT IN (SELECT track_id FROM listening_events); DELETE FROM albums WHERE id NOT IN (SELECT album_id FROM tracks WHERE album_id IS NOT NULL); DELETE FROM artists WHERE id NOT IN (SELECT artist_id FROM tracks);');
    db.prepare('UPDATE settings SET revision=revision+1 WHERE user_id=?').run(user);
    const result={deleted:true,receiptId:receipt(db,user,'data.delete.v1','history',{allPersonalHistory:true},s.revision,s.revision+1,'completed','Irreversible in the app. Restore a prior backup while stopped.')};saveResult(db,user,key,'data.delete.v1',payloadHash,result);return result;
  });
}
