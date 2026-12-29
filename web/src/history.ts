import {query,owner,type Proposal} from './api'
import type {EventItem,Items,Snapshot} from './model'
import {empty,html,icon,row,Route,tabs} from './ui'
import {comparison,changeLine,type Comparison} from './comparison'
import {changeTabs,publishedDiscussion,type ReviewScreen} from './review'

function heading(selected:'history'|'proposal',ref?:string){
  return html`<h1>${ref?'История · '+ref:'Изменения'}</h1>
    ${!ref&&(owner()?changeTabs('history'):tabs([{name:'Предложенные',url:'#proposal',selected:selected==='proposal'},
      {name:'История',url:'#history',selected:selected==='history'}]))}`
}

export async function timeline(page:Snapshot,r:Route){
  const ref=r.get('ref')
  const result=await query<Items<EventItem>>('history',ref?[ref]:[],{cursor:r.get('cursor')},page.signal)
  if(!result)throw Error()
  if(!r.get('cursor')&&result.revision!==page.revision) throw Error('History changed')
  const records=result.data.items
  const date=new Intl.DateTimeFormat('ru',{dateStyle:'long',timeStyle:'medium'})
  const snapshot=(rev:string)=>r.link(ref||'BRD',{at:rev})
  return html`${heading('history',ref)}
  ${!records.length&&empty('Нет сохранённых изменений.')}
  ${records.map(({revision,parent,time,ids,changes})=>html`<article class="event">
    <h3>${date.format(new Date(time))}</h3>
    <div class="change-list">${changes?.length?changes.filter(c=>!c.id.startsWith('BR-')||!changes.some(other=>other.id==='BRD')).map(c=>html`<a class="change-line" href="${r.link(c.id,{at:c.op==='delete'&&parent?parent:revision})}">${changeLine(c)}${icon('next')}</a>`):ids.map(id=>row(r.link(id,{at:revision}),id,id))}</div>
    <div class="actions"><a href="${snapshot(revision)}">${icon('clock')} Открыть редакцию</a>
      ${parent&&html`<a href="${r.link('diff',{from:parent,to:revision,ref})}">${icon('diff')} Сравнить с предыдущей</a>`}
      ${revision!==page.revision&&html`<a href="${r.link('diff',{from:revision,to:page.revision,ref})}">Сравнить с текущей</a>`}
    </div></article>`)}
  ${result.data.next_cursor&&row(r.change({cursor:result.data.next_cursor}),'Ранее')}`
}

export async function differences(page:Snapshot,r:Route,saved?:{base:string;revision:string},withDiscussion?:(d:ReviewScreen)=>void){
  const ref=saved?undefined:r.get('ref')
  const from=saved?.base||r.get('from')!,to=saved?.revision||r.get('to')!
  const result=await query<Comparison>('diff',ref&&ref!=='BRD'?[from,to,ref]:[from,to],{},page.signal)
  if(!result||result.revision!==to)throw Error('Bad diff')
  if(ref==='BRD')result.data.changes=result.data.changes.filter(c=>c.id==='BRD'||c.id.startsWith('BR-'))
  const discussion=owner()&&withDiscussion?await publishedDiscussion(page,to,from,result.data,r):undefined
  if(discussion)withDiscussion?.(discussion)
  return html`${heading('history')}
    ${saved&&html`<p class="saved">Изменения сохранены</p>`}
    ${discussion?.body||comparison(result.data,from,to,r)}`
}

export async function proposed(page:Snapshot,r:Route,proposal?:Proposal){
  if(proposal?.state==='published')return differences(page,r,proposal)
  const title=heading('proposal')
  if(!proposal)return html`${title}${empty('Откройте предложение по ссылке из чата.')}`
  if(proposal.state!=='pending'){
    const messages={
      stale:'Документация изменилась. Попросите обновить предложение в чате.',
      expired:'Срок предложения истёк. Запросите новое в чате.',
      unavailable:'Предложение недоступно. Запросите новое в чате.'
    }
    return html`${title}${empty(messages[proposal.state])}`
  }
  const reply=await query<Comparison>('proposal',[],{},page.signal)
  if(!reply||reply.revision!==page.revision)throw Error('Proposal changed')
  return html`${title}${comparison(reply.data,page.revision,undefined,r)}`
}
