import './base.css'
import './ui.css'
import './diagrams.css'
import {mountGraphic} from './graphics'
import {mountMockup} from './mockup'
import {context,details} from './architecture'
import {attachment,download} from './attachments'
import type {Asset} from './model'
import {query,ServerError,owner,restricted,startSession,launchRequested,type Status} from './api'
import {Snapshot,type Hit,type Items,type Term} from './model'
import {html,icon,validId,idGroup,Route,sections,tabs,row,empty,type Markup,type Icon} from './ui'
import {documentPage,related,addTermLinks} from './docs'
import {timeline,differences,proposed} from './history'
import {mountComparison} from './comparison'
import {editorControls,editorPage,mountEditor} from './editor'
import {changeTabs,reviewPage,reviewList,mountReview,type ReviewScreen} from './review'
import {hitLink,highlight} from './passage'

interface Screen {body:Markup; discussion?:ReviewScreen; source?:string; terms?:Term[]; file?:{asset:Asset;name:string}}
const main=document.querySelector('main')!
const side=document.createElement('aside')
const notice=document.createElement('div')
notice.id='notice'
notice.hidden=true
notice.setAttribute('role','status')
side.innerHTML=html`<a class="logo" href="#BRD" aria-label="Mnea">Mnea</a>
  <button class="menu" aria-label="Открыть меню" aria-expanded="false">${icon('menu')}</button>
  <form role="search"><label>${icon('search')}<input type="search" placeholder="Поиск" aria-label="Поиск" autocomplete="off"></label></form>
  <nav aria-label="Документация"></nav>`.value
main.before(side)
main.after(notice)
const input=side.querySelector('input')!
const menu=side.querySelector('button')!
const nav=side.querySelector('nav')!

function selected(r:Route){
  if(['diff','proposal','review','reviews','drafts','edit'].includes(r.path))return 'history'
  if(r.path==='BR'||idGroup(r.path)==='BR')return 'BRD'
  return idGroup(r.path)
}
function navigation(r:Route,current:Status){
  if(restricted())return
  const changes=owner()?'#reviews':r.link(current.proposal?'proposal':'history',{at:undefined})
  nav.innerHTML=html`${Object.entries(sections).map(([id,label])=>html`<a href="${id==='history'?changes:r.section(id)}" aria-current="${id===selected(r)?'page':'false'}">
    ${icon(id as Icon)}${label}${id==='QST'&&!r.get('at')&&!r.get('preview')&&current.open_questions>0&&html`<span>${current.open_questions}</span>`}</a>`)}`.value
  const logo=side.querySelector('a')!
  logo.href=r.link('BRD')
}
function header(r:Route){
  const group=selected(r)
  const label=sections[group]
  const isDoc=validId(r.path)
  const at=r.get('at')
  const review=r.get('review')||restricted()
  const reviewing=review&&review!=='true'
  const reviewLink=reviewing?html`<a class="pin" href="#review?v=${encodeURIComponent(review)}">${icon('back')} К предложению</a>`:undefined
  if(restricted())return isDoc?html`<div class="toolbar">${reviewLink}</div>`:html``
  const back=r.path==='diff'?r.link('history',{ref:r.get('ref')}):r.path==='history'&&r.get('ref')?r.link(r.get('ref')!):undefined
  return html`<div class="toolbar">
    <div class="crumbs">${back&&html`<a href="${back}">${icon('back')} ${r.path==='diff'?'История':'К документу'}</a>`}
    ${reviewLink}${!reviewing&&(r.get('preview')||r.get('review'))&&html`<a class="pin" href="#proposal">${icon('back')}${r.get('preview')?'Предложенная версия':'К предложению'}</a>`}
    ${isDoc&&r.path!=='BRD'&&html`<a href="${r.section(group)}">${label}</a> ${icon('next')} ${r.path}`}
    ${r.path==='BRD'&&'Описание проекта'}
    ${at&&html`<a class="pin" href="${r.change({at:undefined,cursor:undefined,field:undefined,pos:undefined})}" title="Открыть текущую редакцию">Закреплённая редакция ${icon('close')}</a>`}</div>
    ${owner()&&editorControls(r)}
    ${isDoc&&!r.get('preview')&&!r.get('version')&&!r.get('plan')&&html`<a class="history" href="${r.link('history',{ref:r.path,at:undefined})}">${icon('clock')} История</a>`}
  </div>`
}
async function results(page:Snapshot,r:Route){
  const isSearch=r.path==='search'
  const q=r.get('q')
  const type=isSearch?r.get('type'):r.path
  const state=r.get('state')
  const found=await page.read<Items<Hit>>('find',q?[q]:[],{type,state,cursor:r.get('cursor')})
  const more=found.next_cursor
  const title=isSearch?'Поиск':sections[idGroup(r.path)]
  return html`<h1>${title}</h1>
    ${isSearch&&html`<div class="filters"><label>Раздел
      <select id="filter">
        <option value="">Все</option>
        ${Object.entries(sections).filter(([s])=>s!=='history').map(([s,title])=>html`<option value="${s}" ${s===type?'selected':''}>${title}</option>`)}
        <option value="BR" ${type==='BR'?'selected':''}>Бизнес-требования</option>
      </select></label></div>`}
    ${r.path==='QST'&&tabs([['open','Открытые'],['resolved','Решённые'],['withdrawn','Снятые'],['','Все']].map(([s,name])=>({name,url:r.change({state:s,cursor:undefined}),selected:s===(state||'')})))}
    ${!found.items.length&&empty(isSearch?'Совпадений нет. Попробуйте другие слова.':state==='open'?'Нет открытых вопросов.':'В этом разделе пока нет материалов.')}
    <div class="rows">${found.items.map(item=>row(hitLink(r,item,page.revision),item.title,item.id,isSearch?item.snippet:undefined,undefined,item.kind))}</div>
    ${more&&row(r.change({at:page.preview||page.version||page.plan?undefined:page.revision,cursor:more}),'Следующая страница')}`
}

