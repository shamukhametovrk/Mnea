import './editor.css'
import {getV2,postV2,getV2Blob,query,ServerError,type Status} from './api'
import {Snapshot,type Asset,type Doc,type Hit,type Items} from './model'
import {html,icon,validId,idGroup,kindBadge,Route,empty,type Markup} from './ui'
import {comparison,mountComparison} from './comparison'
import {context,details} from './architecture'
import {mountGraphic} from './graphics'
import {attachment,download} from './attachments'
import {markdown} from './docs'
import {createCard,fieldNames,hasEdit,invalidField,label,loadCard,refs,serialize,setField,types,uniqueName,
  type Card,type Draft,type Operation,type Plan} from './editor-model'
import {actionLabel,badge,button,choices,fields,input,picker,readOnly} from './editor-fields'

type Summary=Partial<Draft>&{draft:string;title?:string}
type Source={stamp:string; state:string; comments?:{text:string}[]}
type Failure={code:string;field?:string;id?:string;index?:number;message?:string}
const msg:Record<string,string>={
  BROKEN_REF:'Проверьте ссылки. Указанного материала или шага нет в пакете.',
  NO_CHANGES:'В пакете нет изменений. Измените материал и проверьте снова.',
  INVALID_RECORD:'Проверьте обязательные поля и связи.',
  INVALID_ASSET:'Проверьте файл, его формат и имя.',
  TOO_LARGE:'Файл слишком большой. Выберите другой файл.',
  STAMP_CHANGED:'В другой вкладке появились изменения. Сверьте их перед сохранением.',
  DRAFT_CHANGED:'Уже существует другое сохранение черновика. Сверьте оба варианта.',
  STALE_BASE:'Действующая документация изменилась. Сверьте изменения.',
  SOURCE_CHANGED:'Исходное предложение изменилось. Сверьте его с вашей правкой.',
  REVIEW_REQUIRED:'Эта правка относится к предложению. Проверьте результат рассмотрения.',
  CLOSED:'Рассмотрение завершено. Этот черновик нельзя опубликовать.',
  INVALID_TRANSITION:'Вариант больше нельзя заменить. Проверьте исходный вариант.',
  PLAN_EXPIRED:'Проверка устарела. Вернитесь к правке и проверьте ещё раз.',
  AMBIGUOUS_TARGET:'Номер новой записи занял другой материал. Сверьте адресатов и заново выберите связь.',
  SESSION_EXPIRED:'Сеанс завершён. Откройте рабочую область заново.',
  BUSY:'Проект занят. Повторите действие через несколько секунд.',
  NOT_FOUND:'Материал или черновик недоступен. Откройте список заново.'
}
const encode=encodeURIComponent
const draftURL=(id:string)=>'/drafts/'+encode(id)
const reviewURL=(id:string)=>'/reviews/'+encode(id)
const draftLink=(id:string)=>'#edit?draft='+encode(id)
const errorText=(e:unknown)=>e instanceof ServerError?msg[e.code]||'Не удалось выполнить действие. Проверьте данные.':'Нет связи с проектом. Повторите действие.'
const isConflict=(e:unknown)=>e instanceof ServerError&&['STALE_BASE','DRAFT_CHANGED','STAMP_CHANGED','SOURCE_CHANGED','CLOSED','INVALID_TRANSITION'].includes(e.code)

export function editorControls(r:Route):Markup{
  if(r.get('at')||r.get('version')||r.get('plan')||r.get('preview'))return html``
  if(r.path==='edit')return html`<a class="ed-nav" href="#drafts">${icon('back')} Черновики</a>`
  if(r.path==='BRD')return html`<div class="ed-nav"><a href="#edit?id=BRD">Редактировать</a><a href="#edit?type=BR">Добавить бизнес-требование</a></div>`
  if(validId(r.path))return html`<a class="ed-nav" href="#edit?id=${r.path}">Редактировать</a>`
  if(Object.hasOwn(types,r.path))return html`<a class="ed-nav" href="#edit?type=${r.path}">Создать</a>`
  return html``
}
function draftTitle(item:Summary){
  const op=item.changes?.[0]
  return item.title||op?.set?.title||op?.set?.question||op?.title||item.reason||op?.id||'Без названия'
}
async function drafts(page:Snapshot){
  const data=await getV2<Items<Summary>>('/drafts',page.signal)
  return html`<div class="ed-bar"><h1>Черновики</h1><a class="ed-new" href="#edit">Создать</a></div>
    ${!data.items?.length&&empty('Нет сохранённых черновиков.')}
    <div class="rows">${data.items?.map(d=>html`<a class="row" href="${draftLink(d.draft)}">
      <span><strong>${draftTitle(d)}</strong>${d.source_version&&html`<small class="snippet">Правка предложения</small>`}</span>
      ${icon('next')}</a>`)}</div>`
}

let queued:Editor|undefined
let current:Editor|undefined

