import { openDb } from './db';
import { importSources, type SourceFile } from './ingestion';
process.once('message',async(input:{dbPath:string;user:string;id:string;files:SourceFile[];actor:string})=>{
  const db=openDb(input.dbPath);
  try { const result=await importSources(db,input.user,input.id,input.files,p=>process.send?.({type:'progress',...p}),input.actor);process.send?.({type:'complete',...result}); }
  catch(e) {process.send?.({type:'failed',error:e instanceof Error?e.message:'Import failed'});}
  finally {db.close();process.disconnect();}
});
