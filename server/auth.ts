import { randomBytes, timingSafeEqual, createCipheriv, createDecipheriv } from 'node:crypto';
import { readFileSync, writeFileSync, existsSync } from 'node:fs';
import { resolve } from 'node:path';
import type { Request,Response } from 'express';
import { z } from 'zod';
import { type Db, one, owner, receipt, transaction } from './db';
import { hash } from './normalize';
export const random=()=>randomBytes(32).toString('base64url');
export const equals=(a:string,b:string)=>timingSafeEqual(Buffer.from(hash(a)),Buffer.from(hash(b)));
export function cookies(req:Request) {return Object.fromEntries((req.headers.cookie||'').split(';').map(p=>p.trim().split('=')).filter(p=>p.length===2));}
export function config() {
  const origin=process.env.APP_ORIGIN||'http://127.0.0.1:3000',url=new URL(origin);
  if(url.origin!==origin || (!['127.0.0.1','[::1]'].includes(url.hostname)&&url.protocol!=='https:'))throw new Error('APP_ORIGIN must be exact HTTPS origin or HTTP loopback');
  return {origin,secure:url.protocol==='https:',host:url.host,client:process.env.SPOTIFY_CLIENT_ID||'',redirect:process.env.SPOTIFY_REDIRECT_URI||origin+'/api/auth/spotify/callback'};
}
export function setCookie(res:Response,name:string,value:string,maxAge:number) {res.cookie(name,value,{httpOnly:true,sameSite:'lax',secure:config().secure,path:'/',maxAge});}
export function session(db:Db,req:Request) {
  const bearer=req.headers.authorization?.startsWith('Bearer ')?req.headers.authorization.slice(7):null;
  if(bearer){const row=one<{user_id:string;expires:number}>(db,'SELECT * FROM agent_sessions WHERE token_hash=? AND expires>?',hash(bearer),Date.now());return row?{...row,csrf:'',role:'agent' as const,actor:'agent-session:'+hash(bearer).slice(0,12)}:undefined;}
  const token=cookies(req).lv_session,row=token?one<{user_id:string;csrf:string;expires:number}>(db,'SELECT * FROM sessions WHERE token_hash=? AND expires>?',hash(token),Date.now()):undefined;
  return row?{...row,role:'human' as const,actor:'owner-browser:'+hash(token!).slice(0,12)}:undefined;
}
export function issueSession(db:Db,res:Response,user:string) {const token=random(),csrf=random();db.prepare('INSERT INTO sessions VALUES (?,?,?,?)').run(hash(token),user,csrf,Date.now()+7*86400000);setCookie(res,'lv_session',token,7*86400000);return csrf;}
export function requireSession(db:Db,req:Request,write=false,human=false) {const s=session(db,req);if(!s)throw Object.assign(new Error('Sign in to your local vault'),{status:401});if(human&&s.role!=='human')throw Object.assign(new Error('This action requires the owner browser session'),{status:403});if(write&&s.role==='human'&&(req.headers.origin!==config().origin||!equals(String(req.headers['x-lv-csrf']||''),s.csrf)))throw Object.assign(new Error('Request verification failed'),{status:403});return s;}
function encryptionKey() {
  if(process.env.TOKEN_ENCRYPTION_KEY){const key=Buffer.from(process.env.TOKEN_ENCRYPTION_KEY,'base64');if(key.length!==32)throw new Error('TOKEN_ENCRYPTION_KEY must be 32 bytes');return key;}
  const path=resolve(process.env.DATA_DIR||'data','key.bin');if(!existsSync(path))writeFileSync(path,randomBytes(32),{mode:0o600,flag:'wx'});return readFileSync(path);
}
export function encrypt(value:unknown) {const nonce=randomBytes(12),cipher=createCipheriv('aes-256-gcm',encryptionKey(),nonce),data=Buffer.concat([cipher.update(JSON.stringify(value),'utf8'),cipher.final()]);return Buffer.concat([nonce,cipher.getAuthTag(),data]).toString('base64');}
export function decrypt(value:string) {const b=Buffer.from(value,'base64'),cipher=createDecipheriv('aes-256-gcm',encryptionKey(),b.subarray(0,12));cipher.setAuthTag(b.subarray(12,28));return JSON.parse(Buffer.concat([cipher.update(b.subarray(28)),cipher.final()]).toString('utf8'));}
export function beginOAuth(db:Db,req:Request,res:Response) {
  const c=config();if(!c.client)throw Object.assign(new Error('Configure SPOTIFY_CLIENT_ID in .env to connect Spotify'),{status:400});
  if(c.redirect!==c.origin+'/api/auth/spotify/callback')throw new Error('Redirect URI must exactly match APP_ORIGIN/api/auth/spotify/callback');
  const s=session(db,req);if(s?.role==='agent')throw Object.assign(new Error('Spotify consent requires the owner browser'),{status:403});if(!s&&!process.env.SPOTIFY_OWNER_ACCOUNT_ID)throw Object.assign(new Error('Open your local vault first to link your Spotify account'),{status:401});
  const state=random(),browser=random(),verifier=random();
  db.prepare('DELETE FROM oauth_attempts WHERE expires<?').run(Date.now());
  db.prepare('INSERT INTO oauth_attempts VALUES (?,?,?,?,?)').run(hash(state),hash(browser),encrypt(verifier),s?.user_id??null,Date.now()+600000);
  setCookie(res,'lv_oauth',browser,600000);
  const challenge=Buffer.from(hash(verifier),'hex').toString('base64url');
  // Basic account_id is available without email/private scopes. No analytics scopes.
  const params=new URLSearchParams({response_type:'code',client_id:c.client,redirect_uri:c.redirect,state,code_challenge_method:'S256',code_challenge:challenge});
  res.redirect('https://accounts.spotify.com/authorize?'+params);
}
export async function finishOAuth(db:Db,req:Request,res:Response,fetcher:typeof fetch=fetch) {
  const state=typeof req.query.state==='string'?req.query.state:'',browser=cookies(req).lv_oauth||'';
  const attempt=one<{browser_hash:string;verifier:string;user_id:string|null;expires:number}>(db,'SELECT * FROM oauth_attempts WHERE state_hash=?',hash(state));
  if(!attempt||attempt.expires<Date.now()||!equals(attempt.browser_hash,hash(browser)))throw Object.assign(new Error('Spotify consent expired or state did not match. Start again.'),{status:400});
  db.prepare('DELETE FROM oauth_attempts WHERE state_hash=?').run(hash(state));setCookie(res,'lv_oauth','',0);
  if(req.query.error){res.redirect('/settings?auth=declined');return;}
  const code=z.string().min(1).max(2000).parse(req.query.code),c=config();
  const response=await fetcher('https://accounts.spotify.com/api/token',{method:'POST',headers:{'Content-Type':'application/x-www-form-urlencoded'},body:new URLSearchParams({grant_type:'authorization_code',code,client_id:c.client,redirect_uri:c.redirect,code_verifier:decrypt(attempt.verifier)}),signal:AbortSignal.timeout(15000)});
  if(!response.ok)throw Object.assign(new Error('Spotify token exchange failed. Reconnect your account.'),{status:400});
  const tokens=z.object({access_token:z.string(),refresh_token:z.string(),expires_in:z.number().positive()}).parse(await response.json());
  const profileResponse=await fetcher('https://api.spotify.com/v1/me',{headers:{Authorization:'Bearer '+tokens.access_token},signal:AbortSignal.timeout(15000)});
  if(!profileResponse.ok)throw Object.assign(new Error('Spotify account unavailable. Check the app allowlist or reconnect.'),{status:400});
  const profile=z.object({account_id:z.string().min(1),display_name:z.string().nullable().optional()}).parse(await profileResponse.json());
  const linked=one<{account_id:string}>(db,'SELECT account_id FROM spotify_accounts WHERE user_id=?','owner');
  if((linked&&linked.account_id!==profile.account_id)||(!attempt.user_id&&profile.account_id!==process.env.SPOTIFY_OWNER_ACCOUNT_ID))throw Object.assign(new Error('This Spotify account is not the configured vault owner'),{status:403});
  const user=attempt.user_id||owner(db);
  transaction(db,()=>{db.prepare('INSERT INTO spotify_accounts VALUES (?,?,?,?,?) ON CONFLICT(user_id) DO UPDATE SET account_id=excluded.account_id,display_name=excluded.display_name,encrypted_tokens=excluded.encrypted_tokens,expires=excluded.expires').run(user,profile.account_id,profile.display_name||null,encrypt(tokens),Date.now()+tokens.expires_in*1000);receipt(db,user,'account.connect.v1','spotify',{identityOnly:true});});
  issueSession(db,res,user);res.redirect('/settings?auth=connected');
}
export async function refreshIdentity(db:Db,user:string,fetcher:typeof fetch=fetch) {
  const account=one<{encrypted_tokens:string;expires:number}>(db,'SELECT * FROM spotify_accounts WHERE user_id=?',user);if(!account)throw new Error('Spotify is disconnected');
  let tokens=decrypt(account.encrypted_tokens);
  if(account.expires<=Date.now()+60000) {
    const response=await fetcher('https://accounts.spotify.com/api/token',{method:'POST',headers:{'Content-Type':'application/x-www-form-urlencoded'},body:new URLSearchParams({grant_type:'refresh_token',refresh_token:tokens.refresh_token,client_id:config().client}),signal:AbortSignal.timeout(15000)});
    if(!response.ok){db.prepare('DELETE FROM spotify_accounts WHERE user_id=?').run(user);throw new Error('Spotify access expired or was revoked; reconnect');}
    const fresh=z.object({access_token:z.string(),refresh_token:z.string().optional(),expires_in:z.number().positive()}).parse(await response.json());tokens={...tokens,...fresh,refresh_token:fresh.refresh_token||tokens.refresh_token};
    db.prepare('UPDATE spotify_accounts SET encrypted_tokens=?,expires=? WHERE user_id=?').run(encrypt(tokens),Date.now()+fresh.expires_in*1000,user);
  }
  const response=await fetcher('https://api.spotify.com/v1/me',{headers:{Authorization:'Bearer '+tokens.access_token},signal:AbortSignal.timeout(15000)});
  if(!response.ok){if(response.status===401||response.status===403)db.prepare('DELETE FROM spotify_accounts WHERE user_id=?').run(user);throw new Error('Spotify could not verify access. Reconnect if it was revoked.');}
  return {verified:true};
}
