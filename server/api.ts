import express from 'express';
import formidable from 'formidable';
import { mkdir,unlink } from 'node:fs/promises';
import { createReadStream } from 'node:fs';
import { createHash } from 'node:crypto';
import { resolve,basename } from 'node:path';
import { z } from 'zod';
import { type Db, getSettings, rows, one, owner, receipt, transaction } from './db';
import { config,session,issueSession,requireSession,beginOAuth,finishOAuth,refreshIdentity,random,cookies,equals,setCookie } from './auth';
import { hash } from './normalize';
import { updateSettings,deleteHistory,requestKey,conflict } from './commands';
import { analytics,rankings,history,insights,provenance } from './analytics';
import { exportData,recapSvg } from './export';
import { Jobs } from './jobs';
import { LIMITS,type SourceFile } from './ingestion';

export function createApi(db:Db,dbPath:string) {
  const api=express.Router(),jobs=new Jobs(db,dbPath),loginAttempts=new Map<string,{n:number;at:number}>();
  let cache=new Map<string,unknown>();
  const cached=(user:string,query:unknown,fn:()=>unknown)=>{const stamp=one<{n:number}>(db,'SELECT COUNT(*) n FROM imports WHERE user_id=? AND status=?',user,'completed')?.n;const key=JSON.stringify([user,query,getSettings(db,user).revision,stamp]);if(cache.has(key))return cache.get(key);const result=fn();if(cache.size>10)cache.clear();cache.set(key,result);return result;};
  api.use((req,res,next)=>{const c=config();if(req.headers.host!==c.host)return res.status(403).json({error:'Host does not match APP_ORIGIN'});res.setHeader('Cache-Control','no-store');res.setHeader('X-Content-Type-Options','nosniff');res.setHeader('Referrer-Policy','no-referrer');next();});
  api.use(express.json({limit:'32kb'}));
  api.get('/session',(req,res)=>{const s=session(db,req),c=config();res.json({authenticated:!!s,csrf:s?.csrf,role:s?.role,spotifyConfigured:!!c.client,passphraseRequired:!!process.env.LOCAL_PASSPHRASE||c.secure,connection:s?one(db,'SELECT account_id,display_name,expires FROM spotify_accounts WHERE user_id=?',s.user_id):null,sync:{enabled:false,reason:'Policy-gated: analytics exclusively use personally imported files.'}});});
  api.post('/auth/local',(req,res)=>{
    if(req.headers.origin!==config().origin)throw Object.assign(new Error('Invalid login origin'),{status:403});
    const ip=req.socket.remoteAddress||'unknown',entry=loginAttempts.get(ip)||{n:0,at:Date.now()};if(Date.now()-entry.at>600000){entry.n=0;entry.at=Date.now();}entry.n++;loginAttempts.set(ip,entry);if(entry.n>20)throw Object.assign(new Error('Too many attempts. Try again in 10 minutes.'),{status:429});
    const pass=process.env.LOCAL_PASSPHRASE;
    if((config().secure&&!pass)|| (pass&&!equals(String(req.body?.passphrase||''),pass)))throw Object.assign(new Error('Local passphrase did not match or is not configured'),{status:401});
    if(!pass&&!['127.0.0.1','::ffff:127.0.0.1','::1'].includes(ip))throw Object.assign(new Error('Passwordless login is loopback-only'),{status:403});
    issueSession(db,res,owner(db));res.json({authenticated:true});
  });
  api.get('/auth/spotify',(req,res)=>{if(session(db,req)?.role==='agent')throw Object.assign(new Error('Spotify consent requires the owner browser'),{status:403});beginOAuth(db,req,res);});
  api.get('/auth/spotify/callback',async(req,res)=>{try {await finishOAuth(db,req,res);}catch(e){const error=e as Error&{status?:number};res.status(error.status||400).send('<html><body style="font:18px system-ui;padding:3rem"><h1>Spotify connection incomplete</h1><p>'+error.message.replace(/[<>&]/g,'')+'</p><a href="/settings">Return to account settings</a></body></html>');}});
  api.post('/auth/logout',(req,res)=>{const s=requireSession(db,req,true);db.prepare('DELETE FROM sessions WHERE token_hash=?').run(hash(cookies(req).lv_session||''));if(s.role==='agent')db.prepare('DELETE FROM agent_sessions WHERE token_hash=?').run(hash(req.headers.authorization!.slice(7)));setCookie(res,'lv_session','',0);res.json({loggedOut:true});});
  api.post('/auth/disconnect',(req,res)=>{const s=requireSession(db,req,true,true);transaction(db,()=>{db.prepare('DELETE FROM spotify_accounts WHERE user_id=?').run(s.user_id);receipt(db,s.user_id,'account.disconnect.v1','spotify',{tokensRemoved:true});});res.json({disconnected:true});});
  api.post('/auth/verify',async(req,res)=>{const s=requireSession(db,req,true,true);res.json(await refreshIdentity(db,s.user_id));});
  api.post('/agent-sessions',(req,res)=>{const s=requireSession(db,req,true,true),token=random();db.prepare('INSERT INTO agent_sessions VALUES (?,?,?)').run(hash(token),s.user_id,Date.now()+3600000);res.json({token,expires:Date.now()+3600000,grants:['query','import','settings','export'],warning:'Private token shown once; never put it in logs or source control.'});});
  api.delete('/agent-sessions',(req,res)=>{const s=requireSession(db,req,true,true);db.prepare('DELETE FROM agent_sessions WHERE user_id=?').run(s.user_id);res.json({revoked:true});});
  api.get('/settings',(req,res)=>res.json(getSettings(db,requireSession(db,req).user_id)));
  api.patch('/settings',(req,res)=>{const s=requireSession(db,req,true);res.json(updateSettings(db,s.user_id,requestKey(req.headers['idempotency-key']),req.body,s.actor));cache.clear();});
  api.get('/analytics',(req,res)=>{const s=requireSession(db,req);res.json(cached(s.user_id,req.query,()=>analytics(db,s.user_id,req.query)));});
  api.get('/rankings',(req,res)=>{const s=requireSession(db,req),entity=z.enum(['tracks','artists','albums']).parse(req.query.entity||'tracks');res.json(rankings(db,s.user_id,req.query,entity));});
  api.get('/history',(req,res)=>res.json(history(db,requireSession(db,req).user_id,req.query)));
  api.get('/events/:id/sources',(req,res)=>res.json(provenance(db,requireSession(db,req).user_id,z.coerce.number().int().positive().parse(req.params.id))));
  api.get('/insights',(req,res)=>res.json(insights(db,requireSession(db,req).user_id,req.query)));
  api.get('/imports',(req,res)=>res.json(rows(db,'SELECT * FROM imports WHERE user_id=? ORDER BY started_at DESC',requireSession(db,req).user_id)));
  api.get('/imports/:id',(req,res)=>res.json(jobs.get(requireSession(db,req).user_id,z.string().uuid().parse(req.params.id))));
  api.post('/imports/:id/cancel',(req,res)=>res.json(jobs.cancel(requireSession(db,req,true).user_id,z.string().uuid().parse(req.params.id))));
  api.post('/imports',async(req,res)=>{
    const s=requireSession(db,req,true),key=requestKey(req.headers['idempotency-key']),tmp=resolve(process.env.DATA_DIR||'data','tmp');await mkdir(tmp,{recursive:true});let files:SourceFile[]=[];
    const form=formidable({uploadDir:tmp,maxFileSize:LIMITS.upload,maxTotalFileSize:LIMITS.upload,maxFiles:50,allowEmptyFiles:false,keepExtensions:false});
    const uploaded:string[]=[];form.on('file',(_name,file)=>uploaded.push(file.filepath));
    try {
      const [,fileMap]=await form.parse(req);const flat=Object.values(fileMap).flat().filter(Boolean);
      if(!flat.length)throw new Error('Select at least one Spotify ZIP or JSON file');
      for(const f of flat){if(!f)continue;const name=basename(f.originalFilename||'history.json');if(!/\.(zip|json)$/i.test(name))throw new Error('Select JSON or ZIP files');const h=createHash('sha256');for await(const chunk of createReadStream(f.filepath))h.update(chunk);files.push({path:f.filepath,name,sha256:h.digest('hex')});}
      const result=jobs.start(s.user_id,key,files,s.actor);if(result.reused)await Promise.all(uploaded.map(p=>unlink(p).catch(()=>{})));res.status(202).json(result);
    }catch(e){await Promise.all(uploaded.map(p=>unlink(p).catch(()=>{})));throw e;}
  });
  api.get('/export',async(req,res)=>await exportData(db,requireSession(db,req).user_id,req.query,res,String(req.query.format||'csv')));
  api.get('/recap.svg',(req,res)=>{const svg=recapSvg(db,requireSession(db,req).user_id,req.query);res.setHeader('Content-Type','image/svg+xml');res.setHeader('Content-Disposition','attachment; filename="listenvault-recap.svg"');res.send(svg);});
  api.delete('/history',(req,res)=>{const s=requireSession(db,req,true,true);if(jobs.busy())throw conflict('Wait for the active import before deleting');res.json(deleteHistory(db,s.user_id,req.body,requestKey(req.headers['idempotency-key'])));cache.clear();});
  api.get('/diagnostics',(req,res)=>{const s=requireSession(db,req);res.json({events:one(db,'SELECT COUNT(*) count FROM listening_events WHERE user_id=?',s.user_id),imports:one(db,'SELECT COUNT(*) count FROM imports WHERE user_id=?',s.user_id),pageCount:one(db,'PRAGMA page_count'),pageSize:one(db,'PRAGMA page_size'),receipts:rows(db,'SELECT * FROM receipts WHERE user_id=? ORDER BY created_at DESC LIMIT 30',s.user_id),policy:{sync:false,metadata:false,source:'user imports only'},databaseVersion:1});});
  api.post('/sync/enable',(req,res)=>{requireSession(db,req,true);res.status(403).json({error:'Live listening analytics are policy-gated. This build has no implementation or enable switch.'});});
  api.use((error:Error&{status?:number;code?:string},_req:express.Request,res:express.Response,_next:express.NextFunction)=>{
    if(res.headersSent){res.destroy();return;}const status=error instanceof z.ZodError?400:error.message.includes('database is locked')?409:error.status||400;
    res.status(status).json({error:error instanceof z.ZodError?'Invalid input: '+error.issues.map(i=>i.path.join('.')+' '+i.message).slice(0,3).join('; '):error.message.includes('database is locked')?'An import is committing. Retry after it finishes.':error.message.slice(0,240)});
  });
  return api;
}
