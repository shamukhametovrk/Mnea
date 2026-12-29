import type {Hit} from './model'
import type {Route} from './ui'

export function hitLink(route:Route,hit:Hit,revision:string) {
  const p=hit.location
  return p?route.link(hit.id,{at:route.get('preview')||route.get('plan')||route.get('version')?undefined:revision,field:p.field,pos:[p.line,p.column,p.length].join('.')}):route.link(hit.id)
}

// The CLI counts Unicode code points. DOM text offsets are measured in UTF-16 units.
function offset(text:string,from:number,count:number){
  let i=from
  while(count-->0){
    if(i>=text.length)return -1
    i+=text.codePointAt(i)!>0xffff?2:1
  }
  return i
}
function span(text:string,pos:string){
  if(!/^[1-9]\d{0,8}\.[1-9]\d{0,8}\.[1-9]\d{0,8}$/.test(pos))return
  const [line,column,length]=pos.split('.').map(Number)
  let start=0
  for(let i=1;i<line;i++){
    start=text.indexOf('\n',start)+1
    if(!start)return
  }
  const from=offset(text,start,column-1)
  if(from===-1||text.slice(start,from).includes('\n'))return
  const to=offset(text,from,length)
  if(to!==-1)return {from,to}
}

// Mark text nodes independently so links, emphasis and glossary tooltips stay intact.
function markText(parent:HTMLElement,from:number,to:number) {
  const walk=document.createTreeWalker(parent,NodeFilter.SHOW_TEXT)
  const nodes:Text[]=[]
  while(walk.nextNode())nodes.push(walk.currentNode as Text)
  let base=0
  for(const node of nodes){
    const end=base+node.length
    if(base<to&&end>from){
      const range=document.createRange()
      range.setStart(node,Math.max(0,from-base))
      range.setEnd(node,Math.min(node.length,to-base))
      range.surroundContents(document.createElement('mark'))
    }
    base=end
    if(base>=to)break
  }
  return parent.querySelector('mark')
}

export function highlight(content:HTMLElement,r:Route,body?:string,asset?:string) {
  const field=r.get('field'), pos=r.get('pos')
  if((!r.get('at')&&!r.get('preview'))||!field||!pos)return
  const source=field==='/body'?body:field==='/asset'?asset:undefined
  if(source===undefined){
    const el=Array.from(content.querySelectorAll<HTMLElement>('[data-field]')).find(el=>el.dataset.field===field)
    if(!el)return
    const bounds=span(el.textContent||'',pos)
    if(bounds)return markText(el,bounds.from,bounds.to)
    return
  }
  const raw=source.replaceAll('\r\n','\n')
  const bounds=span(raw,pos)
  if(!bounds)return
  const {from,to}=bounds
  const preview=content.querySelector<HTMLElement>('article.prose,pre[data-preview]')
  if(preview){
    const visible=preview.textContent||''
    if(visible===raw)return markText(preview,from,to)
    const match=raw.slice(from,to)
    const index=visible.indexOf(match)
    if(index>=0&&index===visible.lastIndexOf(match)&&raw.indexOf(match)===raw.lastIndexOf(match)){
      return markText(preview,index,index+match.length)
    }
  }
  // Rendered Markdown may hide syntax or repeat the same phrase. Diagrams and
  // contracts also have no one-to-one mapping to their original source lines.
  let details=content.querySelector<HTMLDetailsElement>('details.source')
  if(!details){
    details=document.createElement('details')
    details.className='source'
    const summary=document.createElement('summary')
    summary.textContent='Исходник'
    const pre=document.createElement('pre')
    pre.className='block'
    details.append(summary,pre)
    const article=content.querySelector('article')
    if(article)article.after(details)
    else content.append(details)
  }
  details.open=true
  const pre=details.querySelector('pre')!
  pre.textContent=raw
  return markText(pre,from,to)
}
