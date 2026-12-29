import {parse} from 'yaml'
import {html} from './ui'

type ObjectData=Record<string,unknown>
const data=(input:unknown):ObjectData=>input && typeof input==='object'&&!Array.isArray(input)?input as ObjectData:{}
const text=(v:unknown)=>typeof v==='string'?v:''
function contractInfo(body:ObjectData){
  const info=data(body.info)
  return html`<h2>${text(info.title)||'Контракт'} ${text(info.version)}</h2>
    ${text(info.description)&&html`<p>${info.description}</p>`}`
}
function source(title:string,object:unknown){
  return html`<details class="contract"><summary>${title}</summary><pre>${JSON.stringify(object,null,2)}</pre></details>`
}
function openapi(body:ObjectData){
  if(!body.openapi&&!body.swagger)throw Error('Not OpenAPI')
  const operations=Object.entries(data(body.paths)).flatMap(([path,entry])=>
    Object.entries(data(entry)).filter(([method])=>/^(get|post|put|patch|delete|options|head|trace)$/i.test(method)).map(([method,op])=>{
      const operation=data(op)
      return html`<details class="contract"><summary><b>${method.toUpperCase()}</b> ${path}
        <span>${text(operation.summary)||text(operation.operationId)}</span></summary>
        ${text(operation.description)&&html`<p>${operation.description}</p>`}
        ${data(entry).parameters&&source('Общие параметры',data(entry).parameters)}
        ${operation.parameters&&source('Параметры',operation.parameters)}
        ${operation.requestBody&&source('Тело запроса',operation.requestBody)}
        ${Object.entries(data(operation.responses)).map(([status,res])=>source(status+' · '+(text(data(res).description)||'Ответ'),res))}
      </details>`
    })
  )
  return html`${contractInfo(body)}${operations}${body.components&&source('Компоненты',body.components)}
    ${body.definitions&&source('Определения',body.definitions)}`
}
function asyncapi(body:ObjectData){
  if(!body.asyncapi)throw Error('Not AsyncAPI')
  const channels=Object.entries(data(body.channels)).map(([name,raw])=>{
    const channel=data(raw)
    const address=text(channel.address)||name
    return html`<details class="contract"><summary><b>Канал</b> ${address}</summary>
      ${text(channel.description)&&html`<p>${channel.description}</p>`}
      ${channel.publish&&source('Публикация',channel.publish)}
      ${channel.subscribe&&source('Подписка',channel.subscribe)}
      ${Object.entries(data(channel.messages)).map(([id,msg])=>source(id,msg))}
      ${source('Описание канала',channel)}</details>`
  })
  const commands=Object.entries(data(body.operations)).map(([name,raw])=>{
    const direction=text(data(raw).action)
    return source((direction==='send'?'Отправка':direction==='receive'?'Получение':'Операция')+' · '+name,raw)
  })
  return html`${contractInfo(body)}${channels}${commands}${body.components&&source('Компоненты',body.components)}`
}
export function contract(raw:string,kind:string){
  const body=data(parse(raw,{maxAliasCount:0,strict:true}))
  return kind==='openapi'?openapi(body):asyncapi(body)
}
