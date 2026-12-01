import { createWriteStream } from 'node:fs';
import { mkdir } from 'node:fs/promises';
import { once } from 'node:events';
import { resolve } from 'node:path';
export function fixtureRecord(i:number) {
  const track=i%120,artist=track%12,ts=new Date(Date.UTC(2020,0,1)+i*7*60000).toISOString();
  return {ts,ms_played:i%19===0?12000:180000,master_metadata_track_name:'Synthetic track '+track,master_metadata_album_artist_name:'Synthetic artist '+artist,master_metadata_album_album_name:'Synthetic album '+Math.floor(track/10),spotify_track_uri:'spotify:track:'+String(track).padStart(22,'0'),platform:i%2?'Windows desktop':'iOS',conn_country:'US',reason_start:'trackdone',reason_end:i%19===0?'fwdbtn':'trackdone',skipped:i%19===0,shuffle:i%3===0,offline:i%11===0,incognito_mode:false,ip_addr_decrypted:'SYNTHETIC-DO-NOT-STORE',user_agent_decrypted:'SYNTHETIC-DO-NOT-STORE'};
}
export async function writeFixture(path:string,count:number) {
  const stream=createWriteStream(path);stream.write('[');let ms=0;
  for(let i=0;i<count;i++){const r=fixtureRecord(i);ms+=r.ms_played;if(!stream.write((i?',':'')+JSON.stringify(r)))await once(stream,'drain');}
  stream.end(']');await once(stream,'finish');return {events:count,ms,qualifying:count-(Math.floor((count-1)/19)+1)};
}
if(process.argv[1]?.replaceAll('\\','/').endsWith('/scripts/fixture.ts')){await mkdir('data/fixtures',{recursive:true});const path=resolve('data/fixtures/Streaming_History_Audio_SYNTHETIC.json'),count=Number(process.argv[2]||5000);const totals=await writeFixture(path,count);console.log(JSON.stringify({path,...totals,synthetic:true}));}