async function render(page:Snapshot,r:Route,status:Status):Promise<Screen>{
  if(r.path==='review'&&(owner()||restricted())){
    const discussion=await reviewPage(page,r)
    return {body:discussion.body,discussion}
  }
  if(restricted()&&!validId(r.path))throw new ServerError('FORBIDDEN')
  if(owner()&&(r.path==='edit'||r.path==='drafts')){
    return {body:html`${r.path==='drafts'&&changeTabs('drafts')}${await editorPage(page,r)}`}
  }
  if(owner()&&r.path==='reviews')return {body:await reviewList(page,r)}
  if(r.path==='proposal')return {body:await proposed(page,r,status.proposal)}
  if(r.path==='ARCH')return {body:await context(page,r)}
  if(r.path==='history')return {body:await timeline(page,r)}
  if(r.path==='diff'){
    let discussion:ReviewScreen|undefined
    const body=await differences(page,r,undefined,d=>discussion=d)
    return {body,discussion}
  }
  if(r.path==='search'||(r.path!=='BRD'&&Object.hasOwn(sections,r.path)))return {body:await results(page,r)}
  if(!validId(r.path))return {body:html`<h1>Нет такой страницы</h1>${row(r.link('BRD'),'О проекте')}`}
  try {
    const {entry,graph,body}=await documentPage(page,r)
    const diagram=!restricted()&&entry.record.id.startsWith('ARCH-')?await details(page,r,entry.record):undefined
    const attached=entry.record.file?await attachment(page,entry.record,r):undefined
    return {body:html`${body}${diagram}${attached?.block}${await related(entry.record,graph,r,page)}`,source:entry.record.body,terms:entry.terms,file:attached?.file}
  } catch(error) {
    if(error instanceof ServerError && error.code==='NOT_FOUND'){
      return {body:html`<h1>Документ недоступен</h1><p>В этой редакции нет записи ${r.path}.</p>
        ${row(r.link('history',{ref:r.path,at:undefined}),'Посмотреть историю')}`}
    }
    throw error
  }
}

let etag:string|undefined
let request:AbortController|undefined
let timer=0
let shown=''
let pending=true
const positions=new Map<string,number>()
history.scrollRestoration='manual'
window.addEventListener('scroll',()=>{if(shown)positions.set(shown,window.scrollY)},{passive:true})

