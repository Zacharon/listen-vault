// WHY: docs/decisions/restore-safety.md#direction-specific-keys
import { DatabaseSync } from 'node:sqlite';
import { existsSync,readFileSync } from 'node:fs';
import { join,resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { createDecipheriv } from 'node:crypto';
import { z } from 'zod';
import { hash } from './normalize';
export const keyIdentitySchema=z.discriminatedUnion('mode',[
 z.object({mode:z.literal('none'),fingerprint:z.null()}).strict(),
 z.object({mode:z.literal('generated'),fingerprint:z.string().regex(/^[a-f0-9]{64}$/)}).strict(),
 z.object({mode:z.literal('external'),fingerprint:z.string().regex(/^[a-f0-9]{64}$/)}).strict()
]);
export type KeyIdentity=z.infer<typeof keyIdentitySchema>;
function externalKey() {const value=process.env.TOKEN_ENCRYPTION_KEY;if(!value)return null;const key=Buffer.from(value,'base64');if(key.length!==32)throw new Error('Restore key identity: external key must be 32 bytes');return key;}
export function replacementIdentity(key:Buffer|null):KeyIdentity {
 const external=externalKey();if(key&&external)throw new Error('Restore key identity: generated replacement requires external key unset');
 if(key&&key.length!==32)throw new Error('Restore key identity: generated key must be 32 bytes');
 return key?{mode:'generated',fingerprint:hash(key)}:external?{mode:'external',fingerprint:hash(external)}:{mode:'none',fingerprint:null};
}
// Resolve only the configured effective key, and prove it against every stored
// encrypted field. Never search candidate keys or infer an unavailable old key.
// No token/plaintext or key bytes leave this function.
export function inspectVaultKey(data:string):KeyIdentity {
 const path=resolve(data,'listenvault.sqlite'),external=externalKey(),keyPath=join(data,'key.bin');
 const generated=existsSync(keyPath)?readFileSync(keyPath):null;
 if(external&&generated)throw new Error('Restore key identity: original mode ambiguous (external configuration and generated key coexist); refusing before backup or replacement');
 const key=external||generated;
 if(key&&key.length!==32)throw new Error('Restore key identity: original key must be 32 bytes');
 const hasSidecars=['-wal','-shm','-journal'].some(s=>existsSync(path+s));
 const db=new DatabaseSync(hasSidecars?path:pathToFileURL(path).href+'?immutable=1',{readOnly:true});
 try {
 const fields=db.prepare('SELECT encrypted_tokens AS value FROM spotify_accounts UNION ALL SELECT verifier AS value FROM oauth_attempts').all();
 for(const row of fields) {
  if(!key)throw new Error('Restore key identity: original encryption key unavailable; use original configuration before restore');
  try {const b=Buffer.from(String(row.value),'base64'),cipher=createDecipheriv('aes-256-gcm',key,b.subarray(0,12));cipher.setAuthTag(b.subarray(12,28));JSON.parse(Buffer.concat([cipher.update(b.subarray(28)),cipher.final()]).toString('utf8'));}
  catch {throw new Error('Restore key identity: configured key cannot verify original encrypted data; unsupported transition refused before replacement. Use original configuration; no original key identity was inferred.');}
 }
 return external?{mode:'external',fingerprint:hash(external)}:generated?{mode:'generated',fingerprint:hash(generated)}:{mode:'none',fingerprint:null};
 }finally{db.close();}
}
export function requireKeyConfiguration(identity:KeyIdentity) {
 const key=externalKey();
 if(identity.mode==='external' ? !key||hash(key)!==identity.fingerprint : !!key)throw new Error('Restore key identity: requested direction requires its recorded '+identity.mode+' key configuration (external encryption key mismatch). Set the matching original or replacement configuration before retrying.');
}
export function requirePairIdentity(identity:KeyIdentity,keyHash:string|null) {
 if(identity.mode==='generated'?keyHash!==identity.fingerprint:keyHash!==null)throw new Error('Restore key identity: DB/key pair metadata mismatch');
}
