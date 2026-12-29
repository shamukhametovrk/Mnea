import {getV2,updatesV2,postV2,owner,restricted,ServerError,sessionProject} from './api'
import type {Snapshot,Items,Change} from './model'
import {html,row,empty,tabs,icon,type Markup,type Route} from './ui'
import {comparison,type Comparison,type Options} from './comparison'
import './review.css'

interface Note {
  id:string; target?:string|null; version?:string; text:string; resolved:boolean
  channel:'web'|'cli'; created_at:string; reply_to?:string
}
interface Discussion {
  stamp:string; comments:Note[]; revision?:string; parent?:string; version?:string; keys?:Record<string,string>; events?:{reason?:string}[]
}
interface Review extends Comparison,Discussion {
  proposal:string; version:string; title:string; number:number
  base:string; head:string; state:'open'|'returned'|'superseded'|'published'|'rejected'
  allowed:Record<string,{enabled:boolean;reason?:string}>
  stale:boolean; previous?:string; next?:string
  result?:{action:string;reason?:string;comments?:string[];revision?:string}
}
export interface ReviewScreen {
  body:Markup; address:string; discussion:Discussion; changes?:Change[]
}
const states={open:'На рассмотрении',returned:'На доработке',superseded:'Заменено',published:'Опубликовано',rejected:'Отклонено'}
const versionLink=(v:string)=>'#review?v='+encodeURIComponent(v)
const reviewAddress=(v:string)=>'/reviews/'+encodeURIComponent(v)
const revisionLink=(from:string,to:string)=>'#diff?'+new URLSearchParams({from,to})

export function changeTabs(selected:string){
  return tabs([['reviews','На рассмотрении'],['drafts','Черновики'],['all','Все предложения'],['history','Публикации']].map(([key,name])=>
    ({name,url:key==='all'?'#reviews?state=all':'#'+key,selected:key===selected})))
}

export async function reviewList(page:Snapshot,r:Route){
  const all=r.get('state')==='all'
  const params=new URLSearchParams()
  if(all)params.set('state','all')
  if(r.get('cursor'))params.set('cursor',r.get('cursor')!)
  const heading=html`<h1>Изменения</h1>${changeTabs(all?'all':'reviews')}`
  let data:Items<Review>
  try{data=await getV2<Items<Review>>('/reviews'+(params.size?'?'+params:''),page.signal)}
  catch(e){
    if(e instanceof ServerError&&e.code==='CURSOR_EXPIRED')return html`${heading}${row(r.change({cursor:undefined}),'Список изменился. Открыть с начала')}`
    throw e
  }
  return html`${heading}${!data.items.length&&empty(all?'Предложений пока нет.':'Нет предложений на рассмотрении.')}
    ${data.items.map(item=>row(versionLink(item.version),item.title,undefined,'Версия '+item.number+(item.stale?' · База изменилась':''),states[item.state]))}
    ${data.next_cursor&&row(r.change({cursor:data.next_cursor}),'Дальше')}`
}

interface ActionBody {op:string;comment?:string;reason?:string;text?:string;target?:string;reply_to?:string;comments?:string[]}
type ActionReceipt={revision?:string;draft?:string;state?:string;comment?:string}
const asReview=(d:Discussion):Review|undefined=>'state' in d?d as Review:undefined
const allow=(d:Discussion,action:string)=>{
  const review=asReview(d)
  return review?review.allowed?.[action]?.enabled:owner()&&(action==='comment'||action==='resolve')
}
const when=(value:string)=>new Date(value).toLocaleString('ru',{dateStyle:'short',timeStyle:'short'})
const changeKey=(c:Change)=>c.key||c.id
function noteKey(note:Note,d:Discussion){
  const target=note.target||''
  if(asReview(d))return target
  const section=target.startsWith('BRD/')
  const id=section?target.slice(4):target
  const resolved=d.keys?.[id]||id
  return section?'BRD/'+resolved:resolved
}
const label=(c:Change)=>c.after_item?.title||c.before_item?.title||c.id
function noteTargets(changes:Change[]){
  const map=new Map<string,string>()
  for(const change of changes){
    map.set(changeKey(change),label(change))
    for(const s of change.sections||[]){
      if(s.key)map.set(s.key,s.after_item?.title||s.before_item?.title||s.title||s.id||'Раздел BRD')
    }
  }
  return map
}
function noteName(note:Note,d:Discussion,labels:Map<string,string>){
  if(!note.target)return 'Весь пакет'
  const address=noteKey(note,d)
  return labels.get(note.target)||labels.get(address)||address
}
function comparisonOptions(d:Discussion):Options{
  const commented=new Set<string>()
  for(const c of d.comments)if(c.target){
    commented.add(c.target)
    if(c.target.startsWith('BRD/'))commented.add('BRD')
    commented.add(noteKey(c,d))
  }
  return {comments:d.comments.length?commented:undefined,
    onChange:c=>{
      const key=changeKey(c)
      const count=d.comments.filter(n=>!n.reply_to&&noteKey(n,d)===key).length
      return html`<div class="row-notes">
        ${allow(d,'comment')&&html`<button type="button" data-target="${key}">Комментировать</button>`}
        ${count>0&&html`<button type="button" data-thread="${key}">Комментарии · ${count}</button>`}
        ${allow(d,'comment')&&(c.sections||[]).map(s=>s.key&&html`<button type="button" data-target="${s.key}">Комментировать раздел «${s.after_item?.title||s.before_item?.title||s.title||s.id}»</button>`)}
      </div>`
    }
  }
}

