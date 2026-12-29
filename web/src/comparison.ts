import {diffWordsWithSpace,diffArrays} from 'diff'
import type {Change,ChangeAction,ChangeSummary,Graph,Metadata,Delta} from './model'
import {empty,html,kinds,icon,materialType,kindBadge,type Markup,type Route} from './ui'
import './comparison.css'

type Side='before'|'after'
type Titles=Record<string,string>
type Field=Change['fields'][number]
type Edge=Graph['edges'][number]
export interface Comparison {
  changes:Change[]
  titles?:Record<Side,Titles>
  affected?:Record<Side,Edge[]>
  review_questions?:string[]
  consequences?:{removed_links?:Edge[];review_questions?:string[]}
}
export interface Options {
  version?:string
  plan?:string
  beforeVersion?:string
  beforeBase?:string
  base?:string
  onChange?:(c:Change)=>Markup|undefined
  comments?:ReadonlySet<string>
  restore?:boolean
}
const names:Record<string,string>={
  statement:'Формулировка',description:'Описание',goal:'Цель',title:'Заголовок',kind:'Тип',body:'Текст',acceptance_criteria:'Критерии приёмки',
  question:'Вопрос',resolved_by:'Решение',withdrawn_by:'Снятие',related_to:'Связи',file:'Файл',url:'Адрес',rule:'Правило',system:'Система',
  interactions:'Взаимодействия',technology:'Технология',actor:'Участник',main_flow:'Сценарий',alternatives:'Альтернативы',aliases:'Синонимы',
  definition:'Значение',preconditions:'До начала',postconditions:'После завершения',asset:'Вложение',
  given:'Дано',when:'Когда',then:'Тогда',action:'Действие',condition:'Условие',steps:'Шаги',before_step:'Перед шагом',
  resume_at:'Продолжить с шага',target:'Получатель',label:'Действие',protocol:'Протокол',id:'Шаг'
}
const actions={create:'Добавлено',update:'Изменено',delete:'Удалено',restore:'Восстановлено'}
const referenceFields=new Set(['related_to','resolved_by','withdrawn_by','system','target'])
const same=(a:unknown,b:unknown)=>JSON.stringify(a)===JSON.stringify(b)
const sides=['before','after'] as const
const otherSide=(s:Side)=>s==='before'?'after':'before'

function value(field:string,v:unknown,other:unknown,side:Side,titles:Titles):Markup{
  if(field==='asset'){
    const a=v as Metadata
    return html`<p>${a.file}</p><details><summary>Свойства</summary><small>${a.bytes.toLocaleString('ru')} байт · ${a.sha256}</small></details>`
  }
  if(Array.isArray(v)){
    return html`<ol>${v.map(item=>html`<li>${value(field,item,undefined,side,titles)}</li>`)}</ol>`
  }
  if(v&&typeof v==='object'){
    const record=v as Record<string,unknown>
    const keys=field==='acceptance_criteria'?['given','when','then']:Object.keys(record).filter(k=>k!=='id')
    return html`<dl>${keys.map(k=>html`<dt>${names[k]||k}</dt><dd>${value(k,record[k],(other as Record<string,unknown>)?.[k],side,titles)}</dd>`)}</dl>`
  }
  const text=String(v??'')
  if(referenceFields.has(field))return html`<span class="${other===v?'':'delta'}">${titles[text]||text}</span>`
  if(field==='kind')return html`${kinds[text]||text}`
  if(typeof other!=='string'||text===other)return html`<pre>${text}</pre>`
  const a=side==='before'?text:other,b=side==='before'?other:text
  const parts=a.length+b.length<80000?diffWordsWithSpace(a,b,{maxEditLength:400}):undefined
  if(!parts)return html`<pre>${text}</pre>`
  return html`<pre>${parts.map(p=>p.added?side==='after'&&html`<ins>${p.value}</ins>`:
    p.removed?side==='before'&&html`<del>${p.value}</del>`:p.value)}</pre>`
}

