import { fork,type ChildProcess } from 'node:child_process';
import { resolve } from 'node:path';
import { unlink } from 'node:fs/promises';
import { type Db, one, transaction, receipt } from './db';
import { prior, saveResult, conflict } from './commands';
import { randomUUID } from 'node:crypto';
import { hash } from './normalize';
import type { Progress, SourceFile } from './ingestion';
export class Jobs {
  private child:ChildProcess|null=null; private activeId:string|null=null;
  private progress=new Map<string,Partial<Progress>>();
  constructor(private db:Db,private dbPath:string) {}
  start(user:string,key:string,files:SourceFile[],actor='authenticated-owner') {
    const payload=hash(JSON.stringify(files.map(f=>({name:f.name,sha256:f.sha256}))));const existing=prior(this.db,user,key,'history.import.v1',payload);if(existing)return {...existing,status:this.get(user,existing.id).status,reused:true};
    if(this.child)throw conflict('An import is running. Wait or cancel it before starting another.');
    const id=randomUUID(),result={id,status:'queued'};
    transaction(this.db,()=>{this.db.prepare("INSERT INTO imports(id,user_id,status,started_at) VALUES (?,?,'queued',?)").run(id,user,new Date().toISOString());saveResult(this.db,user,key,'history.import.v1',payload,result);receipt(this.db,user,'history.import.request.v1',id,{files:files.length},0,0,'queued','Poll this job; cancel before atomic commit.',actor);});
    this.activeId=id;
    const child=fork(resolve('server/import-worker.ts'),[],{execArgv:['--import','tsx'],stdio:['ignore','ignore','ignore','ipc'],env:{...process.env}});this.child=child;
    let terminal=false;
    child.on('message',(m:Record<string,unknown>)=>{
      if(m.type==='progress')this.progress.set(id,m as Partial<Progress>);
      if(m.type==='complete'){terminal=true;this.progress.delete(id);}
      if(m.type==='failed'){terminal=true;this.end(user,id,'failed',String(m.error).slice(0,200));}
    });
    child.on('exit',()=>{if(!terminal){const row=one<{status:string}>(this.db,'SELECT status FROM imports WHERE id=?',id);if(row?.status!=='completed')this.end(user,id,'interrupted','Import stopped before commit; no history was added.');}this.child=null;this.activeId=null;this.progress.delete(id);void Promise.all(files.map(f=>unlink(f.path).catch(()=>{})));});
    child.on('error',()=>this.end(user,id,'failed','Import process could not start'));
    child.send({dbPath:this.dbPath,user,id,files,actor});return {...result,reused:false};
  }
  private end(user:string,id:string,status:string,error:string) {transaction(this.db,()=>{this.db.prepare('UPDATE imports SET status=?,error=?,finished_at=? WHERE id=? AND user_id=? AND status!=?').run(status,error,new Date().toISOString(),id,user,'completed');receipt(this.db,user,'history.import.v1',id,{status},0,0,status,'Retry original files with a new request key. All event writes rolled back.');});}
  get(user:string,id:string):Record<string,unknown>&{progress:Partial<Progress>|null} {const row=one(this.db,'SELECT * FROM imports WHERE user_id=? AND id=?',user,id);if(!row)throw Object.assign(new Error('Import not found'),{status:404});return {...row,progress:this.progress.get(id)||null};}
  cancel(user:string,id:string) {const row=this.get(user,id);if(row.status==='completed')return {status:'completed',message:'Already committed; cancellation did not remove records'};if(id===this.activeId&&this.child){this.child.kill();return {status:'cancellation_requested'};}return {status:row.status};}
  busy() {return this.child!==null;}
}
