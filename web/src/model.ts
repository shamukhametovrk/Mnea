import { query, getV2, getV2Blob, restricted, sessionProject, type Flags } from './api'

export interface Term { id:string; match:string; title:string; definition:string }
export type Metadata = { file:string; bytes:number; sha256:string }
export interface Doc {
  id:string; title?:string; question?:string; description?:string; kind?:string; body?:string
  technology?:string; system?:string; interactions?:{target:string;label:string;protocol?:string}[]
  statement?:string; rule?:string; definition?:string; aliases?:string[]
  acceptance_criteria?:{given:string;when:string;then:string}[]
  goal?:string; actor?:string; preconditions?:string[]; postconditions?:string[]
  main_flow?:{id:string;action:string}[]
  alternatives?:{condition:string;steps:string[];before_step:string;resume_at:string}[]
  resolved_by?:string; withdrawn_by?:string; related_to?:string[]; file?:string; url?:string
}
export interface Entry {record:Doc; terms?:Term[]; state?:string; asset?:Metadata}
export interface Asset {id:string; content:string; encoding:'utf8'|'base64'}
export interface Hit {
  id:string;kind?:string;title:string;snippet:string;reason:string;more_matches?:boolean
  location?:{field:string;line:number;column:number;length:number;file?:string;section?:string}
}
export interface Graph {
  nodes:{id:string;kind?:string;title:string;depth:number}[]
  edges:{source:string;field:string;target:string}[]
}
export interface EventItem {revision:string;parent:string|null;time:string;ids:string[]; changes?:ChangeSummary[]}
export interface Items<T> {items:T[];next_cursor?:string}
export interface Delta<T> {before?:T; after?:T}
export interface Material {id:string;type?:string;kind?:string;title:string}
export type ChangeAction='create'|'update'|'delete'|'restore'
export interface ChangeSummary {
  id:string; key?:string; op:ChangeAction
  sections?:(ChangeSummary&{title?:string})[]
  before_item?:Material|null; after_item?:Material|null
  before?:Material|null; after?:Material|null
}
export interface Change extends ChangeSummary {fields:(Delta<unknown>&{field:string})[];asset?:Delta<Metadata>}

interface Address {project:string;version?:string;plan?:string;base?:string;revision?:string}

async function asAsset(id:string,blob:Blob):Promise<Asset>{
  const bytes=new Uint8Array(await blob.arrayBuffer())
  try {
    const text=new TextDecoder('utf-8',{fatal:true,ignoreBOM:true}).decode(bytes)
    if(!text.includes('\0'))return {id,content:text,encoding:'utf8'}
  } catch { /* Binary originals are encoded below. */ }
  let binary=''
  for(let n=0;n<bytes.length;n+=32768)binary+=String.fromCharCode(...bytes.subarray(n,n+32768))
  return {id,content:btoa(binary),encoding:'base64'}
}

export class Snapshot {
  constructor(readonly revision:string, readonly signal:AbortSignal,readonly preview=false,
              readonly version?:string,readonly plan?:string){}
  async read<T>(cmd:string, args:string[]=[], flags:Flags={}) {
    if(restricted()){
      if(cmd!=='show'||args.length!==1)throw Error('Restricted resource')
      const path='/items/'+encodeURIComponent(args[0])
      const q=this.version?'?version='+encodeURIComponent(this.version):'?at='+encodeURIComponent(this.revision)
      if(flags.asset)return await asAsset(args[0],await getV2Blob(path+'/asset'+q,this.signal)) as T
      const data=await getV2<Items<Entry>|Entry>(path+q,this.signal)
      return ('items' in data?data:{items:[data]}) as T
    }
    const target=this.preview?{preview:'true'}:this.version?{version:this.version}:this.plan?{plan:this.plan}:{at:this.revision}
    const reply=await query<T>(cmd,args,{...flags,...target},this.signal)
    const snapshot=(reply?.data as {snapshot?:Address}|undefined)?.snapshot
    if(!reply||reply.revision!==this.revision||
       snapshot&&sessionProject()&&snapshot.project!==sessionProject()||
       this.version&&snapshot?.version!==this.version||this.plan&&snapshot?.plan!==this.plan)
      throw Error('Changed snapshot')
    return reply.data
  }
  async entries(...ids:string[]) {
    if(!ids.length) return []
    const entries:Entry[]=[]
    for(let start=0;start<ids.length;start+=75){
      entries.push(...(await this.read<Items<Entry>>('show',ids.slice(start,start+75),{records:'true'})).items)
    }
    return entries
  }
  async all(type:string) {
    const ids:string[]=[]
    let cursor:string|undefined
    do{
      const result:Items<Hit>=await this.read('find',[],{type,limit:'100',cursor})
      ids.push(...result.items.map(item=>item.id))
      cursor=result.next_cursor
    }while(cursor)
    return (await this.entries(...ids)).map(item=>item.record)
  }
}
