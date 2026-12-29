import {Snapshot, type Asset, type ChangeAction, type Doc, type Entry, type Graph, type Items} from './model'
import {idGroup} from './ui'
import type {Comparison} from './comparison'

export const types:Record<string,string>={
  REQ:'Требование', BR:'Бизнес-требование', BRL:'Бизнес-правило', UC:'Сценарий',
  TERM:'Термин', GUIDE:'Инструкция', QST:'Вопрос', ARCH:'Элемент архитектуры', ART:'Артефакт', SRC:'Источник'
}
export const kindsByType:Record<string,string[]>={
  REQ:['functional','quality','data','interface','constraint'],
  ARCH:['system','container','person'],
  ART:['mockup','sequence','activity','class','state','er','openapi','asyncapi','other']
}
export type Operation = {
  op:ChangeAction|'section'; action?:ChangeAction; id?:string; type?:string; as?:string
  set?:Partial<Doc>;unset?:(keyof Doc)[]; from?:string; title?:string;body?:string;after?:string
  asset_ref?:{upload?:string;item?:string}
  confirmed_targets?:{field:string;id:string;index:number}[]
}
export interface Draft {
  draft:string; save:number; stamp:string; base:string; reason?:string
  changes:Operation[]; source_version?:string; source_stamp?:string; keys?:Record<string,string>
}
export interface Plan extends Comparison {
  plan:string; keys:Record<string,string>; assigned?:{id:string;as?:string}[]
}
export interface Card {
  type:string; action:ChangeAction; op:Operation; doc:Doc
  original?:Doc; graph?:Graph; asset?:Asset; assetDirty?:boolean
  questionState?:'resolved_by'|'withdrawn_by'; sourceMode?:'url'|'file'
}

export const uniqueName=(prefix:string)=>prefix+crypto.randomUUID().replaceAll('-','').slice(0,12)
export const titleOf=(d:Doc)=>d.question||d.title||(d.id==='BRD'?'О проекте':undefined)
export const label=(d:Doc)=>titleOf(d)||'Без названия'
export function createCard(type:string):Card{
  const name=uniqueName('item_')
  const doc:Doc={id:'@'+name}
  if(kindsByType[type])doc.kind=kindsByType[type][0]
  if(type==='GUIDE'||type==='BR')doc.body=''
  if(type==='UC')doc.main_flow=[{id:uniqueName('s'),action:''}]
  const op:Operation=type==='BR'?{op:'section',action:'create',as:name}:{op:'create',type,as:name}
  return {type,action:'create',doc,op}
}

export async function loadCard(page:Snapshot,op:Operation):Promise<Card>{
  const type=op.op==='section'?'BR':op.type||idGroup(op.id!)
  const action=op.op==='section'?op.action!:op.op
  let original:Doc|undefined, graph:Graph|undefined
  if(op.id){
    const source=op.from?new Snapshot(op.from,page.signal):page
    const entry=(await source.read<Items<Entry & {context:Graph}>>('show',[op.id],{context:'true'})).items[0]
    original=entry.record
    graph=entry.context
  }
  const doc:Doc={...structuredClone(original),id:op.id||'@'+op.as,...structuredClone(op.set)}
  if(op.title!==undefined)doc.title=op.title
  if(op.body!==undefined)doc.body=op.body
  for(const field of op.unset||[])delete doc[field]
  return {op,doc,original,action,type,graph}
}

