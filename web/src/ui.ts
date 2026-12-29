import {
  BookOpen, FileText, Workflow, ListChecks, Network, LibraryBig, BookMarked, MessageCircleQuestion,
  History, FileCode2, Scale, Search, ArrowRight, ChevronRight, ArrowLeft, Menu, X, Clock, CircleUserRound,
  Box, PanelsTopLeft, ZoomIn, ZoomOut, Maximize2, Download, ArrowUpRight, GitCompareArrows, Gauge, Database, Plug, LockKeyhole, PencilRuler, ChartNetwork, Braces, FilePlus, FileMinus, FilePenLine, RotateCcw, type IconNode
} from 'lucide'
import type {Flags} from './api'

export const icons = {
  BRD:BookOpen, BR:FileText, REQ:ListChecks, UC:Workflow, ARCH:Network, ART:FileCode2, TERM:LibraryBig,
  BRL:Scale, SRC:FileText, GUIDE:BookMarked, QST:MessageCircleQuestion, history:History, search:Search, arrow:ArrowRight,
  next:ChevronRight, back:ArrowLeft, menu:Menu, close:X, clock:Clock, person:CircleUserRound, system:PanelsTopLeft,
  container:Box, bigger:ZoomIn, smaller:ZoomOut, fit:Maximize2, download:Download, external:ArrowUpRight, diff:GitCompareArrows,
  quality:Gauge,data:Database,interface:Plug,constraint:LockKeyhole,mockup:PencilRuler,diagram:ChartNetwork,contract:Braces,
  create:FilePlus,delete:FileMinus,update:FilePenLine,restore:RotateCcw,
}
export type Icon=keyof typeof icons
export const sections:Partial<Record<Icon,string>>={
  BRD:'О проекте', BRL:'Бизнес-правила', UC:'Сценарии', REQ:'Требования', ARCH:'Архитектура', ART:'Артефакты',
  TERM:'Глоссарий', SRC:'Источники', GUIDE:'Инструкции', QST:'Вопросы', history:'Изменения',
}
export const kinds:Record<string,string>={
  functional:'Функциональное', data:'Данные', interface:'Интерфейс', quality:'Качество', constraint:'Ограничение',
  sequence:'Последовательность',activity:'Деятельность',class:'Классы',state:'Состояния',er:'Модель данных',
  asyncapi:'AsyncAPI',openapi:'OpenAPI',mockup:'Макет',other:'Прочее',
  person:'Участник',system:'Система',container:'Контейнер',open:'Открыт',withdrawn:'Снят',resolved:'Решён',
}

// All interpolations escape document data. Only local templates and sanitized markup are trusted.
export class Markup {constructor(readonly value:string){}}
export const trusted=(str:string)=>new Markup(str)
export const escapeText=(value:unknown)=>String(value).replaceAll('&','&amp;').replaceAll('<','&lt;').replaceAll('>','&gt;')
  .replaceAll('"','&quot;').replaceAll("'",'&#39;')
function escape(value:unknown):string {
  if(value===undefined || value===null || value===false) return ''
  if(Array.isArray(value)) return value.map(escape).join('')
  return value instanceof Markup ? value.value : escapeText(value)
}
export function html(parts:TemplateStringsArray,...values:unknown[]) {
  return trusted(parts.reduce((str,part,i)=>str+part+escape(values[i]),''))
}
export function icon(name:Icon) {
  const nodes:IconNode=icons[name]
  return trusted('<svg class="icon" width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">'+
    nodes.map(([tag,attrs])=>'<'+tag+' '+Object.entries(attrs).map(([k,v])=>k+'="'+v+'"').join(' ')+'/>').join('')+'</svg>')
}
export function idGroup(id:string) {return id.split('-')[0] as Icon}
export const validId=(value:string)=>/^(?:BRD|(?:BR|BRL|REQ|UC|ARCH|ART|TERM|SRC|QST|GUIDE)-\d{3,})$/.test(value)
export class Route {
  path:string
  params:URLSearchParams
  constructor(hash=location.hash) {
    const [first,options]=hash.slice(1).split('?')
    this.path=first||'BRD'
    this.params=new URLSearchParams(options)
  }
  get(key:string) {return this.params.get(key)||undefined}
  link(path:string,flags:Flags={}) {
    const params=new URLSearchParams()
    const keep=!['history','diff','proposal','review','reviews','edit','drafts'].includes(path)
    const address=keep&&!flags.at&&!flags.version&&!flags.plan?
      {at:this.get('at'),preview:this.get('preview'),version:this.get('version'),plan:this.get('plan'),base:this.get('base')}:{}
    const review=keep?this.get('review'):undefined
    for(const [k,v] of Object.entries({...address,review,...flags}))if(v)params.set(k,v)
    return '#'+path+(params.size?'?'+params.toString():'')
  }
  change(flags:Flags={}) {return this.link(this.path,{...Object.fromEntries(this.params),...flags})}
  section(group:string) {return this.link(group,group==='QST'?{state:'open'}:{})}
}
const materialTypes:Record<string,[string,Icon]>={
  BRD:['BRD','BRD'],BR:['Бизнес-требование','BR'],BRL:['Бизнес-правило','BRL'],UC:['Use Case','UC'],
  functional:['FR · Функции','REQ'],quality:['NFR · Качество','quality'],data:['Данные','data'],
  interface:['Интерфейс','interface'],constraint:['Ограничение','constraint'],REQ:['Требование','REQ'],
  TERM:['Термин','TERM'],SRC:['Источник','SRC'],GUIDE:['Инструкция','GUIDE'],QST:['Вопрос','QST'],
  person:['Участник','person'],system:['Система','system'],container:['Контейнер','container'],ARCH:['Архитектура','ARCH'],
  mockup:['Макет','mockup'],diagram:['Диаграмма','diagram'],contract:['Контракт','contract'],ART:['Артефакт','ART']
}
export function materialType(id:string,kind?:string){
  const family=idGroup(id)
  const key=family==='ART'&&kind&&['sequence','activity','state','class','er'].includes(kind)?'diagram':
            family==='ART'&&(kind==='openapi'||kind==='asyncapi')?'contract':
            kind&&Object.hasOwn(materialTypes,kind)?kind:family
  const [name,mark]=Object.hasOwn(materialTypes,key)?materialTypes[key]:['Материал','BR' as Icon]
  return {key,family,name,mark,order:Object.keys(materialTypes).indexOf(key)}
}
export function kindBadge(id:string,kind?:string){
  const {name,mark,family}=materialType(id,kind)
  return html`<span class="material material-${family}">${icon(mark)}${name}</span>`
}
export function row(url:string,title:string,id?:string,snippet?:string|Markup,meta?:string,kind?:string) {
  return html`<a class="row" href="${url}">${id&&kindBadge(id,kind)}<span class="row-text"><strong>${title}</strong>
    ${snippet&&snippet!==title&&html`<span class="snippet">${snippet}</span>`}</span>
    ${meta&&html`<small>${meta}</small>`}${id&&html`<small class="item-id">${id}</small>`}${icon('next')}</a>`
}
export function tabs(items:{name:string,url:string,selected:boolean}[]) {
  return html`<nav class="tabs">${items.map(item=>html`<a href="${item.url}" aria-current="${item.selected?'page':'false'}">${item.name}</a>`)}</nav>`
}
export const dash=html`<span class="muted">—</span>`
export const empty=(text:string)=>html`<p class="muted empty">${text}</p>`
export function externalLink(addr:string) {
  try {
    const url=new URL(addr)
    if(['http:','https:'].includes(url.protocol)) return url.href
  } catch { /* Unsupported addresses are plain text. */ }
}