function discussionBody(d:Discussion,changes:Change[],prior=false){
  const review=asReview(d)
  const labels=noteTargets(changes)
  const active=allow(d,'comment')
  const roots=d.comments.filter(n=>!n.reply_to)
  const actionable=(n:Note)=>active&&!n.resolved&&(!!review||!n.version)
  const note=(n:Note)=>html`<div class="note-text">
    <small>${n.channel==='web'?'Браузер':'CLI'} · ${when(n.created_at)}</small><p>${n.text}</p>
  </div>`
  return html`<div class="discussion">
    ${roots.length>0&&html`<h2>Комментарии</h2>${roots.map(n=>html`<article class="note" tabindex="-1" data-note="${noteKey(n,d)}">
      <strong>${noteName(n,d,labels)}</strong>
      ${n.resolved&&html`<small>Замечание снято</small>`}
      ${review?.result?.comments?.includes(n.id)&&html`<small>Причина возврата</small>`}
      ${!review&&n.version&&html`<a href="${versionLink(n.version)}">В предложении</a>`}
      ${note(n)}
      ${d.comments.filter(reply=>reply.reply_to===n.id).map(reply=>html`<div class="reply">${note(reply)}</div>`)}
      ${actionable(n)&&html`<div class="row-notes">
        <button data-reply="${n.id}">Ответить</button>
        ${allow(d,'resolve')&&html`<button data-action="resolve" data-id="${n.id}">Снять замечание</button>`}
      </div>`}
    </article>`)}`}
    ${active&&html`<button class="write-note" data-target="">Комментировать весь пакет</button>`}
    ${!prior&&html`<section class="review-compose" data-compose hidden>
      <label for="comment-text">Комментарий</label>
      <textarea rows="3" maxlength="4000" id="comment-text" placeholder="Что стоит уточнить?"></textarea>
      <div class="review-actions">
        ${active&&html`<button data-action="comment">Отправить комментарий</button>`}
        <button data-cancel>Отмена</button>
      </div>
    </section>`}
  </div>`
}

function decisionButtons(d:Review){
  const canReturn=allow(d,'return'),canReject=allow(d,'reject')
  const active=d.state==='open'||d.state==='returned'
  const notes=d.comments.filter(n=>!n.resolved&&!n.reply_to)
  return html`${active&&html`<section class="review-decisions">
    <div class="review-actions">
      ${allow(d,'accept')&&html`<button class="publish" data-action="accept">Принять и опубликовать · ${d.changes.length}</button>`}
      ${canReturn&&html`<button data-show="return">Вернуть на доработку</button>`}
      ${canReject&&html`<button data-show="reject">Отклонить</button>`}
      ${owner()&&allow(d,'take')&&html`<button data-action="take">Исправить самому</button>`}
    </div>
    <div class="review-compose" data-reason hidden>
      <label for="decision-reason"></label>
      <textarea rows="2" maxlength="4000" id="decision-reason"></textarea>
      <div class="return-options">
        ${notes.map(n=>html`<label><input type="checkbox" value="${n.id}"><span>${n.text}</span></label>`)}
      </div>
      <div class="review-actions"><button data-action="confirm"></button><button data-cancel>Отмена</button></div>
    </div>
  </section>`}`
}

const alerts=()=>html`<div class="review-refresh" hidden role="status">
  <span></span><button data-refresh>Показать новое</button>
</div><div class="review-error" hidden role="alert"></div>`