// Keep the operation small. Rebase applies only explicitly edited fields over the new base.
export function serialize(card:Card):Operation{
  const {op,doc,original,type,action}=card
  const addr=op.id?{id:op.id}:{as:op.as}
  const from=op.from?{from:op.from}:{}
  if(type==='BR'){
    const section:Operation={op:'section',...addr,...from,action}
    if(op.after)section.after=op.after
    if(action!=='delete'){
      if(action==='create'||doc.title!==original?.title)section.title=doc.title??''
      if(action==='create'||doc.body!==original?.body)section.body=doc.body??''
    }
    return section
  }
  if(action==='delete')return {op:'delete',id:doc.id}
  const result:Operation={op:action,...addr,...from}
  if(action==='create')result.type=type
  const set:Record<string,unknown>={}
  const unset:(keyof Doc)[]=[]
  const fields=Object.keys({...original,...doc}) as (keyof Doc)[]
  for(const key of fields){
    if(key==='id')continue
    const value=doc[key]
    if(JSON.stringify(value)===JSON.stringify(original?.[key]))continue
    if(value===undefined||value===''&&key!=='body'||Array.isArray(value)&&!value.length){
      if(original?.[key]!==undefined)unset.push(key)
    } else set[key]=value
  }
  if(Object.keys(set).length||action==='create')result.set=set
  if(unset.length)result.unset=unset
  if(op.asset_ref&&doc.file)result.asset_ref=op.asset_ref
  if(op.confirmed_targets?.length)result.confirmed_targets=op.confirmed_targets
  return result
}
export function hasEdit(op:Operation){
  if(op.op==='section')return op.action!=='update'||op.title!==undefined||op.body!==undefined||op.after!==undefined
  return op.op!=='update'||!!(op.set||op.unset||op.asset_ref)
}
export function refs(doc:Doc){
  return [...doc.related_to||[],doc.system,doc.resolved_by,doc.withdrawn_by,...(doc.interactions||[]).map(i=>i.target)].filter(Boolean) as string[]
}
export function incoming(card:Card,cards:Card[]){
  const ids=new Set((card.graph?.edges||[]).filter(e=>e.target===card.doc.id).map(e=>e.source))
  for(const other of cards){
    ids.delete(other.doc.id)
    if(other!==card&&other.action!=='delete'&&refs(other.doc).includes(card.doc.id))ids.add(other.doc.id)
  }
  return [...ids]
}

// Only paths emitted by the editor templates are passed here.
export function setField(doc:Doc,path:string,value:unknown){
  const names=path.split('.')
  const last=names.pop()!
  let row=doc as unknown as Record<string,unknown>
  for(const name of names)row=row[name] as Record<string,unknown>
  if(value===undefined)delete row[last]
  else row[last]=value
}
export const fieldNames:Record<string,string>={
  title:'Название',kind:'Вид',description:'Описание',actor:'Участник',statement:'Формулировка',rule:'Правило',goal:'Цель',
  question:'Вопрос',body:'Текст',system:'Система',file:'Файл',url:'Адрес источника',definition:'Определение',
  main_flow:'Основной сценарий',related_to:'Исходящие связи',interactions:'Взаимодействия',acceptance_criteria:'Критерии приёмки',
  alternatives:'Альтернативы',aliases:'Синонимы',preconditions:'До начала',postconditions:'После завершения',
  resolved_by:'Основание решения',withdrawn_by:'Причина снятия',technology:'Технология'
}
export function invalidField(card:Card):string|undefined{
  if(card.action==='delete')return
  const {type,doc}=card
  const required:Record<string,(keyof Doc)[]>={
    BRD:['body'],BR:['title'],BRL:['title','rule'],REQ:['title','statement'],TERM:['title','definition'],
    QST:['question'],GUIDE:['title'],UC:['title','actor','goal'],ART:['title','file'],
    SRC:['title',(card.sourceMode|| (doc.url?'url':'file'))==='url'?'url':'file'],
    ARCH:['title','description',...(doc.kind==='container'?['system' as const]:[])]
  }
  for(const field of required[type]||[])if(!String(doc[field]||'').trim())return field
  if(type==='UC'&&!doc.main_flow?.length)return 'main_flow'
  if(card.questionState&&!doc[card.questionState])return card.questionState
  for(const [name,group] of Object.entries({
    acceptance_criteria:doc.acceptance_criteria, main_flow:doc.main_flow, alternatives:doc.alternatives,interactions:doc.interactions
  })){
    if(!group)continue
    for(const [index,item] of group.entries()){
      for(const [key,value] of Object.entries(item)){
        if(!String(value||'').trim()||Array.isArray(value)&&value.some(v=>!v.trim()))return name+'.'+index+'.'+key
      }
    }
  }
}
