import type {ScorebookV2Document,ScorebookV2Event} from './scorebookTypes';

type Team=ScorebookV2Document['home'];
type Player=Team['bench'][number];
type Entry=Team['slots'][number]['appearances'][number];
export type GameLineupPlayer=Player & {batting?:boolean;battingOrder?:number|null};
export const sameBattingOrder=(a:string[],b:string[])=>a.length===b.length&&a.every((id,i)=>id===b[i]);

export function battingPlayers(team:Team):Player[]{
 return [...team.slots].sort((a,b)=>a.slot-b.slot).flatMap(slot=>{
  const entry=slot.appearances.find(a=>a.exitedAtEvent===undefined);
  return entry?[entry.player]:[];
 });
}
export const battingOrder=(team:Team)=>battingPlayers(team).map(p=>String(p.id));
export function savedBattingOrder(players:GameLineupPlayer[]):string[]{
 return players.filter(p=>p.batting!==false&&Number(p.battingOrder)>0)
  .sort((a,b)=>Number(a.battingOrder)-Number(b.battingOrder)).map(p=>String(p.id));
}

/** Protect every slot already referenced by a pitch, a completed PA or a lineup
 * change, plus the slots before it. Only the untouched suffix may be compacted.
 * Keep original entry IDs; do not renumber any recorded event. */
export function protectedBattingPrefix(team:Team,events:ScorebookV2Event[]):number{
 let highest=0;
 const byPlayer=new Map<string,number>();
 for(const slot of team.slots){
  for(const a of slot.appearances)byPlayer.set(String(a.player.id),Math.max(slot.slot,byPlayer.get(String(a.player.id))||0));
  if(slot.appearances.length!==1||slot.appearances.some(a=>a.enteredAtEvent>0||a.exitedAtEvent!==undefined))highest=Math.max(highest,slot.slot);
 }
 for(const e of events){
  if(e.kind==='lineupChange'){
   if(String(e.teamId)===String(team.teamId))highest=Math.max(highest,Number(e.slot)||0);
   continue;
  }
  if(String(e.battingTeamId)!==String(team.teamId))continue;
  if(e.kind==='plateAppearance')highest=Math.max(highest,Number(e.battingSlot)||0,byPlayer.get(String(e.playerId))||0);
  if(e.kind==='pitch')highest=Math.max(highest,byPlayer.get(String(e.playerId))||0);
  if(e.kind==='plateAppearance'||e.kind==='runner')for(const r of e.runners||[])highest=Math.max(highest,byPlayer.get(String(r.playerId))||0);
 }
 return highest;
}

/** Safely apply a batting membership change, without editing old event objects.
 * Existing hitters must retain their relative order; newly activated players
 * are appended to the bottom. Removed players remain on the bench. */
export function reconcileBattingOrder(doc:ScorebookV2Document,which:'home'|'away',desired:string[],newId:()=>string):ScorebookV2Document{
 if(doc.status==='final')throw new Error('A finalized game must be reopened before changing the lineup.');
 const team=doc[which],slots=[...team.slots].sort((a,b)=>a.slot-b.slot);
 const before=battingOrder(team);
 if(sameBattingOrder(before,desired))return doc;
 if(!desired.length)throw new Error('Keep at least one batter in the lineup.');
 if(new Set(desired).size!==desired.length||new Set(before).size!==before.length||before.length!==slots.length||slots.some((slot,i)=>slot.slot!==i+1))
  throw new Error('This lineup has an unusual slot structure. No existing scoring data was changed.');
 const protectedCount=protectedBattingPrefix(team,doc.events);
 if(!sameBattingOrder(before.slice(0,protectedCount),desired.slice(0,protectedCount)))
  throw new Error('This change would move a batting slot with recorded pitches, plays or substitutions. Use Skip Batter or a substitution instead.');
 const wanted=new Set(desired),current=new Set(before);
 const kept=before.filter(id=>wanted.has(id)),added=desired.filter(id=>!current.has(id));
 if(!sameBattingOrder(desired,[...kept,...added]))
  throw new Error('During scoring, keep the existing batting order and add new hitters to the bottom.');
 const historicalIds=new Set(slots.flatMap(s=>s.appearances.map(a=>String(a.player.id))));
 const bench=new Map(team.bench.map(p=>[String(p.id),p]));
 const removed:string[]=[];
 const revisedSlots:Team['slots']=[];
 for(const slot of slots){
  const entry=slot.appearances.find(a=>a.exitedAtEvent===undefined)!;
  const pid=String(entry.player.id);
  if(wanted.has(pid)){
   revisedSlots.push(slot.slot===revisedSlots.length+1?slot:{...slot,slot:revisedSlots.length+1});
  }else{
   // The protected-prefix check guarantees no recorded event refers to this shifted slot.
   bench.set(pid,entry.player);removed.push(pid);
  }
 }
 const events=doc.events.slice();
 const history=[...(doc.editHistory||[])];
 const at=new Date().toISOString();
 for(const pid of removed)history.push({at,description:`${bench.get(pid)?.name||pid} moved to the bench before batting; no out charged`});
 for(const pid of added){
  const player=bench.get(pid);
  if(!player||historicalIds.has(pid))throw new Error('This player has prior lineup history or is not on the bench. Use the existing substitution controls.');
  const sequence=events.length+1,slot=revisedSlots.length+1,entryId=newId(),position='--';
  const entry:Entry={entryId,player:{...player,position},position,enteredAtEvent:sequence,reason:'substitution'};
  revisedSlots.push({slot,appearances:[entry]});
  events.push({kind:'lineupChange',id:entryId,sequence,at,teamId:team.teamId,slot,player:entry.player,action:'substitution',position,previousPosition:player.position||'--'} as ScorebookV2Event);
  history.push({at,description:`${player.name} added to the bottom of the batting order`});
  bench.delete(pid);
 }
 const inactive=new Set([...removed,...added]);
 const revised:Team={...team,slots:revisedSlots,bench:[...bench.values()],...{benchDefenderIds:((team as any).benchDefenderIds||[]).filter((pid:string)=>!inactive.has(String(pid)))}};
 return {...doc,[which]:revised,events,editHistory:history};
}

/** Project only batting membership/order into the freshly loaded Game Lineup.
 * Never overwrite its names, uniforms, positions, sharing status or opponent. */
export function lineupPayloadForOrder(serverPlayers:GameLineupPlayer[],team:Team):GameLineupPlayer[]{
 const order=battingOrder(team),rank=new Map(order.map((id,i)=>[id,i+1]));
 const roster=new Map(serverPlayers.map(p=>[String(p.id),p]));
 for(const p of battingPlayers(team))if(!roster.has(String(p.id)))roster.set(String(p.id),p);
 return [...roster.values()].map(p=>({...p,batting:rank.has(String(p.id)),battingOrder:rank.get(String(p.id))??null}))
  .sort((a,b)=>(a.battingOrder??Number.MAX_SAFE_INTEGER)-(b.battingOrder??Number.MAX_SAFE_INTEGER));
}