export async function editorPage(page:Snapshot,r:Route):Promise<Markup>{
  if(r.path==='drafts')return drafts(page)
  const ed=new Editor(page)
  try{
    const id=r.get('id'),type=r.get('type'),restore=r.get('restore'),from=r.get('from'),key=r.get('draft')
    if(key){
      const draft=await getV2<Draft>(draftURL(key),page.signal)
      await ed.load(draft)
    }else if(restore&&validId(restore)&&from){
      ed.cards.push(await loadCard(page,operation(restore,from)))
    }else if(id&&validId(id)){
      ed.cards.push(await loadCard(page,operation(id)))
    }else if(type&&Object.hasOwn(types,type)){
      ed.cards.push(createCard(type))
    }
    if(!page.signal.aborted)queued=ed
    return html`<section class="editor" data-editor></section>`
  }catch(e){
    return html`<h1>Редактор</h1><p role="alert">${errorText(e)}</p><a href="#drafts">К черновикам</a>`
  }
}
function operation(id:string,from?:string):Operation{
  const action=from?'restore':'update'
  return idGroup(id)==='BR'?{op:'section',id,action,from}:{op:action,id,from}
}
export function mountEditor(main:HTMLElement){
  current?.dispose()
  const root=main.querySelector<HTMLElement>('[data-editor]')
  current=root?queued:undefined
  queued=undefined
  if(root)current?.mount(root)
}
class Editor{
  root!:HTMLElement
  draft?:Draft
  cards:Card[]=[]
  titleMap=new Map<string,string>()
  reason=''
  active=0
  dirty=0
  saved=0
  saving?:Promise<void>
  busy=false
  timer=0
  plan?:Plan
  head:string
  picker=''
  searchGeneration=0
  source?:Source
  blocked=false
  closed=false
  private disposed=false
  private events=new AbortController()
  private retry?:()=>Promise<void>
  private retryWrite?:()=>Promise<void>
  constructor(public page:Snapshot){this.head=page.revision}
  get card(){return this.cards[this.active]}
  get url(){return draftURL(this.draft!.draft)}
  get pendingFiles(){return this.cards.filter(c=>c.action!=='delete'&&c.assetDirty&&c.asset)}
  get unsaved(){return this.dirty!==this.saved||!!this.retryWrite||!!this.pendingFiles.length}
  title=(id:string)=>{
    const card=this.cards.find(c=>c.doc.id===id)
    return card?label(card.doc):this.titleMap.get(id)||id
  }
  async load(draft:Draft){
    this.page=new Snapshot(draft.base,this.page.signal)
    this.draft=draft
    this.reason=draft.reason||''
    this.cards=await Promise.all(draft.changes.map(op=>loadCard(this.page,op)))
    if(draft.source_version)this.source=await getV2<Source>(reviewURL(draft.source_version),this.page.signal)
    this.active=Math.min(this.active,Math.max(0,this.cards.length-1))
    this.dirty=this.saved=0
    this.plan=undefined
    this.blocked=false
    this.closed=!!this.source&&this.source.state!=='returned'
    for(const card of this.cards)for(const n of card.graph?.nodes||[])this.titleMap.set(n.id,n.title)
    const neighbors=this.cards.map(c=>c.op.after).filter((id):id is string=>!!id&&validId(id))
    if(neighbors.length){
      const sections=await this.page.all('BR')
      for(const d of sections)this.titleMap.set(d.id,label(d))
    }
  }
  mount(root:HTMLElement){
    this.root=root
    for(const c of this.cards)for(const n of c.graph?.nodes||[])this.titleMap.set(n.id,n.title)
    this.draw()
    if(this.card?.action==='restore'&&!this.draft)this.changed()
    root.onclick=e=>{
      const b=(e.target as Element).closest<HTMLButtonElement>('[data-ed]')
      if(!b||this.busy)return
      e.preventDefault()
      void this.act(b.dataset.ed!,b.dataset.arg||'').catch(e=>this.showError(e))
    }
    root.oninput=e=>this.onInput(e.target as HTMLInputElement)
    root.onchange=e=>this.onChange(e.target as HTMLInputElement)
    const signal=this.events.signal
    window.addEventListener('hashchange',e=>{
      // History navigation bypasses anchor handlers. Keep the form mounted if
      // unsent text cannot be saved automatically during a conflict.
      if(!(this.unsaved||this.retry)||!this.root.isConnected)return
      if(!window.confirm('Уйти из редактора? Несохранённый ввод будет потерян.')){
        history.replaceState(history.state,'',e.oldURL)
        e.stopImmediatePropagation()
      }else{
        this.blocked=true
      }
    },{signal,capture:true})
    window.addEventListener('beforeunload',e=>{
      if(this.unsaved||this.busy||this.retry){e.preventDefault();e.returnValue=true}
    },{signal})
    document.addEventListener('click',e=>{
      const link=(e.target as Element).closest<HTMLAnchorElement>('a[href^="#"]')
      if(!link||(!this.unsaved&&!this.busy)||e.ctrlKey||e.metaKey)return
      if(this.blocked&&!this.busy)return
      e.preventDefault()
      e.stopImmediatePropagation()
      if(!this.busy)void this.run(async()=>{await this.flush();location.hash=link.hash}).catch(e=>this.showError(e))
    },{signal,capture:true})
    document.addEventListener('visibilitychange',()=>{if(document.hidden&&!this.busy&&this.unsaved)this.autoSave()},{signal})
    let pending=false
    const timer=window.setInterval(async()=>{
      if(this.disposed||pending||document.hidden||this.busy||this.closed||this.blocked||this.head!==this.page.revision)return
      pending=true
      try{
        const state=await query<Status>('status',[],{},signal)
        if(!state||signal.aborted||this.busy||this.blocked)return
        if(state.revision!==this.page.revision){
          this.head=state.revision
          this.message(html`Документация изменилась. ${button('sync','Сверить изменения')}`)
        }
      }catch{/* Keep the editor usable offline. The next write reports connectivity errors. */}
      finally{pending=false}
    },2500)
    signal.addEventListener('abort',()=>clearInterval(timer),{once:true})
  }
  dispose(){
    this.disposed=true
    this.events.abort()
    clearTimeout(this.timer)
    if(this.unsaved&&!this.busy&&!this.blocked)this.autoSave()
  }
  get editorTitle(){
    const card=this.card
    if(!card)return 'Новый пакет'
    const act=card.action
    const type=card.type==='BRD'?'О проекте':types[card.type]
    return act==='create'?type:label(card.original||card.doc)
  }
  draw(){
    if(this.disposed)return
    const c=this.card,source=this.draft?.source_version
    const title=this.editorTitle
    document.title=title+' · Mnea'
    this.picker=''
    this.root.innerHTML=html`
      <div class="ed-bar">
        <div class="ed-tools">${c&&badge(c)}<small>${c&&actionLabel[c.action]}</small>
          ${source&&html`<a href="#review?v=${source}">Исходное предложение</a>`}</div>
        <span class="ed-status" role="status"></span>
      </div>
      <h1>${title}</h1>
      ${this.cards.length>1&&html`<nav class="ed-tabs" aria-label="Материалы пакета">
        ${this.cards.map((item,i)=>html`<button type="button" data-ed="tab" data-arg="${i}" aria-pressed="${String(i===this.active)}">${label(item.doc)}</button>`)}
      </nav>`}
      <div id="ed-error" role="alert" hidden></div>
      <div data-panel="sync" hidden></div>
      ${this.closed?html`<p>Исходный вариант уже закрыт. Здесь осталась ваша правка.</p>
        ${c&&readOnly(c.doc)}
        <div class="ed-tools">${button('copy','Создать независимую копию')}${button('discard','Отбросить')}</div>`:html`
      <fieldset class="ed-body">
        ${c?html`
        <div class="ed-tools ed-package">
          ${button('add','Добавить в пакет')}
          ${this.cards.length>1&&button('exclude','Исключить из пакета')}
          ${c.action==='update'&&c.type!=='BRD'&&button('delete','Удалить','','ed-danger')}
        </div>
        <div data-panel="pick" hidden></div>
        ${fields(c,this.cards,this.title)}
        ${input('reason',this.reason,'Причина изменения · необязательно',2)}
        `:html`${choices(true)}<div data-panel="pick" hidden></div>`}
      </fieldset>
      ${c&&html`<div class="ed-footer">
        ${button('check','Проверить изменения','','primary')}
        ${button('later','Отложить')}
        ${button('discard','Отбросить','','ed-danger')}
      </div>`}`}`.value
    this.status()
    if(!this.closed&&this.draft&&(this.draft.base!==this.head||this.source&&this.source.stamp!==this.draft.source_stamp)){
      this.message(html`Документация или предложение изменились. ${button('sync','Сверить изменения')}`)
    }
  }
  status(){
    const node=this.root.querySelector<HTMLElement>('.ed-status')
    if(node)node.textContent=this.saving?'Сохраняем…':this.unsaved?'Ввод не сохранён':this.draft?'Черновик сохранён':''
  }
  panel(name:string,content?:Markup){
    const panel=this.root.querySelector<HTMLElement>('[data-panel="'+name+'"]')!
    panel.hidden=!content
    panel.innerHTML=content?.value||''
    return panel
  }
  message(content?:Markup){
    const area=this.root.querySelector<HTMLElement>('#ed-error')
    if(!area)return
    area.hidden=!content
    area.innerHTML=content?.value||''
    if(content)area.scrollIntoView({block:'nearest'})
  }
  showError(e:unknown){
    if(this.disposed)return
    const server=e instanceof ServerError
    const issue=server?(e as {issues?:Failure[]}).issues?.[0]:undefined
    if(isConflict(e))this.blocked=true
    if(issue&&!this.plan){
      const index=issue.id?this.cards.findIndex(c=>c.doc.id===issue.id):issue.index
      if(index!==undefined&&index>=0&&this.cards[index]&&index!==this.active){this.active=index;this.draw()}
    }
    const field=issue?.field?.split('/').filter(Boolean).join('.')
    const known=field&&fieldNames[field.split('.')[0]]
    this.message(html`<span>${known&&known+'. '}${errorText(e)}</span>
      ${isConflict(e)&&button('sync','Сверить изменения')}
      ${(!server||e.code==='BUSY')&&button('retry','Повторить')}`)
    if(field)this.focus(field,true)
    this.status()
  }
  focus(path:string,invalid=false){
    const nodes=this.root.querySelectorAll<HTMLElement>('[data-path],[data-group],[data-ed="search"]')
    const candidates=Array.from(nodes)
    const exact=candidates.find(el=>[el.dataset.path,el.dataset.arg].includes(path))
    const node=exact||candidates.find(el=>el.dataset.group===path.split('.')[0])?.querySelector<HTMLElement>('input,textarea,button,select')
    if(invalid)node?.setAttribute('aria-invalid','true')
    node?.focus()
  }
  changed(){
    this.plan=undefined
    this.dirty++
    this.status()
    clearTimeout(this.timer)
    this.timer=window.setTimeout(()=>this.autoSave(),600)
  }
  autoSave(){
    if(!this.busy&&!this.blocked&&!this.retry&&!this.retryWrite)void this.flush().catch(e=>this.showError(e))
  }
  async run(work:()=>Promise<void>){
    if(this.busy)return
    this.busy=true
    const area=this.root.querySelector<HTMLFieldSetElement>('fieldset')
    if(area)area.disabled=true
    this.root.setAttribute('aria-busy','true')
    try{await work()}finally{
      this.busy=false
      if(area)area.disabled=false
      this.root.removeAttribute('aria-busy')
      this.status()
    }
  }
  private async stageFiles(){
    for(const card of this.pendingFiles){
      const source=card.asset!, text=source.content
      if(!text)throw new ServerError('INVALID_ASSET')
      const file=await postV2<{upload:string}>(this.url+'/files',new Blob([text]),this.draft!.stamp)
      // A later keystroke must keep the dirty flag until its own bytes are stored.
      if(card.asset===source&&source.content===text){
        card.op.asset_ref={upload:file.upload}
        card.assetDirty=false
      }
    }
  }
  async flush(force=false){
    clearTimeout(this.timer)
    if(this.saving)await this.saving
    if(this.retryWrite)await this.retryWrite()
    if(this.blocked)throw new ServerError('DRAFT_CHANGED')
    if(!this.unsaved&&(!force||this.draft))return
    const save=async()=>{
      do{
        const draft=this.draft
        if(draft){
          await this.stageFiles()
          if(this.pendingFiles.length)continue
        }
        const gen=this.dirty
        const url=draft?this.url:'/drafts'
        const changes=structuredClone(this.cards.map(serialize))
        const body={...(draft?{op:'save'}:{base:this.page.revision}),changes,reason:this.reason}
        const key=crypto.randomUUID()
        const attempt=async()=>{
          try{
            const result=await postV2<Draft>(url,body,draft?.stamp,key)
            this.draft={...draft,...result,base:result.base||this.page.revision,changes:result.changes||changes}
            this.saved=gen
            if(!draft&&!this.disposed&&new Route().path==='edit'){
              history.replaceState(history.state,'',draftLink(result.draft))
            }
            this.retryWrite=undefined
          }catch(e){
            this.retryWrite=e instanceof ServerError?undefined:attempt
            throw e
          }
        }
        await attempt()
      }while(this.unsaved)
    }
    this.saving=save()
    this.status()
    try{await this.saving}finally{this.saving=undefined;this.status()}
  }
  async upload(card:Card,blob:Blob,name:string){
    if(!blob.size)throw new ServerError('INVALID_ASSET')
    await this.flush(true)
    const uploaded=await postV2<{upload:string}>(this.url+'/files',blob,this.draft!.stamp,crypto.randomUUID())
    card.op.asset_ref={upload:uploaded.upload}
    card.doc.file=name
    delete card.doc.url
    card.assetDirty=false
    this.changed()
    await this.flush()
  }
  async readFile(card:Card){
    const ref=card.op.asset_ref
    if(card.asset)return card.asset
    if(ref?.upload)return getV2<Asset>(this.url+'/files/'+encode(ref.upload))
    if(ref?.item&&this.draft?.source_version){
      const id=this.draft.keys?.[ref.item]||ref.item
      const blob=await getV2Blob('/items/'+encode(id)+'/asset?version='+encode(this.draft.source_version))
      const bytes=new Uint8Array(await blob.arrayBuffer())
      try{
        const content=new TextDecoder('utf-8',{fatal:true}).decode(bytes)
        if(!content.includes('\0'))return {id,content,encoding:'utf8'} as Asset
      }catch{/* Non-text originals stay binary. */}
      let str=''
      for(let i=0;i<bytes.length;i+=8192)str+=String.fromCharCode(...bytes.subarray(i,i+8192))
      return {id,content:btoa(str),encoding:'base64'} as Asset
    }
    const page=card.op.from?new Snapshot(card.op.from,this.page.signal):this.page
    return page.read<Asset>('show',[card.doc.id],{asset:'true'})
  }
  async prepare(){
    await this.flush(true)
    if(!this.cards.some(c=>hasEdit(serialize(c))))throw new ServerError('NO_CHANGES')
    for(const [i,card] of this.cards.entries()){
      const path=invalidField(card)
      if(path){
        this.active=i
        this.draw()
        this.message(html`Заполните поле «${fieldNames[path.split('.')[0]]||path}».`)
        this.focus(path,true)
        return
      }
    }
    const plan=await postV2<Plan>(this.url,{op:'check'},this.draft!.stamp)
    this.plan=plan
    this.root.innerHTML=html`<h1>Проверка изменений</h1>
      <div id="ed-error" role="alert" hidden></div><div data-panel="sync" hidden></div>
      ${this.draft?.source_version&&html`<a href="#review?v=${this.draft.source_version}">Исходное предложение</a>`}
      ${this.reason&&html`<p>${this.reason}</p>`}
      ${comparison(plan,this.page.revision,undefined,new Route('#edit'),{plan:plan.plan})}
      <div class="ed-footer">
        ${button('publish','Сохранить','','primary')}
        ${button('back','Вернуться к правке')}
        ${button('review','Передать на рассмотрение')}
      </div>`.value
    mountComparison(this.root)
    window.scrollTo(0,0)
  }
  async decide(submit:boolean){
    const d=this.draft!,p=this.plan!
    if(!d||!p||this.unsaved||this.blocked)throw new ServerError('DRAFT_CHANGED')
    const source=d.source_version
    const path=source?reviewURL(source):submit?'/reviews':this.url
    const op=source?(submit?'replace':'publish-edit'):submit?'submit':'publish'
    const body={op,plan:p.plan,...(submit&&!source?{title:label(this.cards[0].doc).slice(0,160)}:{})}
    const stamp=source?d.source_stamp:submit?undefined:d.stamp
    const key=crypto.randomUUID()
    const outcome=async()=>{
      let result:{version?:string;revision?:string}
      try{
        result=await postV2(path,body,stamp,key)
        this.retry=undefined
      }catch(e){
        this.retry=e instanceof ServerError&&e.code!=='BUSY'?undefined:outcome
        if(this.retry)this.root.querySelectorAll<HTMLButtonElement>('.ed-footer button').forEach(el=>el.disabled=true)
        throw e
      }
      if(this.disposed)return
      if(submit){
        location.replace('#review?v='+encode(result.version||p.plan))
        return
      }
      const c=this.card, id=p.keys?.[c.doc.id]||p.assigned?.find(a=>a.as===c.op.as)?.id||c.doc.id
      const dest=c.action==='delete'?(c.type==='BR'?'BRD':c.type):validId(id)?id:'history'
      location.replace('#'+dest+'?saved=true')
    }
    await outcome()
  }
  async sync(){
    if(!this.draft)await this.flush(true)
    if(this.saving)await this.saving
    // Always inspect both versions before offering a new stamp or a new base.
    const status=await query<Status>('status',[],{},this.page.signal)
    const latest=await getV2<Draft>(this.url)
    const source=latest.source_version?await getV2<Source>(reviewURL(latest.source_version)):undefined
    const head=status!.revision
    const other=latest.stamp!==this.draft!.stamp
    const closed=source&&source.state!=='returned'
    const base=new Snapshot(head,this.page.signal)
    let missing=false
    const variants=await Promise.all(this.cards.map(async c=>{
      const otherOp=latest.changes.find(o=>o.id?o.id===c.doc.id:o.as===c.op.as)
      let next:Doc|undefined,there:Doc|undefined
      if(c.original){
        try{next=(await base.entries(c.doc.id))[0].record}
        catch(e){if(!(e instanceof ServerError)||e.code!=='NOT_FOUND')throw e}
        if(!next&&c.action!=='restore'||next&&c.action==='restore')missing=true
      }
      if(other&&otherOp)there=(await loadCard(new Snapshot(latest.base,this.page.signal),otherOp)).doc
      return html`<h3>${label(c.doc)}</h3>
        <div class="ed-conflict">
          ${c.original&&html`<div><b>Исходный текст</b>${readOnly(c.original)}</div>`}
          ${c.original&&html`<div><b>Действует сейчас</b>${next?readOnly(next):'Материал удалён'}</div>`}
          ${other&&html`<div><b>Другая вкладка</b>${there?readOnly(there):'Вне пакета'}</div>`}
          <div><b>Ваш ввод</b>${c.action==='delete'?'Удаление':readOnly(c.doc)}</div>
        </div>`
    }))
    this.message()
    this.blocked=true
    const panel=this.panel('sync',html`<h2>Сверьте изменения</h2>${variants}
      ${source&&html`<a href="#review?v=${latest.source_version}">Открыть исходную версию</a>
        ${source.comments?.map(c=>html`<p>${c.text}</p>`)}`}
      ${closed&&html`<p>Исходный вариант закрыт. Правку можно продолжить только в отдельной копии.</p>`}
      ${other&&html`<p>В другой вкладке сохранили этот черновик. Чтобы сохранить ваш ввод, создайте отдельную копию.</p>`}
      ${missing&&html`<p>Одна из записей уже удалена или восстановлена. Исключите её из пакета и проверьте связи.</p>`}
      <div class="ed-tools">
        ${closed||other?button('copy','Создать независимую копию'):!missing&&button('confirmSync','Перенести мои изменения')}
        ${button('latest','Открыть сохранённый черновик')}
      </div>`)
    this.synced={latest,head,source}
    panel.scrollIntoView({block:'start'})
  }
  private synced?:{latest:Draft;head:string;source?:Source}
  async useLatest(copy=false){
    const snapshot=this.synced||{latest:this.draft!,head:this.head,source:this.source}
    if(!window.confirm(copy?'Создать отдельную правку без связи с прежним решением?':'Открыть сохранённый вариант? Несохранённый ввод будет потерян.'))return
    const changes=this.cards.map(serialize)
    if(copy){
      const result=await postV2<Draft>(this.url,{op:'copy'},snapshot.latest.stamp)
      const newDraft=await getV2<Draft>(draftURL(result.draft))
      // Use the upload identifiers of the new draft, never an identifier from another draft.
      for(const [i,op] of changes.entries()){
        delete op.confirmed_targets
        const same=(o:Operation)=>o.id?o.id===op.id:o.as===op.as
        const file=newDraft.changes.find(same)?.asset_ref
        const otherFile=snapshot.latest.changes.find(same)?.asset_ref
        const card=this.cards[i]
        if(op.asset_ref&&file&&JSON.stringify(op.asset_ref)===JSON.stringify(otherFile)&&!card.assetDirty){
          op.asset_ref=file
        }else if(op.asset_ref||card.assetDirty){
          const asset=await this.readFile(card)
          const blob=new Blob([asset.encoding==='utf8'?asset.content:Uint8Array.from(atob(asset.content),v=>v.charCodeAt(0))])
          const data=await postV2<{upload:string}>(draftURL(result.draft)+'/files',blob,newDraft.stamp)
          op.asset_ref={upload:data.upload}
        }
      }
      if(this.unsaved||snapshot.latest.stamp!==this.draft?.stamp){
        await postV2(draftURL(result.draft),{op:'save',changes,reason:this.reason},newDraft.stamp)
      }
      for(const card of this.cards)card.assetDirty=false
      this.saved=this.dirty
      location.replace(draftLink(result.draft))
    }else{
      this.head=snapshot.head
      await this.load(snapshot.latest)
      this.draw()
    }
  }
  onInput(el:HTMLInputElement|HTMLTextAreaElement){
    if(el.matches('[data-pick]')){void this.search().catch(e=>this.showError(e));return}
    const path=el.dataset.path
    if(!path)return
    if(!this.blocked&&this.head===this.page.revision)this.message()
    el.removeAttribute('aria-invalid')
    if(path==='reason')this.reason=el.value
    else if(path==='sourceText'){
      this.card.asset!.content=el.value
      this.card.assetDirty=true
    }else{
      const multi=['preconditions','postconditions','aliases'].includes(path)||path.endsWith('.steps')
      const value=multi?el.value.split(/\r?\n/).filter(Boolean):path.endsWith('.protocol')&&!el.value?undefined:el.value
      setField(this.card.doc,path,value)
    }
    if(path==='body'){
      const outline=this.root.querySelector('select[data-mode="outline"]')!
      outline.innerHTML=html`<option value="">Оглавление</option>
        ${Array.from(el.value.matchAll(/^#{1,6}\s+(.+)$/gm),m=>html`<option value="${m.index}">${m[1]}</option>`)}`.value
      const preview=this.root.querySelector<HTMLElement>('[data-panel="markdown"]')!
      if(!preview.hidden)preview.innerHTML=markdown(el.value,new Route('#BRD')).value
    }
    if(path==='title'||path==='question'){
      const tab=this.root.querySelector<HTMLElement>('[data-ed="tab"][aria-pressed="true"]')
      if(tab)tab.textContent=el.value||'Без названия'
    }
    if(path.startsWith('main_flow.')&&path.endsWith('.action')){
      for(const option of this.root.querySelectorAll<HTMLOptionElement>('select[data-path^="alternatives."] option')){
        const i=this.card.doc.main_flow?.findIndex(s=>s.id===option.value)??-1
        if(i>=0)option.textContent=(i+1)+'. '+this.card.doc.main_flow![i].action
      }
    }
    this.changed()
  }
  onChange(el:HTMLInputElement){
    if(this.busy)return
    if(el.matches('[data-filter]')){void this.search().catch(e=>this.showError(e));return}
    if(el.matches('[data-upload]')){
      const file=el.files?.[0]
      if(!file)return
      void this.run(async()=>{
        const card=this.card
        await this.upload(card,file,file.name)
        card.asset=undefined
        this.draw()
      }).catch(e=>this.showError(e))
      return
    }
    const c=this.card
    if(el.dataset.mode==='outline'){
      if(!el.value)return
      const target=this.root.querySelector<HTMLTextAreaElement>('[data-path="body"]')!
      const pos=Number(el.value)
      target.focus()
      target.setSelectionRange(pos,pos)
      target.scrollTop=(target.value.slice(0,pos).split('\n').length-1)*parseFloat(getComputedStyle(target).lineHeight)
      el.value=''
      return
    }
    if(el.dataset.mode==='question'){
      c.questionState=el.value as Card['questionState']
      delete c.doc.resolved_by;delete c.doc.withdrawn_by
    }else if(el.dataset.mode==='source'){
      c.sourceMode=el.value==='url'?'url':'file'
      if(c.sourceMode==='url'){delete c.doc.file;delete c.op.asset_ref;c.asset=undefined;c.assetDirty=false}
      else delete c.doc.url
    }else if(el.dataset.path==='kind'){
      if(c.type==='ARCH'&&el.value!=='container'){delete c.doc.system;delete c.doc.technology}
    }else return
    this.changed()
    this.draw()
  }
  async search(){
    const input=this.root.querySelector<HTMLInputElement>('[data-pick]')!
    const target=this.root.querySelector<HTMLElement>('[data-found]')!
    const path=this.picker, seq=++this.searchGeneration
    const needle=input.value.trim()
    const type=path==='after'?'BR':this.root.querySelector<HTMLSelectElement>('[data-filter]')?.value??'ARCH'
    const items=await this.page.read<Items<Hit>>('find',needle?[needle]:[],{type:type||undefined,limit:'100'})
    if(seq!==this.searchGeneration||!target.isConnected)return
    const choices=new Map<string,Hit>()
    for(const card of this.cards){
      if(card.action==='delete'||type&&type!==card.type)continue
      if(path==='after'&&card.action==='create'&&this.cards.indexOf(card)>=this.active)continue
      const id=card.doc.id,title=label(card.doc)
      if(needle&&!title.toLowerCase().includes(needle.toLowerCase()))continue
      choices.set(id,{id,title,kind:card.doc.kind,reason:'local',snippet:''})
    }
    for(const hit of items.items){
      if(!this.cards.some(c=>c.doc.id===hit.id))choices.set(hit.id,hit)
    }
    const rows=[...choices.values()].filter(o=>{
      if(this.card?.doc.id===o.id)return false
      if(path==='system'&&o.kind&&o.kind!=='system')return false
      if(path==='related_to'&&this.card.doc.related_to?.includes(o.id))return false
      if(path==='existing'&&o.id==='BRD'&&this.cards.some(c=>c.type==='BR'))return false
      return true
    })
    for(const row of rows)this.titleMap.set(row.id,row.title)
    target.innerHTML=rows.length?html`${rows.map(o=>{
      const card=this.cards.find(c=>c.doc.id===o.id)
      return button('pick',html`${card?badge(card):kindBadge(o.id,o.kind)}<strong>${o.title}</strong>
        <small>${card?'В пакете':o.id}</small>`,o.id,'ed-result')
    })}`.value:empty('Совпадений нет.').value
  }
  async edit(id:string){
    const idx=this.cards.findIndex(c=>c.doc.id===id)
    if(idx>=0){this.active=idx;return}
    if(this.cards.some(c=>c.type==='BRD'&&idGroup(id)==='BR'||c.type==='BR'&&id==='BRD')){
      this.message(html`В одном пакете можно редактировать либо весь BRD, либо его отдельные разделы.`)
      return
    }
    const card=await loadCard(this.page,operation(id))
    for(const n of card.graph?.nodes||[])this.titleMap.set(n.id,n.title)
    this.cards.push(card)
    this.active=this.cards.length-1
    this.draw()
    this.changed()
  }
  async diagram(mode:string){
    const docs=new Map((await this.page.all('ARCH')).map(d=>[d.id,d]))
    for(const c of this.cards)if(c.type==='ARCH'){
      if(c.action==='delete')docs.delete(c.doc.id)
      else docs.set(c.doc.id,c.doc)
    }
    const selected=this.card.doc
    const system=selected.system||selected.id
    const page=new Snapshot(this.page.revision,this.page.signal)
    page.all=async()=>[...docs.values()]
    const route=new Route('#ARCH?system='+encode(system))
    const shown=mode==='context'?await context(page,route):docs.has(system)&&docs.get(system)?.kind==='system'
      ?await details(page,route,docs.get(system)!):empty('Выберите систему.')
    const panel=this.panel('diagram',shown)
    panel.querySelectorAll('a').forEach(a=>a.removeAttribute('href'))
    panel.querySelectorAll('h1,.actions,.tabs').forEach(a=>a.remove())
    if(!panel.textContent?.trim())panel.innerHTML=empty('Добавьте контейнеры в систему.').value
    mountGraphic(panel,'draft-'+mode+'-'+system)
  }
  async act(action:string,arg:string){
    const c=this.card
    if(action==='retry'){
      await this.run(this.retry||(()=>this.flush()))
      this.message()
      return
    }
    if(action==='tab'||action==='back'){
      if(action==='tab')this.active=Number(arg)
      this.plan=undefined
      this.draw()
      window.scrollTo(0,0)
      return
    }
    if(action==='add'||action==='search'){
      const title=arg==='existing'?'Изменить материал':arg==='after'?'После раздела':'Выбор связи'
      const panel=this.panel('pick',action==='add'?choices(true):picker(title,arg))
      panel.insertAdjacentHTML('beforeend',button('closePick','Закрыть').value)
      if(action==='search'){
        this.picker=arg
        panel.querySelector<HTMLInputElement>('input')!.focus()
        await this.search()
      }
      return
    }
    if(action==='closePick'){this.panel('pick');this.picker='';return}
    if(action==='create'){
      if(arg==='BR'&&this.cards.some(c=>c.type==='BRD')){
        this.message(html`Сначала завершите изменение всего BRD.`)
        return
      }
      this.cards.push(createCard(arg))
      this.active=this.cards.length-1
      this.draw()
      if(this.cards.length>1)this.changed()
      this.focus(arg==='QST'?'question':'title')
      return
    }
    if(action==='edit'||action==='pick'&&this.picker==='existing'){
      await this.run(()=>this.edit(arg))
      this.draw()
      window.scrollTo(0,0)
      return
    }
    if(action==='format'){
      const text=this.root.querySelector<HTMLTextAreaElement>('[data-path="body"]')!
      const a=text.selectionStart,b=text.selectionEnd
      const wrap=arg==='**'||arg==='_'
      const pos=wrap?a:text.value.lastIndexOf('\n',a-1)+1
      text.setRangeText(arg+text.value.slice(pos,b)+(wrap?arg:''),pos,b)
      text.setSelectionRange(a+arg.length,b+arg.length)
      text.focus()
      this.onInput(text)
      return
    }
    if(action==='markdown'){
      const panel=this.root.querySelector<HTMLElement>('[data-panel="markdown"]')!
      this.panel('markdown',panel.hidden?markdown(c.doc.body||'',new Route('#BRD')):undefined)
      return
    }
    if(action==='diagram'){await this.run(()=>this.diagram(arg));return}
    if(action==='code'){
      await this.run(async()=>{
        if(c.doc.file)c.asset=await this.readFile(c)
        else{
          const name=['openapi','asyncapi'].includes(c.doc.kind||'')?c.doc.kind+'.yaml':'diagram.mmd'
          c.doc.file=name
          c.asset={content:'',id:c.doc.id,encoding:'utf8'}
        }
        if(c.asset?.encoding!=='utf8')throw new ServerError('INVALID_ASSET')
        this.draw()
        this.focus('sourceText')
      })
      return
    }
    if(action==='download'){
      await this.run(async()=>download(await this.readFile(c),c.doc.file!))
      return
    }
    if(action==='filePreview'){
      const page=new Snapshot(this.page.revision,this.page.signal)
      page.read=async <T>()=>c.asset as T
      const {block}=await attachment(page,c.doc,new Route('#edit'))
      const panel=this.panel('file',block)
      panel.querySelectorAll('.asset-actions,.source').forEach(el=>el.remove())
      mountGraphic(panel,'editor-source')
      return
    }
    if(action==='discard'){
      if(!window.confirm('Отбросить черновик целиком? Действующая документация останется прежней.'))return
      await this.run(async()=>{
        clearTimeout(this.timer)
        if(this.saving)await this.saving
        if(this.draft)await postV2(this.url,{op:'discard'},this.draft.stamp)
        this.retryWrite=undefined
        this.saved=this.dirty
        location.replace('#drafts')
      })
      return
    }
    if(action==='later'){
      await this.run(async()=>{await this.flush(true);location.hash='#drafts'})
      return
    }
    if(action==='sync'){await this.run(()=>this.sync());return}
    if(action==='latest'||action==='copy'){await this.run(()=>this.useLatest(action==='copy'));return}
    if(action==='confirmSync'){
      const snapshot=this.synced!
      await this.run(async()=>{
        await this.stageFiles()
        await postV2(this.url,{op:'rebase',base:snapshot.head,changes:this.cards.map(serialize),reason:this.reason,
          source_stamp:snapshot.source?.stamp},this.draft!.stamp)
        this.head=snapshot.head
        await this.load(await getV2<Draft>(this.url))
        this.draw()
      })
      return
    }
    if(action==='check'){await this.run(()=>this.prepare());return}
    if(action==='publish'||action==='review'){await this.run(()=>this.decide(action==='review'));return}
    if(action==='exclude'){
      if(this.cards.some(other=>other!==c&&(refs(other.doc).includes(c.doc.id)||other.op.after===c.doc.id))&&c.action==='create'){
        this.message(html`Сначала уберите ссылки на этот материал из пакета.`)
        return
      }
      this.cards.splice(this.active,1)
      this.active=Math.max(0,this.active-1)
    }else if(action==='delete')c.action='delete'
    else if(action==='undo')c.action='update'
    else if(action==='clearAfter')delete c.op.after
    else if(action==='pick'&&this.picker==='after')c.op.after=arg
    else if(action==='pick'){
      const ambiguous=Object.entries(this.draft?.keys||{}).some(([key,id])=>key.startsWith('@')&&id===arg)
      if(ambiguous){
        if(!window.confirm('Этот номер теперь у другого материала. Связать с «'+this.title(arg)+'» в действующей документации?'))return
        const field=this.picker==='related_to'?'/related_to/'+(c.doc.related_to?.length||0):'/'+this.picker.replaceAll('.','/')
        ;(c.op.confirmed_targets??=[]).push({index:this.active,field,id:arg})
      }
      if(this.picker==='related_to')(c.doc.related_to??=[]).push(arg)
      else setField(c.doc,this.picker,arg)
    }else if(action==='append'){
      const d=c.doc
      if(arg==='main_flow')(d.main_flow??=[]).push({id:uniqueName('s'),action:''})
      if(arg==='alternatives')(d.alternatives??=[]).push({before_step:'',condition:'',steps:[],resume_at:''})
      if(arg==='acceptance_criteria')(d.acceptance_criteria??=[]).push({given:'',when:'',then:''})
      if(arg==='interactions')(d.interactions??=[]).push({target:'',label:''})
    }else if(action==='remove'){
      const [field,index]=arg.split('.')
      const arr=c.doc[field as keyof Doc]
      if(!Array.isArray(arr))return
      if(field==='main_flow'){
        const id=c.doc.main_flow![Number(index)].id
        if(c.doc.alternatives?.some(a=>a.before_step===id||a.resume_at===id)){
          this.message(html`Сначала выберите другой шаг в связанных альтернативах.`)
          return
        }
      }
      arr.splice(Number(index),1)
    }else if(action==='up'||action==='down'){
      const i=Number(arg), steps=c.doc.main_flow!
      const next=i+(action==='up'?-1:1)
      steps.splice(next,0,...steps.splice(i,1))
    }else return
    this.draw()
    this.changed()
  }
}
