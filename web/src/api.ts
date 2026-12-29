export interface ResponseData<T> { revision: string; data: T; ok: boolean; issues: {code:string;severity?:string}[] }
export type Proposal = {state:'pending'|'stale'|'expired'|'unavailable';base?:string} | {state:'published';base:string;revision:string}
export interface Status {root: string; open_questions: number; proposal?:Proposal}
export type Flags = Record<string, string|undefined>
export class ServerError extends Error {
  constructor(readonly code: string) { super(code) }
}

export async function query<T>(cmd: string, args: string[], flags: Flags, signal: AbortSignal, etag?: string) {
  const params = new URLSearchParams()
  args.forEach(arg => params.append('arg', arg))
  for (const [key,value] of Object.entries(flags)) if(value) params.set(key, value)
  const headers=new Headers()
  const review=new URLSearchParams(location.search).get('review')
  if(review)headers.set('X-Mnea-Review',review)
  if(etag)headers.set('If-None-Match',etag)
  const req = await fetch('/api/' + cmd + '?' + params, {
    cache: 'no-store',
    signal: AbortSignal.any([signal,AbortSignal.timeout(9000)]),
    headers
  })
  if(req.status===304) return null
  const json = await req.json() as ResponseData<T>
  if(!json.ok) throw new ServerError((json.issues.find(i=>i.severity==='error')||json.issues[0])?.code)
  return {...json, etag: req.headers.get('ETag') || undefined}
}
