export interface Issue {code:string;severity?:string;message?:string;id?:string;field?:string;index?:number;target?:string;current?:{state:string;version?:string;revision?:string}}
export interface ResponseData<T> { revision: string; data: T; ok: boolean; issues: Issue[] }
export type Proposal = {state:'pending'|'stale'|'expired'|'unavailable';base?:string} | {state:'published';base:string;revision:string}
export interface Status {root: string; open_questions: number; proposal?:Proposal;capabilities?:string[];activity?:number;instructions_compatible?:boolean}
export type Flags = Record<string, string|undefined>
export class ServerError extends Error {
  constructor(readonly code: string,readonly issues:Issue[]=[],readonly status?:number) { super(issues[0]?.message||code) }
}

export async function query<T>(cmd: string, args: string[], flags: Flags, signal: AbortSignal, etag?: string) {
  const params = new URLSearchParams()
  args.forEach(arg => params.append('arg', arg))
  for (const [key,value] of Object.entries(flags)) if(value) params.set(key, value)
  const headers=sessionHeaders()
  const review=new URLSearchParams(location.search).get('review')
  if(review)headers.set('X-Mnea-Review',review)
  if(etag)headers.set('If-None-Match',etag)
  const req = await fetch('/api/' + cmd + '?' + params, {
    cache: 'no-store',
    signal: AbortSignal.any([signal,AbortSignal.timeout(9000)]),
    headers
  })
  if(req.status===304) return null
  const json = await decoded<T>(req)
  return {...json, etag: req.headers.get('ETag') || undefined}
}

interface Session {token:string;scope:string;project:string;expires_at:string;route?:string}
const storageKey='mnea.session'
let session:Session|undefined
export const owner=()=>session?.scope==='workspace'
export const restricted=()=>session?.scope.startsWith('review:')?session.scope.slice(7):undefined
export const sessionProject=()=>session?.project
export const launchRequested=()=>location.hash.startsWith('#launch=')

function sessionHeaders(){
  const h=new Headers()
  if(session){
    h.set('Authorization','Bearer '+session.token)
    h.set('X-Mnea-Client','web')
  }
  return h
}

async function decoded<T>(res:Response){
  const raw=await res.json().catch(()=>null)
  if(!raw)throw new ServerError(res.status===401?'SESSION_EXPIRED':res.status===403?'FORBIDDEN':'INVALID_RESPONSE',[],res.status)
  const reply=raw as ResponseData<T>
  if(!res.ok||reply.ok===false){
    const issues:Issue[]=reply.issues||[]
    const code=(issues.find(i=>i.severity==='error')||issues[0])?.code
    throw new ServerError(code||raw.code||(res.status===401?'SESSION_EXPIRED':'REQUEST_FAILED'),issues,res.status)
  }
  return reply
}

function v2Request(path:string,signal?:AbortSignal,body?:unknown,stamp?:string,key?:string){
  const headers=sessionHeaders()
  const write=body!==undefined
  const asset=body instanceof Blob
  headers.set('X-Mnea-Client','web')
  if(write)headers.set('Content-Type',asset?'application/octet-stream':'application/json')
  if(stamp)headers.set(write?'If-Match':'If-None-Match','"'+stamp+'"')
  if(key)headers.set('Idempotency-Key',key)
  const timer=AbortSignal.timeout(asset||path.includes('/asset')?120000:30000)
  return fetch('/api/v2'+path,{
    method:write?'POST':'GET',headers,redirect:'error',cache:'no-store',
    signal:signal?AbortSignal.any([signal,timer]):timer,
    body:asset?body:write?JSON.stringify(body):undefined
  })
}

export async function getV2<T>(path:string,signal?:AbortSignal):Promise<T>{
  const res=await v2Request(path,signal)
  return (await decoded<T>(res)).data
}
export async function updatesV2<T>(path:string,stamp:string,signal:AbortSignal):Promise<T|undefined>{
  const res=await v2Request(path,signal,undefined,stamp)
  if(res.status===304)return
  return (await decoded<T>(res)).data
}

export async function getV2Blob(path:string,signal?:AbortSignal):Promise<Blob>{
  const res=await v2Request(path,signal)
  if(!res.ok)await decoded(res)
  return res.blob()
}

export async function postV2<T>(path:string,body:unknown,stamp?:string,key:string=crypto.randomUUID()):Promise<T>{
  // A lost reply can arrive after the transaction has committed. Keep exactly
  // the same key, content and displayed precondition on transport retry.
  const send=async()=> (await decoded<T>(await v2Request(path,undefined,body,stamp,key))).data
  try{return await send()}
  catch(e){
    if(e instanceof ServerError&&e.code!=='INVALID_RESPONSE')throw e
    return await send()
  }
}

export async function startSession(){
  const launch=launchRequested()?new URLSearchParams(location.hash.slice(1)).get('launch'):null
  if(launch!==null){
    history.replaceState(null,'',location.pathname)
    session=undefined
    sessionStorage.removeItem(storageKey)
    const res=await v2Request('/session',undefined,{launch})
    const raw=await decoded<Session>(res)
    session=raw.data
    if(!session.token||!session.project||(!owner()&&!restricted()))throw new ServerError('SESSION_EXPIRED')
    sessionStorage.setItem(storageKey,JSON.stringify(session))
    const version=restricted()
    history.replaceState(null,'',version?'#review?v='+encodeURIComponent(version):'#BRD')
  }else if(!new URLSearchParams(location.search).has('review')){
    const saved=sessionStorage.getItem(storageKey)
    if(!saved)return
    session=JSON.parse(saved) as Session
    const raw=await decoded<Session>(await v2Request('/session'))
    const active=raw.data
    if(active.project!==session.project||active.scope!==session.scope)throw new ServerError('SESSION_EXPIRED')
  }
}