async function refresh(){
  if(document.hidden||request)return
  const controller=new AbortController()
  const signal=controller.signal
  request=controller
  const r=new Route()
  const key=location.href
  const pinned=r.get('at')
  const interactive=r.path==='review'||r.path==='edit'||r.path==='diff'&&owner()
  if(interactive&&!pending){request=undefined;return}
  let repeat=!interactive&&!r.get('version')&&!r.get('plan')&&!restricted()&&(!pinned||r.path==='proposal'||!!r.get('preview'))
  const reviewing=selected(r)==='history'||!!r.get('preview')
  const busy=window.setTimeout(()=>{
    if(!shown||pending)main.setAttribute('aria-busy','true')
    if(reviewing&&pending&&shown!==key&&!signal.aborted)main.innerHTML=html`<div class="page">${empty('Открываем изменения…')}</div>`.value
  },260)
  try {
    const status=restricted()?{revision:r.get('base')||pinned||'',data:{root:'',open_questions:0} as Status,etag:undefined}:
      await query<Status>('status',[],{},signal,pending?undefined:etag)
    if(!status){
      notice.hidden=true
      return
    }
    if(signal.aborted||key!==location.href)return
    const preview=r.get('preview')==='true'
    if(preview && (pinned||status.data.proposal?.state!=='pending')){
      location.replace('#proposal')
      return
    }
    const snap=new Snapshot(pinned||r.get('base')||status.revision,signal,preview,r.get('version'),r.get('plan'))
    const screen=await render(snap,r,status.data)
    if(key!==location.href||signal.aborted)return
    const article=document.createElement('div')
    article.className='page'
    article.innerHTML=html`${header(r)}<div class="content">${screen.body}</div>`.value
    const content=article.querySelector<HTMLElement>('.content')!
    if(screen.terms?.length)addTermLinks(content,screen.terms,r)
    const sourceAsset=screen.file?.asset
    const match=highlight(content,r,screen.source,sourceAsset?.encoding==='utf8'?sourceAsset.content:undefined)
    const scroll=shown===key?window.scrollY:positions.get(key)||0
    navigation(r,status.data)
    if(shown===key&&!article.querySelector('.comparison')){
      const previous=main.querySelectorAll('details')
      article.querySelectorAll('details').forEach((detail,index)=>{
        const old=previous[index]
        if(old?.open&&old.querySelector('summary')?.textContent===detail.querySelector('summary')?.textContent)detail.open=true
      })
    }
    tip.hidden=true
    main.replaceChildren(article)
    mountEditor(main)
    mountComparison(main)
    mountReview(main,screen.discussion,go)
    mountGraphic(main,key)
    if(screen.file){
      const {asset,name}=screen.file
      mountMockup(main,asset)
      main.querySelector<HTMLButtonElement>('#download')!.onclick=()=>download(asset,name)
    }
    main.setAttribute('aria-busy','false')
    document.title=(main.querySelector('h1')?.textContent||'Документация')+' · Mnea'
    etag=status.etag
    const jump=match&&shown!==key
    shown=key
    pending=false
    notice.hidden=true
    if(jump) {
      match.tabIndex=-1
      match.focus({preventScroll:true})
      match.scrollIntoView({block:'center',behavior:'instant'})
    } else window.scrollTo(0,scroll)
  } catch(error) {
    if(!signal.aborted) {
      repeat=true
      if(error instanceof ServerError&&(error.status===401||error.code==='SESSION_EXPIRED')){
        sessionUnavailable()
        repeat=false
        return
      }
      if(error instanceof ServerError&&(error.code==='FORBIDDEN'||restricted()||interactive)){
        main.innerHTML=html`<div class="page">${empty(error.code==='FORBIDDEN'?'По этой ссылке материал недоступен.':'Не удалось открыть материал. Проверьте адрес или обновите страницу.')}
          ${restricted()?row('#review?v='+encodeURIComponent(restricted()!),'К предложению'):row('#BRD','О проекте')}</div>`.value
        main.setAttribute('aria-busy','false')
        repeat=false
        return
      }
      if(error instanceof ServerError&&error.code==='REVIEW_CLOSED'){

        main.innerHTML=html`<div class="page">${empty('Ссылка больше не действует. Запросите новую в чате.')}</div>`.value
        main.setAttribute('aria-busy','false')
        notice.hidden=true
        repeat=false
        return
      }
      notice.textContent=error instanceof ServerError?'Не удалось открыть материал. Проверьте адрес.':'Нет связи с проектом. Проверьте, открыт ли просмотр документации.'
      if(reviewing){
        etag=undefined
        notice.hidden=true
        main.innerHTML=html`<div class="page"><p role="alert">${notice.textContent}</p></div>`.value
        main.setAttribute('aria-busy','false')
        return
      }
      notice.hidden=false
      if(!shown) {
        main.innerHTML=html`<div class="page">${row('#BRD','О проекте')}</div>`.value
        main.setAttribute('aria-busy','false')
      }
    }
  } finally {
    clearTimeout(busy)
    if(request===controller){
      request=undefined
      if(repeat)timer=window.setTimeout(refresh,1000)
    }
  }
}
function resume(){
  clearTimeout(timer)
  request?.abort()
  request=undefined
  void refresh()
}
function toggleMenu(open:boolean){
  side.classList.toggle('open',open)
  menu.setAttribute('aria-expanded',String(open))
  menu.setAttribute('aria-label',open?'Закрыть меню':'Открыть меню')
  menu.innerHTML=icon(open?'close':'menu').value
}
function go(){
  toggleMenu(false)
  pending=true
  input.value=new Route().get('q')||''
  resume()
}
side.querySelector('form')!.onsubmit=e=>{
  e.preventDefault()
  const r=new Route()
  location.hash=r.link('search',{q:input.value.trim(),type:r.path==='search'?r.get('type'):undefined})
  input.blur()
}
main.addEventListener('change',e=>{

  if(e.target instanceof HTMLSelectElement&&e.target.id==='filter'){
    location.hash=new Route().change({type:e.target.value,cursor:undefined})
  }
})

