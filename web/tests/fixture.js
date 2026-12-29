import {test as base,expect} from '@playwright/test'
import {readFileSync} from 'node:fs'
import path from 'node:path'
const data=JSON.parse(readFileSync('../spec/review/initial-project.json','utf8'))
const idOf=alias=>alias.replace('@','').replace('_','-').toUpperCase()

const snapshot=()=>{
  const map={},assets={}
  for(const action of data.changes){
    const id=action.id||idOf(action.as)
    map[id]={id,...JSON.parse(JSON.stringify(action.set).replace(/@\w+/g,idOf))}
    if(action.attach) assets[id]=readFileSync(path.join('../spec/review',action.attach),'utf8')
  }
  return {map,assets}
}
function response(request,state) {
  const {pathname,searchParams:p}=new URL(request.url())
  const cmd=pathname.slice(5)
  const args=p.getAll('arg')
  const id=args[0]
  const rev=p.get('at')||state.rev
  const {map,assets}=state[rev]
  const entry=map[id]
  const title=item=>item.title||item.question||'О проекте'
  const reply=(body,revision=rev)=>({v:1,command:cmd,ok:true,revision,data:body,issues:[]})
  const rows=Object.values(map)
  if(cmd==='status') return reply({root:'mnea',open_questions:1})
  if(cmd==='find') {
    const type=p.get('type')
    return reply({items:rows.filter(r=>!type||r.id.split('-')[0]===type).map(r=>({id:r.id,kind:r.kind,title:title(r),snippet:r.statement,reason:'list'})),next_cursor:null})
  }
  if(cmd==='history')return reply({items:state.history||[{time:'2026-12-29T10:30:00Z',ids:['REQ-014'],revision:'r2',parent:'r1'}],next_cursor:null})
  if(cmd==='diff')return reply({changes:state.diff||[{id:'REQ-014',fields:[{field:'statement',before:'Старая редакция',after:'Новая редакция'}]}]},args[1])
  if(!entry)return {ok:false,issues:[{code:'NOT_FOUND'}]}
  if(cmd==='show'&&!p.has('context')){
    if(p.has('asset'))return reply({id,encoding:'utf8',content:assets[id]})
    return reply({items:args.map(addr=>({record:map[addr],terms:[{id:'TERM-001',match:'холсте',title:'Холст',definition:'Рабочая область'}],asset:assets[addr]?{file:map[addr].file,bytes:assets[addr].length}:undefined}))})
  }
  if(cmd==='trace'||p.has('context')){
    if(p.has('mentions'))return reply({mentions:[{id:'REQ-014',match:'холсте',snippet:'На вчерашнем холсте'}]})
    const edges=rows.flatMap(r=>[...(r.related_to||[]).map((target,i)=>({source:r.id,target,field:'/related_to/'+i})),...['resolved_by','withdrawn_by'].filter(k=>r[k]).map(k=>({source:r.id,target:r[k],field:'/'+k}))]).filter(e=>e.source===id||e.target===id)
    const nodes=[...new Set([id,...edges.flatMap(e=>[e.source,e.target])])].map(ref=>({id:ref,kind:map[ref].kind,title:title(map[ref])}))
    if(cmd==='show')return reply({items:[{record:entry,context:{edges,nodes},terms:[{id:'TERM-001',match:'холсте',title:'Холст',definition:'Рабочая область'}]}]})
    return reply({edges,nodes})
  }
  throw Error(cmd)
}

const csp="default-src 'none'; script-src 'self' 'wasm-unsafe-eval'; style-src 'self' 'unsafe-inline'; font-src 'self'; img-src blob: data:; connect-src 'self'; worker-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'none'"
export const host='http://127.0.0.1:45456/'
export const test=base.extend({
  app:async({page},use)=>{
    const state={rev:'r1',r1:snapshot(),r2:snapshot(),errors:[],blocked:[]}
    page.on('pageerror',e=>state.errors.push(e.message))
    page.on('console',m=>{if(m.type()==='error'&&!m.text().includes('Failed to load resource'))state.errors.push(m.text().slice(0,180))})
    await page.route('**/*',async route=>{
      const request=route.request()
      if(!request.url().startsWith(host)){
        state.blocked.push(request.url())
        return route.abort()
      }
      const target=new URL(request.url())
      const name=target.pathname
      const headers={'Content-Security-Policy':csp}
      if(name.startsWith('/api/')){
        if(name==='/api/status'){
          if(request.headers()['if-none-match']===state.rev)return route.fulfill({status:304})
          headers.ETag=state.rev
        }
        const json=response(request,state)
        if(name==='/api/show'&&state.delay)await state.delay(target)
        return route.fulfill({json,headers})
      }
      return route.fulfill({path:path.join('dist',name==='/'?'index.html':name),headers})
    })
    await use(state)
    expect(state.blocked).toEqual([])
    expect(state.errors).toEqual([])
  }
})
export {expect}