export async function reviewPage(page:Snapshot,r:Route):Promise<ReviewScreen>{
  const version=r.get('v')||restricted()
  if(!version||restricted()&&version!==restricted())throw new ServerError('FORBIDDEN')
  const address=reviewAddress(version)
  const data=await getV2<Review>(address,page.signal)
  if(data.version!==version)throw new ServerError('FORBIDDEN')
  const {base,previous,next,state,stale,head}=data
  const previousData=owner()&&previous?await getV2<Review>(reviewAddress(previous),page.signal):undefined
  const compareWith=r.get('compare')
  const previousSelected=previousData&&compareWith==='previous'
  const headSelected=owner()&&head!==base&&compareWith==='head'
  const reference=previousSelected?'version:'+previous:headSelected?head:undefined
  const heading=html`${owner()&&html`<a class="back-link" href="#reviews">${icon('back')} К предложениям</a>`}
    <h1>${data.title}</h1>
    <div class="review-meta"><span>Версия ${data.number} · ${states[state]}</span>
      ${owner()&&previous&&html`<a href="${versionLink(previous)}">Предыдущая версия</a>`}
      ${owner()&&next&&html`<a href="${versionLink(next)}">Новая версия</a>`}
      ${owner()&&data.revision&&html`<a href="${revisionLink(base,data.revision)}">Открыть публикацию</a>`}
    </div>
    ${data.result?.reason&&html`<p class="outcome-reason">${data.result.reason}</p>`}
    ${stale&&html`<p class="muted">После подготовки пакета документация изменилась. Для публикации нужна новая версия.</p>`}
    ${owner()&&(previous||base!==head&&state!=='published')&&tabs([
      {name:'Изменения пакета',url:versionLink(version),selected:!reference},
      ...(previous?[{name:'С предыдущей версией',url:r.change({compare:'previous'}),selected:!!previousSelected}]:[]),
      ...(base!==head&&state!=='published'?[{name:'С текущей редакцией',url:r.change({compare:'head'}),selected:!!headSelected}]:[])
    ])}`
  if(reference){
    const diff=await getV2<Comparison>('/diff?'+new URLSearchParams({from:reference,to:'version:'+version}),page.signal)
    const body=html`${heading}${comparison(diff,reference,undefined,r,{version,base,beforeVersion:previousSelected?previous:undefined,beforeBase:previousData?.base})}
      <a href="${versionLink(version)}">К рассмотрению всего пакета</a>`
    return {body,address,discussion:data}
  }
  const priorNotes=previousData?.comments?.length?html`<details class="previous-notes"><summary>Комментарии к предыдущей версии · ${previousData.comments.length}</summary>
    ${discussionBody(previousData,previousData.changes,true)}</details>`:undefined
  const body=html`<div class="review" data-review>${heading}${alerts()}
    ${comparison(data,base,undefined,r,{version,...comparisonOptions(data)})}
    ${priorNotes}${discussionBody(data,data.changes)}
    ${decisionButtons(data)}
  </div>`
  return {body,address,discussion:data,changes:data.changes}
}

export async function publishedDiscussion(page:Snapshot,to:string,from:string,data:Comparison,r:Route):Promise<ReviewScreen>{
  const address='/revisions/'+encodeURIComponent(to)+'/discussion'
  const discussion=await getV2<Discussion>(address,page.signal)
  if(discussion.parent&&discussion.parent!==from)return {
    address,discussion,body:html`${comparison(data,from,to,r,{restore:true})}
      <a href="${revisionLink(discussion.parent,to)}">Обсуждение последней публикации</a>`
  }
  const reason=discussion.events?.find(e=>e.reason)?.reason
  const changes=data.changes.map(c=>c.id.startsWith('BR-')?{...c,key:'BRD/'+c.id}:c).filter(c=>!c.id.startsWith('BR-')||!data.changes.some(other=>other.id==='BRD'))
    .map(c=>c.id==='BRD'?{...c,sections:data.changes.filter(br=>br.id.startsWith('BR-')).map(br=>({...br,key:'BRD/'+br.id}))}:c)
  const body=html`<div class="review" data-review>
    ${reason&&html`<p class="outcome-reason">${reason}</p>`}
    ${discussion.version&&html`<a href="${versionLink(discussion.version)}">Перейти к предложению</a>`}
    ${alerts()}${comparison({...data,changes},from,to,r,{restore:true,...comparisonOptions(discussion)})}
    ${discussionBody(discussion,changes)}
  </div>`
  return {body,address,discussion,changes}
}

