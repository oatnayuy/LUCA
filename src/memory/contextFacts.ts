import { deniedDocuments, blocked, pageWritesHeld } from "./barrier";
import { admitted, day, type Account, type Store } from "./pages/admission";
import { validate } from "./pages/evidence";
import { type Pool,key } from "./pages/suggestions";
import { digest } from "./pages/ownership";
import type { Request } from "./pages/catalog";
import { attribute, address, bind, field, meaning, resolveGroups } from "./grounding";
import { rules } from "./review/signals";

// The page pool holds only evidence references, never a generated profile.
// Bounded full read: do not infer from a truncated or changed window.
export async function contextFacts(a:Account,redis:Store,request:Request,background:boolean) {
  const root=a.prefix+":topics:"+a.bank;
  const revision=await redis.get(root+":revision");
  if(!revision || !await redis.eval("return redis.call('zcard',KEYS[1])",1,root+":admitted"))return;
  const raw=await redis.get(key(root));
  const pool:Pool|undefined=raw?JSON.parse(raw):undefined;
  const listing=await request("GET","/memories/list?type=world&state=valid&time_field=updated_at&limit=128&offset=0") as
    {items:{id:string}[];total:number}|undefined;
  if(!listing?.items?.length)return;
  const ids=listing.items.map(r=>r.id);
  const {verified}=await validate(request,[],ids);
  const fence=await deniedDocuments(a.db,a.bank);
  const rows=await admitted(a,redis,[...verified.values()].filter(f=>field(f) &&
    !blocked(fence,f.document_id,f.id,f.text) && Date.parse(f.mentioned_at)>Date.now()-30*day && Date.parse(f.mentioned_at)<=Date.now()+60000));
  const groups=background && listing.total===ids.length && verified.size===ids.length && pool && Number(pool.revision)<=Number(revision) ?
    resolveGroups(rows,(pool.evidence??[]).map(g=>g.map(hash=>rows.findIndex(r=>bind(r)===hash)+1))) : [];
  const results=[];
  for(const group of [...rows.filter(f=>["default","replace"].includes(field(f)!.kind)).map(r=>[r]),...groups]) {
    const r=group[0], f=field(r)!, dim=address(f);
    const [head,ban,floor]=await redis.eval("return {redis.call('hget',KEYS[1],ARGV[1]) or '',redis.call('hexists',KEYS[2],ARGV[1]),redis.call('hget',KEYS[3],ARGV[2]) or '0'}",3,
      root+":heads",root+":bans",root+":withdrawals",dim,attribute(f.code)?f.code:rules[f.code as keyof typeof rules][0]) as [string,number,string];
    if(ban || group.some(w=>Date.parse(w.mentioned_at)<=Number(floor)))continue;
    if(f.kind==="choice") {
      if(head || group.length<2)continue;
    } else if(f.origin!=="main" || !head || JSON.parse(head).hash!==digest([r.metadata.message_id,r.metadata.facet]))continue;
    if((await Promise.all(group.map(w=>redis.get(root+":dismissed:"+bind(w))))).some(Boolean))continue;
    const hashes=group.map(bind);
    results.push({id:digest(hashes).slice(0,16),dim,hashes,source:f.kind==="choice"?"重复选择":f.kind==="update"?"跨期更正":"本人明示",
      data:attribute(f.code)?{object:f.object,attribute:f.code,value:f.value}:{domain:f.domain,participants:f.company,period:f.period,preference:meaning(f)}});
  }
  if(await pageWritesHeld(a.db,a.bank) || !await redis.eval(`
    return redis.call('get',KEYS[1])==ARGV[1] and (redis.call('get',KEYS[2]) or '')==ARGV[2]
     and redis.call('exists',KEYS[3],KEYS[4])==0 and 1 or 0`,4,root+":revision",key(root),root+":lock",root+":sessions",revision,raw??""))return;
  return {results,revision,root};
}

export async function dismiss(redis:Store,state:NonNullable<Awaited<ReturnType<typeof contextFacts>>>,id:string,ban:boolean) {
  const {root,revision}=state;
  const entry=state.results.find(x=>x.id===id);
  if(!entry)return false;
  return !!await redis.eval(`
    if redis.call('get',KEYS[1])~=ARGV[1] or redis.call('exists',KEYS[2],KEYS[3])>0 then return 0 end
    if ARGV[2]=='1' then redis.call('hset',KEYS[4],ARGV[3],1) end
    for i=5,#KEYS do redis.call('set',KEYS[i],1,'EX',2592000) end
    redis.call('incr',KEYS[1]);return 1`,4+entry.hashes.length,root+":revision",root+":lock",root+":sessions",
    root+":bans",...entry.hashes.map(h=>root+":dismissed:"+h),revision,ban?"1":"0",entry.dim);
}