// Group edits by stable step IDs or matching sequence elements. Inserting a
// step or criterion must not mark every later element as changed.
interface Piece extends Delta<unknown>{label?:string}
function fragments(f:Field):Piece[]{
  if(f.field==='related_to'){
    const before=(f.before||[]) as string[],after=(f.after||[]) as string[]
    const removed=before.filter(id=>!after.includes(id)),added=after.filter(id=>!before.includes(id))
    return removed.length||added.length?[{before:removed.length?removed:undefined,after:added.length?added:undefined}]:[]
  }
  const markdown=f.field==='body'
  const split=(v:unknown):unknown[]|undefined=>markdown&&typeof v==='string'?v.split(/\n\s*\n|\n(?=#{1,6} )/):Array.isArray(v)?v:undefined
  const a=split(f.before),b=split(f.after)
  if(!a||!b)return [f]
  const parts=diffArrays(a,b,{comparator:same,maxEditLength:400})
  if(!parts)return [f]
  const output:Piece[]=[]
  let i=0,j=0
  const heading=(lines:unknown[],index:number)=>{
    for(let n=index;n>=0;n--){
      const match=/^#{1,6}\s+([^\n]+)/.exec(String(lines[n]))
      if(match)return match[1]
    }
  }
  const labels:Record<string,string>={main_flow:'Шаг',acceptance_criteria:'Критерий',alternatives:'Альтернатива'}
  for(let k=0;k<parts.length;k++){
    const p=parts[k]
    if(!p.added&&!p.removed){i+=p.count;j+=p.count;continue}
    const removed=p.removed?p.value:[]
    const added=p.added?p.value:parts[k+1]?.added?parts[++k].value:[]
    for(let n=0;n<Math.max(removed.length,added.length);n++){
      const before=removed[n],after=added[n],beforeIndex=i+n,afterIndex=j+n
      const number=after===undefined?beforeIndex+1:afterIndex+1
      const label=markdown?(after!==undefined?heading(b,afterIndex):heading(a,beforeIndex)):
                  labels[f.field]?labels[f.field]+' '+number:undefined
      output.push({before,after,label})
    }
    i+=removed.length;j+=added.length
  }
  return output
}

function impacts(data:Comparison){
  const affected=data.affected
  const questions=data.consequences?.review_questions||data.review_questions||[]
  const label=(id:string)=>data.titles?.before[id]||data.titles?.after[id]||id
  const signature=(e:Edge)=>[e.source,e.field.split('/')[1],e.target].join('|')
  const current=new Map<string,number>()
  for(const e of affected?.after||[])current.set(signature(e),(current.get(signature(e))||0)+1)
  const removed=new Map<string,Edge>()
  for(const e of affected?.before||[]){
    const k=signature(e),count=current.get(k)||0
    if(!count)removed.set(k,e)
    else current.set(k,count-1)
  }
  for(const e of data.consequences?.removed_links||[])removed.set(signature(e),e)
  if(!affected&&!data.consequences?.removed_links){
    for(const c of data.changes)for(const f of c.fields||[]){
      if(!referenceFields.has(f.field))continue
      for(const target of [f.before].flat()){
        if(typeof target!=='string'||[f.after].flat().includes(target))continue
        const e={source:c.id,field:'/'+f.field,target}
        removed.set(signature(e),e)
      }
    }
  }
  return html`${removed.size>0&&html`<h3>Удаляемые связи</h3><ul>${[...removed.values()].map(e=>html`<li>${label(e.source)} → ${label(e.target)}</li>`)}</ul>`}
    ${questions.length>0&&html`<h3>Проверить основания ответов</h3><ul>${questions.map(id=>html`<li>${label(id)}</li>`)}</ul>`}`
}

function item(c:ChangeSummary,titles?:Comparison['titles']){
  const before=c.before_item||c.before,after=c.after_item||c.after
  const label=after?.title||before?.title||titles?.after[c.id]||titles?.before[c.id]||c.id
  const current=materialType(c.id,(after||before)?.kind)
  const was=before&&after&&before.kind!==after.kind?materialType(c.id,before.kind):undefined
  return {current,was,label,before,after}
}

export function changeLine(c:ChangeSummary,titles?:Comparison['titles']){
  const {label,was,before,after}=item(c,titles)
  const op=c.op||'update'
  return html`<span class="change-type">${was&&html`${kindBadge(c.id,before?.kind)} → `}${kindBadge(c.id,(after||before)?.kind)}</span>
    <strong>${label}</strong><span class="change-op op-${op}">${icon(op)}${actions[op]}</span>`
}

function changedFields(change:Change,data:Comparison,published:boolean){
  const op=change.op||'update',single=op!=='update'
  const fields:Field[]=(change.fields||[]).filter(f=>!(single&&['title','question','kind'].includes(f.field))&&!(f.field==='file'&&change.asset))
  if(change.asset)fields.push({field:'asset',...change.asset})
  const replaced=change.asset?.before&&change.asset.after&&change.asset.before.sha256!==change.asset.after.sha256
  return fields.map(f=>{
    const blocks=fragments(f)
    if(!blocks.length)return
    return html`<h3>${f.field==='asset'&&replaced?'Содержимое файла заменено':names[f.field]||f.field}</h3>
      ${blocks.map(block=>html`${block.label&&html`<small class="fragment-label">${block.label}</small>`}
        <div class="compare ${single?'single':''}">${sides.map(side=>block[side]!==undefined&&html`<div class="${side}">${!single&&html`<small>${side==='before'?'Было':published?'Стало':'Предложено'}</small>`}
          ${value(f.field,block[side],block[otherSide(side)],side,data.titles?.[side]||{})}</div>`)}</div>`)}`
  })
}

export function comparison(data:Comparison,from:string,to:string|undefined,r:Route,opts:Options={}){
  if(!data.changes.length)return empty('Редакции совпадают.')
  const items=data.changes.filter(c=>!c.id.startsWith('BR-')||!data.changes.some(other=>other.id==='BRD'))
    .map(change=>({change,...item(change,data.titles)}))
    .sort((a,b)=>a.current.order-b.current.order||a.label.localeCompare(b.label,'ru'))
  const categories=new Map<string,string>()
  const operations=new Set<ChangeAction>()
  const groups=new Map<string,Markup[]>()
  for(const {change,current,was} of items){
    const {id}=change
    const op=change.op||'update'
    categories.set(current.key,current.name)
    if(was)categories.set(was.key,was.name)
    operations.add(op)
    const original=op!=='restore'&&op!=='create'
    const key=change.key||id
    const before=opts.beforeVersion?{version:opts.beforeVersion,base:opts.beforeBase}:{at:from}
    const after=to?{at:to}:opts.version?{version:opts.version,base:opts.base||from}:opts.plan?{plan:opts.plan,base:from}:{preview:'true'}
    const back=opts.version?{review:opts.version}:to||opts.plan?{}:{review:'true'}
    const group=groups.get(current.key)||[]
    group.push(html`<details class="difference" data-key="${key}" data-kinds="${current.key} ${was?.key||''}" data-op="${op}" data-comments="${!!opts.comments?.has(key)}" ${items.length===1?'open':''}>
      <summary class="change-line">${changeLine(change,data.titles)}${icon('next')}</summary>
      <div class="difference-body">
        <div class="actions">
          ${original&&html`<a href="${r.link(change.before_item?.id||id,{...before,...back})}">Открыть до изменения</a>`}
          ${op!=='delete'&&html`<a href="${r.link(change.after_item?.id||id,{...after,...back})}">Открыть после изменения</a>`}
          ${opts.restore&&op==='delete'&&html`<a href="${r.link('edit',{restore:id,from})}">Восстановить</a>`}
          ${opts.restore&&change.sections?.filter(s=>s.op==='delete').map(s=>html`<a href="${r.link('edit',{restore:s.id,from})}">Восстановить раздел «${s.before_item?.title||s.id}»</a>`)}
        </div>
        ${changedFields(change,data,!!to)}
        ${opts.onChange?.(change)}
      </div>
    </details>`)
    groups.set(current.key,group)
  }
  const grouped=items.length>8
  return html`<div class="comparison" data-comparison="${JSON.stringify([r.path,from,to,opts.version,opts.plan,opts.beforeVersion])}">
    ${items.length>1&&html`<div class="filters change-filters">
      <select aria-label="Вид материала" data-filter-kind><option value="">Все виды</option>
      ${[...categories].map(([id,name])=>html`<option value="${id}">${name}</option>`)}</select>
      <select aria-label="Действие" data-filter-op><option value="">Все действия</option>
      ${[...operations].map(op=>html`<option value="${op}">${actions[op]}</option>`)}</select>
      ${opts.comments&&html`<label><input data-filter-comments type="checkbox">С комментариями</label>`}
      <small data-total aria-live="polite">Всего ${items.length}</small>
    </div>`}
    ${impacts(data)}
    <div class="change-list">${[...groups].map(([kind,rows])=>grouped?html`<details class="change-group" data-group="${kind}" open><summary>${categories.get(kind)}</summary>${rows}</details>`:rows)}</div>
    <p class="empty" data-no-results hidden>Нет изменений по этим фильтрам.</p>
  </div>`
}

interface ListState {kind:string;op:string;comments:boolean;open:Set<string>;focus?:string}
const positions=new Map<string,ListState>()

export function mountComparison(main:HTMLElement){
  for(const root of main.querySelectorAll<HTMLElement>('[data-comparison]')){
    if(root.dataset.ready)continue
    root.dataset.ready='1'
    const kind=root.querySelector<HTMLSelectElement>('[data-filter-kind]')
    const op=root.querySelector<HTMLSelectElement>('[data-filter-op]')
    const comments=root.querySelector<HTMLInputElement>('[data-filter-comments]')
    const rows=[...root.querySelectorAll<HTMLDetailsElement>('.difference')]
    const groups=[...root.querySelectorAll<HTMLDetailsElement>('.change-group')]
    const total=root.querySelector<HTMLElement>('[data-total]')
    const key=root.dataset.comparison!
    const saved=positions.get(key)
    const all=[...rows,...groups]
    const name=(el:HTMLElement)=>el.dataset.key||'group:'+el.dataset.group
    const state:ListState={kind:'',op:'',comments:false,open:new Set()}
    if(saved){
      if(kind)kind.value=saved.kind
      if(op)op.value=saved.op
      if(comments)comments.checked=saved.comments
      for(const el of all)el.open=saved.open.has(name(el))
    }
    positions.set(key,state)
    if(positions.size>45)positions.delete(positions.keys().next().value!)
    function update(){
      state.kind=kind?.value||''
      state.op=op?.value||''
      state.comments=!!comments?.checked
      let hidden=0
      for(const row of rows){
        row.hidden=!!(state.kind&&!row.dataset.kinds?.split(' ').includes(state.kind)||state.op&&row.dataset.op!==state.op||state.comments&&row.dataset.comments!=='true')
        if(row.hidden)hidden++
      }
      for(const group of groups)group.hidden=!group.querySelector('.difference:not([hidden])')
      if(total)total.textContent='Всего '+rows.length+(hidden?' · Скрыто '+hidden:'')
      root.querySelector<HTMLElement>('[data-no-results]')!.hidden=hidden!==rows.length
    }
    update()
    root.addEventListener('change',update)
    for(const el of all){
      if(el.open)state.open.add(name(el))
      el.addEventListener('toggle',()=>el.open?state.open.add(name(el)):state.open.delete(name(el)))
    }
    root.addEventListener('focusin',e=>{
      if(e.target instanceof HTMLElement){
        const row=e.target.closest<HTMLElement>('.difference')
        state.focus=row?.dataset.key
      }
    })
    const previous=saved?.focus&&rows.find(row=>row.dataset.key===saved.focus)
    if(previous&&!previous.hidden)previous.querySelector('summary')?.focus({preventScroll:true})
  }
}
