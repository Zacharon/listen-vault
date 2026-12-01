import { createHash } from 'node:crypto';
import { DateTime } from 'luxon';
export const hash = (v:string|Buffer) => createHash('sha256').update(v).digest('hex');
const text=(v:unknown):string|null => typeof v==='string' && v.trim() ? v.trim().normalize('NFC').slice(0,1000) : null;
const bool=(v:unknown):number|null => typeof v==='boolean' ? Number(v) : null;
export type Normalized = { ts:number;ms:number;title:string;artist:string;album:string|null;uri:string|null;kind:string;platform:string|null;country:string|null;reason_start:string|null;reason_end:string|null;skipped:number|null;shuffle:number|null;offline:number|null;private_session:number|null;offline_ts:string|null;precision:string;fingerprint:string;trackId:string;artistId:string;albumId:string|null };
export function normalize(input:unknown):Normalized|null {
  if(!input || typeof input!=='object' || Array.isArray(input)) return null;
  const r=input as Record<string,unknown>, legacy=typeof r.endTime==='string';
  const date=legacy ? DateTime.fromFormat(String(r.endTime),'yyyy-MM-dd HH:mm',{zone:'UTC'}) : DateTime.fromISO(String(r.ts),{setZone:true});
  const ms=legacy?r.msPlayed:r.ms_played;
  if(!date.isValid || (!legacy && !/(Z|[+-]\d\d:\d\d)$/.test(String(r.ts))) || date.year<1970 || date.year>2100 || typeof ms!=='number' || !Number.isSafeInteger(ms) || ms<0 || ms>604800000) return null;
  const episode=text(r.episode_name), title=text(legacy?r.trackName:r.master_metadata_track_name) || episode;
  const artist=text(legacy?r.artistName:r.master_metadata_album_artist_name) || text(r.episode_show_name);
  if(!title || !artist) return null;
  const possibleUri=text(episode?r.spotify_episode_uri:r.spotify_track_uri);
  const uri=possibleUri && /^spotify:(track|episode):[A-Za-z0-9]{22}$/.test(possibleUri)?possibleUri:null;
  const album=episode?null:text(r.master_metadata_album_album_name),kind=episode?'podcast':'track';
  const base={ts:date.toMillis(),ms,title,artist,album,uri,kind,platform:text(r.platform),country:text(r.conn_country),reason_start:text(r.reason_start),reason_end:text(r.reason_end),skipped:bool(r.skipped),shuffle:bool(r.shuffle),offline:bool(r.offline),private_session:bool(r.incognito_mode),offline_ts:r.offline_timestamp===undefined?null:text(String(r.offline_timestamp)),precision:legacy?'minute':'timestamp'};
  const artistId=hash('artist:'+artist), albumId=album?hash(JSON.stringify([artist,album])):null;
  const trackId=uri||hash(JSON.stringify([kind,title,artist,album]));
  return {...base,fingerprint:hash(JSON.stringify(base)),artistId,albumId,trackId};
}
