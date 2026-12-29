import type {Doc} from './model'
import {html,icon,kinds,kindBadge,type Markup} from './ui'
import {markdown,textOf} from './docs'
import {Route} from './ui'
import {fieldNames,incoming,kindsByType,label,types,type Card} from './editor-model'

export const actionLabel={
  create:'Создание',update:'Изменение',delete:'Удаление',restore:'Восстановление'
}
const field=(path:string)=>fieldNames[path]||path
export function button(action:string,title:string|Markup,arg='',cls=''){
  return html`<button type="button" class="${cls}" data-ed="${action}" data-arg="${arg}">${title}</button>`
}
function remove(action:string,arg:string,what:string){
  return html`<button type="button" data-ed="${action}" data-arg="${arg}" title="${what}" aria-label="${what}">${icon('close')}</button>`
}
function option(key:string,value:string,selected?:string){
  return html`<option value="${key}" ${key===selected?'selected':''}>${value}</option>`
}
export function input(path:string,value:unknown,name=field(path),rows=0){
  return html`<label class="ed-field"><span>${name}</span>${rows
    ?html`<textarea data-path="${path}" rows="${rows}">${value}</textarea>`
    :html`<input data-path="${path}" value="${value}" autocomplete="off">`}</label>`
}
const lines=(path:string,values?:string[],name=field(path))=>input(path,values?.join('\n'),name+' · по одному на строку',3)
const pick=(path:string,id:string|undefined,title:(id:string)=>string,name=field(path))=>html`<div class="ed-field"><span>${name}</span>
  ${button('search',id?title(id):'Выбрать материал',path,'ed-choice')}</div>`

function requirement(d:Doc){
  return html`${input('statement',d.statement,undefined,4)}
    <section data-group="acceptance_criteria"><h2>Критерии приёмки</h2>
    ${d.acceptance_criteria?.map((item,i)=>html`<div class="ed-group"><div class="ed-bar"><b>Критерий ${i+1}</b>
      ${remove('remove','acceptance_criteria.'+i,'Убрать критерий '+(i+1))}</div>
      ${input('acceptance_criteria.'+i+'.given',item.given,'Дано')}
      ${input('acceptance_criteria.'+i+'.when',item.when,'Когда')}
      ${input('acceptance_criteria.'+i+'.then',item.then,'Тогда')}</div>`)}
    ${button('append','Добавить критерий','acceptance_criteria')}</section>`
}