menu.onclick=()=>toggleMenu(!side.classList.contains('open'))
side.addEventListener('click',e=>{if(e.target instanceof Element&&e.target.closest('a'))toggleMenu(false)})
const tip=document.createElement('div')
tip.className='term-tip'
tip.hidden=true
tip.setAttribute('role','tooltip')
document.body.append(tip)
function showDefinition(event:Event){
  if(!(event.target instanceof HTMLElement)||!event.target.dataset.definition)return
  tip.textContent=event.target.dataset.definition
  tip.hidden=false
  const pos=event.target.getBoundingClientRect()
  tip.style.left=Math.max(8,Math.min(pos.left,innerWidth-tip.offsetWidth-8))+'px'
  tip.style.top=Math.max(8,pos.bottom+tip.offsetHeight+10<innerHeight?pos.bottom+8:pos.top-tip.offsetHeight-8)+'px'
}
for(const name of ['mouseover','focusin'])main.addEventListener(name,showDefinition)
for(const name of ['mouseout','focusout','hashchange','scroll','resize'])window.addEventListener(name,()=>tip.hidden=true)
document.addEventListener('keydown',e=>{
  if(e.key==='Escape'){toggleMenu(false);tip.hidden=true}
  if(e.key==='/'&&!restricted()&&!(e.target instanceof HTMLElement&&e.target.closest('input,textarea,select,[contenteditable]'))&&!e.ctrlKey&&!e.metaKey&&!e.altKey){e.preventDefault();input.focus()}
})
matchMedia('(max-width: 1079px)').addEventListener('change',()=>{
  if(selected(new Route())==='ARCH'){pending=true;resume()}
})
function sessionUnavailable(){
  side.hidden=true
  document.body.classList.add('review-only')
  main.setAttribute('aria-busy','false')
  main.innerHTML=html`<div class="page"><h1>Ссылка больше не действует</h1>
    <p>Откройте рабочую область заново или попросите в чате новую ссылку на эту версию.</p></div>`.value
  notice.hidden=true
}

async function begin(){
  try {await startSession()}
  catch {sessionUnavailable();return}
  if(restricted()){
    side.hidden=true
    document.body.classList.add('review-only')
  }
  window.addEventListener('hashchange',()=>launchRequested()?location.reload():go())
  document.addEventListener('visibilitychange',resume)
  window.addEventListener('online',resume)
  go()
}
void begin()
