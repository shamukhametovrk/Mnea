export interface ResponseData<T> { revision: string; data: T; ok: boolean; issues: {code:string}[] }
export interface Status {root: string; open_questions: number}
export type Flags = Record<string, string|undefined>
export class ServerError extends Error {
  constructor(readonly code: string) { super(code) }
}

export async function query<T>(cmd: string, args: string[], flags: Flags, signal: AbortSignal, etag?: string) {
  const params = new URLSearchParams()
  args.forEach(arg => params.append('arg', arg))
  for (const [key,value] of Object.entries(flags)) if(value) params.set(key, value)
  const req = await fetch('/api/' + cmd + '?' + params, {
    cache: 'no-store',
    signal: AbortSignal.any([signal,AbortSignal.timeout(9000)]),
    headers: etag ? {'If-None-Match':etag} : {}
  })
  if(req.status===304) return null
  const json = await req.json() as ResponseData<T>
  if(!json.ok) throw new ServerError(json.issues[0]?.code)
  return {...json, etag: req.headers.get('ETag') || undefined}
}
