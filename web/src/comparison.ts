import {diffWordsWithSpace} from 'diff'
import type {Change,Graph,Metadata} from './model'
import {empty,html,kinds,type Markup,type Route} from './ui'
import './comparison.css'

type Side='before'|'after'
type Titles=Record<string,string>
export interface Comparison {
  changes:Change[]
  titles?:Record<Side,Titles>
  affected?:Record<Side,Graph['edges']>
  review_questions?:string[]
}
const names:Record<string,string>={
  statement:'Формулировка',description:'Описание',goal:'Цель',title:'Заголовок',kind:'Тип',body:'Текст',acceptance_criteria:'Критерии приёмки',
  question:'Вопрос',resolved_by:'Решение',withdrawn_by:'Снятие',related_to:'Связи',file:'Файл',url:'Адрес',rule:'Правило',system:'Система',
  interactions:'Взаимодействия',technology:'Технология',actor:'Участник',main_flow:'Сценарий',alternatives:'Альтернативы',aliases:'Синонимы',
  definition:'Значение',preconditions:'До начала',postconditions:'После завершения',asset:'Вложение',
  given:'Дано',when:'Когда',then:'Тогда',action:'Действие',condition:'Условие',steps:'Шаги',before_step:'Перед шагом',
  resume_at:'Продолжить с шага',target:'Получатель',label:'Действие',protocol:'Протокол',id:'Шаг'
}
const referenceFields=new Set(['related_to','resolved_by','withdrawn_by','system','target'])
function value(field:string,v:unknown,other:unknown,side:Side,titles:Titles):Markup{
  if(field==='asset'){
    const a=v as Metadata
    return html`<p>${a.file} · ${a.bytes.toLocaleString('ru')} байт</p>`
  }
  if(Array.isArray(v)){
    const previous=Array.isArray(other)?other:[]
    if(!v.length)return html`<p class="muted">Нет</p>`
    return html`<ol>${v.map((item,i)=>html`<li>${value(field,item,field==='related_to'?previous.find(p=>p===item):previous[i],side,titles)}</li>`)}</ol>`
  }
  if(v&&typeof v==='object'){
    const record=v as Record<string,unknown>
    const keys=field==='acceptance_criteria'?['given','when','then']:Object.keys(record)
    return html`<dl>${keys.map(k=>html`<dt>${names[k]||k}</dt><dd>${value(k,record[k],(other as Record<string,unknown>)?.[k],side,titles)}</dd>`)}</dl>`
  }
  const text=String(v??'')
  if(referenceFields.has(field))return html`<span class="${other===v?'':'delta'}">${titles[text]||text}</span>`
  if(field==='kind')return html`${kinds[text]||text}`
  if(typeof other!=='string'||text===other)return html`<pre>${text}</pre>`
  const a=side==='before'?text:other,b=side==='before'?other:text
  // Bound diff work on long specifications. Always preserve the full text.
  const parts=a.length+b.length<80000?diffWordsWithSpace(a,b,{maxEditLength:400}):undefined
  if(!parts)return html`<pre>${text}</pre>`
  return html`<pre>${parts.map(p=>p.added?side==='after'&&html`<ins>${p.value}</ins>`:
    p.removed?side==='before'&&html`<del>${p.value}</del>`:p.value)}</pre>`
}

function impacts(data:Comparison){
  const affected=data.affected
  const questions=data.review_questions||[]
  const label=(id:string)=>data.titles?.before[id]||data.titles?.after[id]||id
  const key=(edge:Graph['edges'][number])=>[edge.source,edge.field.split('/')[1],edge.target].join('|')
  const current=new Map<string,number>()
  for(const edge of affected?.after||[])current.set(key(edge),(current.get(key(edge))||0)+1)
  const removed=affected?.before.filter(e=>{
    const k=key(e),count=current.get(k)||0
    if(!count)return true
    current.set(k,count-1)
    return false
  })||[]
  return html`${removed.length>0&&html`<h3>Удаляемые связи</h3><ul>${removed.map(e=>html`<li>${label(e.source)} → ${label(e.target)}</li>`)}</ul>`}
    ${questions.length>0&&html`<h3>Проверить основания ответов</h3><ul>${questions.map(id=>html`<li>${label(id)}</li>`)}</ul>`}`
}

export function comparison(data:Comparison,from:string,to:string|undefined,r:Route){
  if(!data.changes.length)return empty('Редакции совпадают.')
  const items=data.changes.map(change=>{
    const {id}=change
    const key=id==='BRD'?'body':id.startsWith('QST-')?'question':'title'
    const required=change.fields.find(f=>f.field===key)
    const past=!required||required.before!==undefined
    const now=!required||required.after!==undefined
    const label=data.titles?.after[id]||data.titles?.before[id]||id
    const state=!past?'Добавлено':!now?'Удалено':'Изменено'
    return {change,id,past,now,label,state,requirement:id.startsWith('REQ-')}
  })
  const count=items.filter(i=>i.requirement).length
  return html`<div class="change-list">
    ${count>0&&count<items.length&&html`<label class="only-req"><input id="requirements-only" type="checkbox">Только требования</label>`}
    ${items.map(({id,label,state,requirement})=>html`<button type="button" data-change="${id}" data-requirement="${String(requirement)}">
      <span>${label}</span><small>${state}</small></button>`)}
  </div>${impacts(data)}
  ${items.map(({change,id,past,now,label,state,requirement})=>{
    const fields=change.asset?[...change.fields,{field:'asset',...change.asset}]:change.fields
    const replaced=change.asset?.before&&change.asset.after&&change.asset.before.sha256!==change.asset.after.sha256
    return html`<section class="difference" data-requirement="${String(requirement)}">
      <h2 id="difference-${id}" tabindex="-1">${label}${(!past||!now)&&' · '+state.toLowerCase()}</h2>
      <div class="actions">
        ${past&&html`<a href="${r.link(id,{at:from,review:to?undefined:'true'})}">Открыть до изменения</a>`}
        ${now&&html`<a href="${r.link(id,{at:to,preview:to?undefined:'true'})}">Открыть после изменения</a>`}
      </div>
      ${fields.map(f=>html`<h3>${f.field==='asset'&&replaced?'Содержимое файла заменено':names[f.field]||f.field}</h3><div class="compare">
        ${(['before','after'] as const).map(side=>f[side]!==undefined&&html`<div class="${side}"><small>${side==='before'?'Было':to?'Стало':'Предложено'}</small>
          ${value(f.field,f[side],f[side==='before'?'after':'before'],side,data.titles?.[side]||{})}</div>`)}
        </div>`)}
    </section>`
  })}`
}
