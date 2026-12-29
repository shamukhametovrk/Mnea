import {restricted} from './api'
import DOMPurify from 'dompurify'
import {marked} from 'marked'
import type {Doc,Entry,Graph,Items,Snapshot,Term} from './model'
import {externalLink,html,idGroup,icon,kindBadge,kinds,Markup,row,Route,sections,trusted,validId} from './ui'

// The Markdown parser never emits images or raw HTML. Only deliberate user clicks may leave the reader.
export function markdown(src:string, route:Route){
  const raw=marked.parse(src,{async:false,renderer:Object.assign(new marked.Renderer(),{
    html:()=>'', image:({text}:{text:string})=>html`${text}`.value,
    link({href,text}:{href:string;text:string}) {
      const id=href.replace(/^#/,'')
      if(validId(id)) return html`<a href="${route.link(id)}">${text}</a>`.value
      const addr=externalLink(href)
      return (addr?html`<a href="${addr}">${text}</a>`:html`${text}`).value
    }
  })})
  const fragment=DOMPurify.sanitize(raw,{
    ALLOWED_TAGS:['p','a','b','i','em','del','strong','ul','ol','li','h1','h2','h3','h4','h5','h6','code','pre','blockquote','hr','br','table','thead','tbody','td','th','tr'],
    ALLOWED_ATTR:['href'],RETURN_DOM_FRAGMENT:true
  })
  if(!fragment) return html`<article>${src}</article>`
  for(const link of fragment.querySelectorAll<HTMLAnchorElement>('a[href]')){
    if(link.hash && link.getAttribute('href')!.startsWith('#')) continue
    link.target='_blank'
    link.rel='noopener noreferrer'
  }
  for(const heading of fragment.querySelectorAll('h2,h3,h4,h5,h6')) {
    const br=/^(BR-\d{3,})\.\s+/.exec(heading.textContent||'')
    if(br && route.path==='BRD'){
      const anchor=document.createElement('a')
      anchor.href=route.link(br[1])
      anchor.append(...heading.childNodes)
      heading.append(anchor)
    }
  }
  const content=document.createElement('article')
  content.className='prose'
  content.append(fragment)
  return trusted(content.outerHTML)
}

export function addTermLinks(container:HTMLElement,terms:Term[],route:Route){
  const byName=new Map(terms.filter(t=>t.match && validId(t.id)).map(t=>[t.match.toLowerCase(),t]))
  if(!byName.size)return
  const names=[...byName.keys()].sort((a,b)=>b.length-a.length).map(k=>k.replace(/[.*+?^${}()|[\]\\]/g,'\\$&'))
  const words=new RegExp('(?<![\\p{L}\\p{N}_])('+names.join('|')+')(?![\\p{L}\\p{N}_])','giu')
  const walker=document.createTreeWalker(container,NodeFilter.SHOW_TEXT)
  const nodes:Text[]=[]
  while(walker.nextNode()) {
    const t=walker.currentNode as Text
    if(!t.parentElement?.closest('a,button,code,pre,svg,small,details,.graphic,.term-tip,.material')) nodes.push(t)
  }
  for(const n of nodes){
    const text=n.data
    let start=0
    const fragment=document.createDocumentFragment()
    for(const found of text.matchAll(words)){
      const term=byName.get(found[0].toLowerCase())!
      const a=document.createElement('a')
      a.href=route.link(term.id)
      a.className='term'
      a.textContent=found[0]
      a.dataset.definition=term.definition
      a.setAttribute('aria-label',term.title+'. '+term.definition)
      fragment.append(text.slice(start,found.index),a)
      start=found.index!+found[0].length
    }
    if(start){
      fragment.append(text.slice(start))
      n.replaceWith(fragment)
    }
  }
}

function scenario(d:Doc){
  const list=(title:string,field:string,items?:string[])=>items&&html`<h2>${title}</h2><ul>${items.map((s,i)=>html`<li data-field="/${field}/${i}">${s}</li>`)}</ul>`
  const step=(id:string)=>(d.main_flow?.findIndex(s=>s.id===id)??-1)+1
  return html`<p><strong data-field="/actor">${d.actor}</strong> · <span data-field="/goal">${d.goal}</span></p>${list('До начала','preconditions',d.preconditions)}
    <h2>Основной сценарий</h2><ol>${d.main_flow?.map((s,i)=>html`<li data-field="/main_flow/${i}/action">${s.action}</li>`)}</ol>
    ${d.alternatives?.length&&html`<h2>Альтернативы</h2>${d.alternatives.map((a,i)=>html`<div class="block"><small>Перед шагом ${step(a.before_step)}</small>
      <h3 data-field="/alternatives/${i}/condition">${a.condition}</h3><ol>${a.steps.map((s,j)=>html`<li data-field="/alternatives/${i}/steps/${j}">${s}</li>`)}</ol><small>Продолжить с шага ${step(a.resume_at)}</small></div>`)}`}
    ${list('После завершения','postconditions',d.postconditions)}`
}
function criteria(d:Doc){
  if(!d.acceptance_criteria?.length)return ''
  const labels={given:'Дано',when:'Когда',then:'Тогда'}
  return html`<h2>Критерии приёмки</h2>${d.acceptance_criteria.map((c,i)=>html`<dl class="criteria block">
    ${(['given','when','then'] as const).map(key=>html`<dt>${labels[key]}</dt><dd data-field="/acceptance_criteria/${i}/${key}">${c[key]}</dd>`)}</dl>`)}`
}

export function textOf(d:Doc,route:Route){
  const title=d.title||d.question
  const link=d.url&&externalLink(d.url)
  const narrative=(['statement','rule','definition','description'] as const).find(key=>d[key])
  return html`${title&&html`<h1 data-field="${d.title?'/title':'/question'}">${title}</h1>`}
    ${d.kind&&d.id.startsWith('ART-')&&!['mockup','other'].includes(d.kind)&&html`<small class="kind">${kinds[d.kind]}</small>`}
    ${d.technology&&html`<small class="kind" data-field="/technology">${d.technology}</small>`}
    ${narrative&&html`<p class="article-text" data-field="/${narrative}">${d[narrative]}</p>`}
    ${d.aliases?.length&&html`<p class="muted">Также называют ${d.aliases.map((alias,i)=>html`${i?', ':''}«<span data-field="/aliases/${i}">${alias}</span>»`)}</p>`}
    ${link&&html`<p><a href="${link}" target="_blank" rel="noopener noreferrer">Открыть оригинал ${icon('external')}</a></p>`}
    ${d.main_flow&&scenario(d)}
    ${d.body&&markdown(d.body,route)}
    ${criteria(d)}`
}

async function containerMaterials(page:Snapshot,route:Route,nodes:Graph['nodes']){
  const ids=nodes.map(n=>n.id).filter(id=>idGroup(id)==='ART')
  const artifacts=new Map((await page.entries(...ids)).map(({record})=>[record.id,record.kind]))
  const groups=new Map<string,Graph['nodes']>()
  function category(id:string){
    const type=idGroup(id)
    if(type!=='ART')return sections[type]||'Другие материалы'
    switch(artifacts.get(id)){
      case 'mockup':return 'Макеты'
      case 'openapi':case 'asyncapi':return 'Контракты'
      case 'sequence':case 'activity':case 'class':case 'state':case 'er':return 'Диаграммы'
      default:return 'Другие материалы'
    }
  }
  for(const node of nodes){
    const name=category(node.id)
    if(!groups.has(name))groups.set(name,[])
    groups.get(name)!.push(node)
  }
  const order=new Set(['Требования','Макеты','Диаграммы','Контракты','Инструкции',...groups.keys()])
  return html`${[...order].filter(name=>groups.has(name)).map(name=>
    html`<h2>${name}</h2>${groups.get(name)!.map(n=>row(route.link(n.id),n.title,n.id,undefined,undefined,n.kind||artifacts.get(n.id)))}`)}`
}

export async function related(d:Doc,g:Graph,route:Route,page:Snapshot){
  const basis=d.resolved_by||d.withdrawn_by
  const nodes=g.nodes.filter(n=>n.id!==d.id)
  const name=(id:string)=>nodes.find(n=>n.id===id)?.title||id
  const edges=g.edges.filter(edge=>edge.field.startsWith('/related_to/')||
    edge.field==='/resolved_by'||edge.field==='/withdrawn_by')
  const direct=new Set(edges.flatMap(e=>e.source===d.id?[e.target]:e.target===d.id?[e.source]:[]))
  const references=nodes.filter(n=>n.id!==basis&&direct.has(n.id))
  if(d.kind==='container'&&!restricted())return containerMaterials(page,route,references)
  return html`${basis&&html`<h2>${d.resolved_by?'Основание решения':'Причина снятия'}</h2>${row(route.link(basis),name(basis),basis,undefined,undefined,nodes.find(n=>n.id===basis)?.kind)}`}
    ${references.length>0&&html`<h2>Связанные материалы</h2>${references.map(n=>row(route.link(n.id),n.title,n.id,undefined,undefined,n.kind))}`}`
}

async function mentions(page:Snapshot,route:Route) {
  const {mentions}=await page.read<{mentions:{id:string;kind?:string;match:string;snippet:string}[]}>('trace',[route.path],{mentions:'true'})
  return mentions.length?html`<h2>Упоминания</h2>${mentions.map(m=>row(route.link(m.id),m.match,m.id,m.snippet,undefined,m.kind))}`:undefined
}

export async function documentPage(page:Snapshot,route:Route){
  const id=route.path
  const group=idGroup(id)
  const [entry]=(await page.read<Items<Entry & {context:Graph}>>('show',[id],{context:'true'})).items
  const {record:d,context:graph}=entry
  const extra=group==='TERM'&&!restricted()?await mentions(page,route):undefined
  return {entry,graph,body:html`<div class="document-type">${kindBadge(d.id,d.kind)}${entry.state&&html`<small>${kinds[entry.state]}</small>`}</div>${textOf(d,route)}${extra}`}
}