interface InputState {
  note?:{target?:string;reply?:string;text:string}
  reason?:{action:string;text:string;selected:Set<string>}
  pending?:{key:string;body:ActionBody;stamp:string}
}
// Keep unsent text and an uncertain request in this tab only, including on reload.
// The displayed stamp itself still comes from a fresh read after navigation.
function loadInput(key:string):InputState{
  try{
    const saved=sessionStorage.getItem(key)
    if(!saved)return {}
    const state=JSON.parse(saved)
    if(state.reason)state.reason.selected=new Set<string>(state.reason.selected)
    return state
  }catch{return {}}
}
let watchers:AbortController|undefined

export function mountReview(main:HTMLElement,screen:ReviewScreen|undefined,reload:()=>void){
  watchers?.abort()
  const view=main.querySelector<HTMLElement>('[data-review]')
  if(!view||!screen)return
  watchers=new AbortController()
  const {signal}=watchers
  const {address,discussion:d}=screen
  const review=asReview(d)
  const key='mnea.comment:'+sessionProject()+'|'+address
  const input=loadInput(key)
  function preserve(){
    try{
      if(!input.pending&&!input.note?.text&&!input.reason?.text&&!input.reason?.selected.size)sessionStorage.removeItem(key)
      else sessionStorage.setItem(key,JSON.stringify(input,(_,v)=>v instanceof Set?[...v]:v))
    }catch{ /* The tab can still finish the operation if browser storage is full. */ }
  }
  const labels=noteTargets(screen.changes||[])
  const note=view.querySelector<HTMLElement>('[data-compose]')!
  const comment=note.querySelector('textarea')!
  const reason=view.querySelector<HTMLElement>('[data-reason]')
  const reasonText=reason?.querySelector('textarea')
  const alert=view.querySelector<HTMLElement>('.review-refresh')!
  const error=view.querySelector<HTMLElement>('.review-error')!
  const controls=view.querySelectorAll<HTMLButtonElement>('[data-action],[data-show]')
  let stale=false,busy=false
  const disable=()=>controls.forEach(button=>button.disabled=busy||stale||!!input.pending)
  const problem=(text:string)=>{
    error.hidden=false
    error.textContent=text
    error.scrollIntoView({block:'nearest'})
  }
  const newer=(message:string)=>{
    stale=true
    alert.hidden=false
    alert.querySelector('span')!.textContent=message
    disable()
  }
  const showNote=(focus=true)=>{
    if(!input.note){note.hidden=true;return}
    const {target,reply,text}=input.note
    const quoted=d.comments.find(c=>c.id===reply)
    note.querySelector('label')!.textContent=quoted?'Ответ на замечание «'+quoted.text+'»':
      target?'Комментарий · '+(labels.get(target)||target):'Комментарий к пакету'
    note.hidden=false
    comment.value=text
    if(focus)comment.focus()
  }
  const showReason=(focus=true)=>{
    if(!input.reason||!reason||!reasonText){if(reason)reason.hidden=true;return}
    const {action,text,selected}=input.reason
    const back=action==='return'
    const checks=reason.querySelectorAll<HTMLInputElement>('input')
    reason.hidden=false
    reason.querySelector('label')!.textContent=back?(checks.length?'Укажите причину или выберите замечание':'Причина возврата'):'Причина отказа (по желанию)'
    reason.querySelector<HTMLElement>('.return-options')!.hidden=!back
    reason.querySelector('button')!.textContent=back?'Вернуть пакет':'Отклонить пакет'
    checks.forEach(c=>c.checked=selected.has(c.value))
    reasonText.value=text
    if(focus)reasonText.focus()
  }
  showNote(false);showReason(false)
  comment.oninput=()=>{if(input.note)input.note.text=comment.value;preserve()}
  if(reason&&reasonText){
    reasonText.oninput=()=>{if(input.reason)input.reason.text=reasonText.value;preserve()}
    reason.onchange=()=>{
      if(input.reason)input.reason.selected=new Set([...reason.querySelectorAll<HTMLInputElement>('input:checked')].map(c=>c.value))
      preserve()
    }
  }
  function unknown(){
    problem('Не удалось узнать результат. Повторите тот же запрос.')
    const button=document.createElement('button')
    button.textContent='Проверить результат'
    button.onclick=()=>void send()
    error.append(button)
    disable()
  }
  async function send(body?:ActionBody){
    if(!view||busy||signal.aborted||body&&(stale||input.pending))return
    if(body)input.pending={key:crypto.randomUUID(),body,stamp:d.stamp}
    if(!input.pending)return
    const attempt=input.pending
    preserve()
    busy=true
    error.hidden=true
    disable()
    view.setAttribute('aria-busy','true')
    try{
      const result=await postV2<ActionReceipt>(address,attempt.body,attempt.stamp,attempt.key)
      delete input.pending
      if(attempt.body.op==='comment'&&attempt.body.text===input.note?.text.trim())delete input.note
      if(['return','reject'].includes(attempt.body.op))delete input.reason
      preserve()
      if(signal.aborted||!view.isConnected)return
      if(result.draft)location.hash='#edit?draft='+encodeURIComponent(result.draft)
      else {stale=true;reload()}
    }catch(e){
      if(signal.aborted)return
      if(!(e instanceof ServerError)||e.code==='INVALID_RESPONSE'){unknown();return}
      delete input.pending
      preserve()
      if(e.code==='SESSION_EXPIRED'){
        newer('Сеанс завершён. Откройте проект или ссылку заново.')
        alert.querySelector('button')!.hidden=true
      }else if(['STAMP_CHANGED','CLOSED','INVALID_TRANSITION','STALE_BASE','SOURCE_CHANGED'].includes(e.code)){
        newer('Состояние изменилось. Проверьте новый результат.')
        alert.scrollIntoView({block:'nearest'})
      }else{
        problem(e.code==='REASON_REQUIRED'?'Укажите причину или выберите открытое замечание.':
          e.code==='BUSY'?'Проект занят. Повторите действие через несколько секунд.':
          e.code==='INVALID_TARGET'?'Проверьте, что выбранное замечание ещё открыто.':'Не удалось сохранить. Проверьте данные и повторите действие.')
      }
    }finally{
      busy=false;disable();view.removeAttribute('aria-busy')
    }
  }

  view.addEventListener('click',e=>{
    const button=e.target instanceof Element?e.target.closest('button'):null
    if(!button)return
    const b=button.dataset
    if(b.refresh!==undefined){reload();return}
    if(b.thread){
      const note=[...view.querySelectorAll<HTMLElement>('[data-note]')].find(el=>el.dataset.note===b.thread&&!el.closest('.previous-notes'))
      note?.focus()
      return
    }
    if(b.target!==undefined||b.reply){
      const replyTo=d.comments.find(c=>c.id===b.reply)
      input.note={target:replyTo?.target||b.target||undefined,reply:b.reply,text:input.note?.text||''}
      preserve();showNote()
      return
    }
    if(b.show){
      input.reason={action:b.show,text:input.reason?.text||'',selected:new Set()}
      preserve();showReason()
      return
    }
    if(b.cancel!==undefined){
      if(note.contains(button)){delete input.note;showNote()}
      else {delete input.reason;showReason()}
      preserve()
      return
    }
    if(!b.action||busy||stale||input.pending)return
    if(b.action==='confirm'&&input.reason){
      const {action,text,selected}=input.reason
      const selectedNow=action==='return'?[...selected].filter(id=>d.comments.some(c=>c.id===id&&!c.resolved)):[]
      if(action==='return'&&!text.trim()&&!selectedNow.length){problem('Укажите причину или выберите открытое замечание.');reasonText?.focus();return}
      void send({op:action,reason:text.trim()||undefined,comments:selectedNow.length?selectedNow:undefined})
    }else if(b.action==='comment'&&input.note){
      const {text,target,reply}=input.note
      if(!text.trim()){comment.focus();return}
      void send({op:'comment',target:reply?undefined:target,reply_to:reply,text:text.trim()})
    }else if(b.action==='resolve')void send({op:'resolve',comment:b.id})
    else if(b.action==='accept'||b.action==='take')void send({op:b.action})
  },{signal})

  if(input.pending)unknown()
  if(review&&!allow(d,'comment'))return
  // The polling result is a notification, never the stamp used by send().
  let updating=false
  const poll=async()=>{
    if(busy||stale||updating||signal.aborted||document.hidden)return
    updating=true
    try{
      const latest=await updatesV2<Discussion>(address,d.stamp,signal)
      if(latest&&!busy&&!signal.aborted&&latest.stamp!==d.stamp){
        const newNotes=latest.comments.filter(n=>!d.comments.some(c=>c.id===n.id))
        newer(newNotes.length?'Есть новые комментарии · '+newNotes.length:'Появились изменения. Сверьте результат.')
      }
    }catch(e){
      if(signal.aborted)return
      if(e instanceof ServerError&&e.code==='SESSION_EXPIRED'){
        newer('Сеанс завершён. Откройте проект или ссылку заново.')
        alert.querySelector('button')!.hidden=true
      }else newer('Нет связи с проектом. Перед решением обновите сравнение.')
    }finally{updating=false}
  }
  const timer=setInterval(poll,1800)
  document.addEventListener('visibilitychange',poll,{signal})
  signal.addEventListener('abort',()=>clearInterval(timer),{once:true})
}
