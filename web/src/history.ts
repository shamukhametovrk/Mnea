import {query} from './api'
import type {Change,EventItem,Items,Snapshot} from './model'
import {empty,html,icon,row,Route} from './ui'

const names:Record<string,string>={
  statement:'Формулировка',description:'Описание',goal:'Цель',title:'Заголовок',kind:'Тип',body:'Текст',acceptance_criteria:'Критерии приёмки',
  question:'Вопрос',resolved_by:'Решение',withdrawn_by:'Снятие',related_to:'Связи',file:'Файл',url:'Адрес',rule:'Правило',system:'Система',
  interactions:'Взаимодействия',technology:'Технология',actor:'Участник',main_flow:'Сценарий',alternatives:'Альтернативы',aliases:'Синонимы',
  definition:'Значение',preconditions:'До начала',postconditions:'После завершения',asset:'Вложение'
}
export async function timeline(page:Snapshot,r:Route){
  const ref=r.get('ref')
  const result=await query<Items<EventItem>>('history',ref?[ref]:[],{cursor:r.get('cursor')},page.signal)
  if(!result)throw Error()
  if(!r.get('cursor')&&result.revision!==page.revision) throw Error('History changed')
  const records=result.data.items
  const date=new Intl.DateTimeFormat('ru',{dateStyle:'long',timeStyle:'medium'})
  const snapshot=(rev:string)=>r.link(ref||'BRD',{at:rev})
  return html`<h1>История${ref?' · '+ref:''}</h1>
  ${!records.length&&empty('Нет сохранённых изменений.')}
  ${records.map(({revision,parent,time,ids})=>html`<article class="event">
    <h3>${date.format(new Date(time))}</h3>
    <div class="event-docs">${ids.map(id=>html`<a href="${r.link(id,{at:revision})}">${id}</a>`)}</div>
    <div class="actions"><a href="${snapshot(revision)}">${icon('clock')} Открыть редакцию</a>
      ${parent&&html`<a href="${r.link('diff',{from:parent,to:revision,ref})}">${icon('diff')} Сравнить с предыдущей</a>`}
      ${revision!==page.revision&&html`<a href="${r.link('diff',{from:revision,to:page.revision,ref})}">Сравнить с текущей</a>`}
    </div></article>`)}
  ${result.data.next_cursor&&row(r.change({cursor:result.data.next_cursor}),'Ранее')}`
}
function value(data:unknown){
  return typeof data==='string'?data:JSON.stringify(data,null,2)
}
export async function differences(page:Snapshot,r:Route){
  const ref=r.get('ref')
  const from=r.get('from')!,to=r.get('to')!
  const result=await query<{changes:Change[]}>('diff',ref?[from,to,ref]:[from,to],{},page.signal)
  if(!result||result.revision!==to)throw Error('Bad diff')
  return html`<h1>Изменения</h1>
    ${!result.data.changes.length&&empty('Редакции совпадают.')}
    ${result.data.changes.map(change=>{
      const fields=change.asset?[...change.fields,{field:'asset',...change.asset}]:change.fields
      // Only a required field must be present in a creation/deletion diff.
      // Optional links can disappear while the containing record remains.
      const key=change.id==='BRD'?'body':change.id.startsWith('QST-')?'question':'title'
      const required=change.fields.find(f=>f.field===key)
      const past=!required||required.before!==undefined
      const now=!required||required.after!==undefined
      return html`<section><h2>${change.id}${!past?' · добавлено':!now?' · удалено':''}</h2>
      <div class="actions">
        ${past&&html`<a href="${r.link(change.id,{at:from})}">Открыть до изменения</a>`}
        ${now&&html`<a href="${r.link(change.id,{at:to})}">Открыть после изменения</a>`}
      </div>
      ${fields.map(f=>html`<h3>${names[f.field]||f.field}</h3><div class="compare">
        ${f.before!==undefined&&html`<div class="before"><small>Было</small><pre>${value(f.before)}</pre></div>`}
        ${f.after!==undefined&&html`<div class="after"><small>Стало</small><pre>${value(f.after)}</pre></div>`}
      </div>`)}</section>`
    })}`
}