function scenario(d:Doc){
  const steps=d.main_flow||[]
  const step=(name:string,path:string,value:string)=>html`<label class="ed-field"><span>${name}</span>
    <select data-path="${path}">${option('','Выберите шаг',value)}
    ${steps.map((s,i)=>option(s.id,`${i+1}. ${s.action}`,value))}</select></label>`
  return html`${input('actor',d.actor)}${input('goal',d.goal)}
    ${lines('preconditions',d.preconditions)}
    <section data-group="main_flow"><h2>Основной сценарий</h2>
    ${steps.map((s,i)=>html`<div class="ed-step">
      ${input('main_flow.'+i+'.action',s.action,'Шаг '+(i+1))}
      <div class="ed-tools">
        ${i>0&&html`<button type="button" data-ed="up" data-arg="${i}" aria-label="Переместить шаг ${i+1} вверх">↑</button>`}
        ${i+1<steps.length&&html`<button type="button" data-ed="down" data-arg="${i}" aria-label="Переместить шаг ${i+1} вниз">↓</button>`}
        ${remove('remove','main_flow.'+i,'Убрать шаг '+(i+1))}
      </div></div>`)}
    ${button('append','Добавить шаг','main_flow')}</section>
    <section data-group="alternatives"><h2>Альтернативы</h2>
    ${d.alternatives?.map((a,i)=>html`<div class="ed-group">
      <div class="ed-bar"><b>Вариант ${i+1}</b>${remove('remove','alternatives.'+i,'Убрать альтернативу '+(i+1))}</div>
      ${step('Перед шагом','alternatives.'+i+'.before_step',a.before_step)}
      ${input('alternatives.'+i+'.condition',a.condition,'Условие')}
      ${lines('alternatives.'+i+'.steps',a.steps,'Шаги')}
      ${step('Продолжить с шага','alternatives.'+i+'.resume_at',a.resume_at)}</div>`)}
    ${button('append','Добавить альтернативу','alternatives')}</section>
    ${lines('postconditions',d.postconditions)}`
}
function question(card:Card,title:(id:string)=>string){
  const d=card.doc,status=card.questionState||(d.resolved_by?'resolved_by':d.withdrawn_by?'withdrawn_by':'')
  return html`${input('question',d.question,undefined,3)}
    <label class="ed-field"><span>Состояние вопроса</span><select data-mode="question">
      ${option('','Открыт',status)}${option('resolved_by','Решён',status)}${option('withdrawn_by','Снят',status)}
    </select></label>${status&&pick(status,d[status],title)}`
}
function markdownField(d:Doc){
  const headings=Array.from((d.body||'').matchAll(/^#{1,6}\s+(.+)$/gm))
  return html`<div class="ed-tools">
    ${button('format','Заголовок','## ')}${button('format',html`<b>Жирный</b>`,'**')}
    ${button('format',html`<i>Курсив</i>`,'_')}${button('format','Список','- ')}
    <select data-mode="outline" aria-label="Оглавление"><option value="">Оглавление</option>
      ${headings.map(h=>option(String(h.index),h[1]))}</select>
    ${button('markdown','Предпросмотр')}
    </div>${input('body',d.body,'Текст',14)}
    <div data-panel="markdown" hidden>${markdown(d.body||'',new Route('#BRD'))}</div>`
}
function architecture(d:Doc,title:(id:string)=>string){
  return html`${input('description',d.description,undefined,3)}
    ${d.kind==='container'&&html`${pick('system',d.system,title)}${input('technology',d.technology)}`}
    <section data-group="interactions"><h2>Взаимодействия</h2>
    ${d.interactions?.map((item,i)=>html`<div class="ed-group">
      <div class="ed-bar"><b>Связь ${i+1}</b>${remove('remove','interactions.'+i,'Убрать взаимодействие '+(i+1))}</div>
      ${pick('interactions.'+i+'.target',item.target,title,'Получатель')}
      ${input('interactions.'+i+'.label',item.label,'Действие')}
      ${input('interactions.'+i+'.protocol',item.protocol,'Протокол')}
    </div>`)}${button('append','Добавить взаимодействие','interactions')}</section>
    <div class="ed-tools">${button('diagram','Контекст','context')}${button('diagram','Контейнеры','containers')}</div>
    <div data-panel="diagram" hidden></div>`
}
function fileField(card:Card){
  const d=card.doc,source=card.type==='SRC'
  const mode=card.sourceMode||(d.url?'url':'file')
  const editable=!source&&d.kind!=='mockup'&&d.kind!=='other'
  return html`${source&&html`${input('description',d.description,undefined,3)}
    <label class="ed-field"><span>Оригинал</span><select data-mode="source">
    ${option('file','Файл',mode)}${option('url','Ссылка',mode)}</select></label>`}
    ${mode==='url'?input('url',d.url):html`
      <div data-group="file">
        <label class="ed-field"><span>${d.file?'Заменить файл':'Прикрепить файл'}</span>
        <input type="file" data-upload></label>
        ${d.file&&html`<div class="ed-bar"><span>${d.file}</span>${button('download','Скачать оригинал')}</div>`}
        ${editable&&html`<div class="ed-tools">
         ${button('code',d.file?'Редактировать исходник':'Написать исходник')}
        </div>
        ${card.asset?.encoding==='utf8'&&html`
          ${input('file',d.file,'Имя файла')}
          ${input('sourceText',card.asset.content,'Исходник',12)}
          ${button('filePreview','Предпросмотр')}<div data-panel="file" hidden></div>`}`}
      </div>`}`
}

function links(card:Card,cards:Card[],title:(id:string)=>string){
  const inbound=incoming(card,cards)
  const showOut=card.type!=='BRD'&&card.type!=='BR'&&card.action!=='delete'
  return html`${showOut&&html`<section data-group="related_to"><h2>Исходящие связи</h2>
    ${card.doc.related_to?.map((id,i)=>html`<div class="ed-bar"><span>${title(id)}</span>
      ${remove('remove','related_to.'+i,'Убрать связь с «'+title(id)+'»')}</div>`)}
    ${button('search','Добавить связь','related_to')}</section>`}
    ${inbound.length>0&&html`<h2>Входящие связи</h2>
      ${card.action==='delete'&&html`<p>Сначала исправьте ссылки на удаляемый материал.</p>`}
      ${inbound.map(id=>html`<div class="ed-bar"><span>${title(id)}</span>
      ${button('edit',cards.some(c=>c.doc.id===id)?'Открыть в пакете':'Изменить в пакете',id)}</div>`)}`}`
}

export function fields(card:Card,cards:Card[],title:(id:string)=>string){
  const {type,doc:d,action}=card
  if(action==='delete')return html`<div class="ed-deletion">
    <h2>${label(d)}</h2><p>Материал исчезнет из документации после сохранения пакета.</p>
    ${button('undo','Отменить удаление')}</div>${links(card,cards,title)}`
  return html`${kindsByType[type]&&html`<label class="ed-field"><span>Вид</span>
      <select data-path="kind">${kindsByType[type].map(k=>option(k,kinds[k],d.kind))}</select></label>`}
    ${!['BRD','QST'].includes(type)&&input('title',d.title)}
    ${type==='REQ'&&requirement(d)}
    ${type==='BRL'&&input('rule',d.rule,undefined,3)}
    ${type==='TERM'&&html`${input('definition',d.definition,undefined,4)}${lines('aliases',d.aliases)}`}
    ${type==='UC'&&scenario(d)}
    ${type==='QST'&&question(card,title)}
    ${type==='ARCH'&&architecture(d,title)}
    ${(type==='ART'||type==='SRC')&&fileField(card)}
    ${type==='BR'&&html`<div class="ed-field"><span>После раздела</span><div class="ed-tools">
      ${button('search',card.op.after?title(card.op.after):'Выбрать раздел','after')}
      ${card.op.after&&button('clearAfter',action==='update'?'Оставить на месте':'В конец документа')}
    </div></div>`}
    ${['BRD','GUIDE','BR'].includes(type)&&markdownField(d)}
    ${links(card,cards,title)}`
}
export function picker(title:string,path:string){
  const arch=path==='system'||path.startsWith('interactions')
  return html`<h2>${title}</h2><div class="ed-tools"><label class="ed-field"><span>Поиск по названию</span>
    <input type="search" autocomplete="off" data-pick></label>
    ${!arch&&path!=='after'&&html`<label class="ed-field"><span>Тип</span><select data-filter>
      <option value="">Все материалы</option>${Object.entries(types).map(([k,v])=>option(k,v))}
      ${path!=='existing'&&option('BRD','О проекте')}</select></label>`}</div>
    <div data-found></div>`
}
export function choices(includeExisting:boolean){
  return html`<h2>Добавить в пакет</h2>
    <div class="ed-choices">${Object.entries(types).map(([k,v])=>button('create',html`${icon(idGroupFor(k))}${v}`,k))}
    ${includeExisting&&button('search','Изменить материал','existing')}</div>`
}
function idGroupFor(t:string){return t as keyof typeof import('./ui').icons}
export function badge(card:Card){
  return kindBadge(card.doc.id.startsWith('@')?card.type+'-000':card.doc.id,card.doc.kind)
}
export function readOnly(doc:Doc){
  return textOf(doc,new Route('#BRD'))
}
