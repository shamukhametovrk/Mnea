import type {Asset,Doc,Snapshot} from './model'
import {html,icon,empty} from './ui'
import {graphic} from './graphics'
import {mockup} from './mockup'
import {markdown} from './docs'
import type {Route} from './ui'
import viz from '@plantuml/core/viz-global.js?url'
import plant from '@plantuml/core/plantuml.js?url'

type Engine={renderToString:(lines:string[],success:(svg:string)=>void,error:()=>void,options:object)=>void}
let engine:Promise<Engine>|undefined
async function loadEngine(){
  // The local Viz.js distribution exports a browser global when loaded
  // as a classic script. The TeaVM render engine uses native SVG metrics.
  await new Promise<void>((resolve,reject)=>{
    const script=document.createElement('script')
    script.src=viz
    script.onload=()=>resolve()
    script.onerror=reject
    document.head.append(script)
  })
  return await import(/* @vite-ignore */ plant) as Engine
}
async function renderPlant(source:string,signal:AbortSignal) {
  if(/^\s*!|<img:|%load|\[\[|https?:|\bfile:/im.test(source)) throw Error('Embedded directives')
  const core=await (engine??=loadEngine().catch(error=>{engine=undefined;throw error}))
  signal.throwIfAborted()
  return new Promise<string>((resolve,reject)=>{
    const done=(svg?:string)=>{
      clearTimeout(timer)
      signal.removeEventListener('abort',failed)
      if(svg&&!/\b(syntax error|cannot include)\b/i.test(svg))resolve(svg)
      else reject(Error('PlantUML render'))
    }
    const failed=()=>done()
    const timer=window.setTimeout(failed,10000)
    signal.addEventListener('abort',failed,{once:true})
    core.renderToString(source.split(/\r?\n/),done,failed,{dark:true,maxSvgSize:8192})
  })
}

let seq=0
async function renderMermaid(raw:string) {
  if(/%%\{|^\s*---|^\s*(click|linkStyle|links?)\b|<\s*(?:script|img|image|iframe)|(?:https?|file|javascript|data):\/\/|url\s*\(|@import\b/im.test(raw)) throw Error('Embedded directives')
  const {default:mermaid}=await import('mermaid')
  mermaid.initialize({startOnLoad:false,securityLevel:'strict',theme:'dark',fontFamily:'system-ui, sans-serif',
    maxTextSize:75000,htmlLabels:false,flowchart:{htmlLabels:false},suppressErrorRendering:true})
  await mermaid.parse(raw)
  const id='diagram'+(++seq)
  try {
    return (await mermaid.render(id,raw)).svg
  } finally {
    document.querySelector('#d'+id)?.remove()
  }
}

// Treat all SVG as an image, never as live DOM. The XML parser receives a
// detached document so it can measure the canvas without executing code.
function image(svg:string,name:string) {
  const doc=new DOMParser().parseFromString(svg,'image/svg+xml')
  const root=doc.documentElement
  if(root.tagName!=='svg')throw Error('SVG parse')
  const box=root.getAttribute('viewBox')?.split(/[\s,]+/).map(Number)
  const width=box?.[2]||parseFloat(root.getAttribute('width')||'')
  const height=box?.[3]||parseFloat(root.getAttribute('height')||'')
  if(!(width>0&&height>0&&width<=32768&&height<=32768))throw Error('Invalid canvas')
  const source='data:image/svg+xml;charset=utf-8,'+encodeURIComponent(svg)
  return graphic(html`<img src="${source}" width="${width}" height="${height}" alt="${name}" draggable="false">`,width,height,name)
}

async function preview(d:Doc,asset:Asset,r:Route,signal:AbortSignal){
  if(d.kind==='mockup')return mockup(d,asset)
  const suffix=d.file!.split('.').pop()!.toLowerCase()
  if(asset.encoding!=='utf8')return empty('Для этого файла доступен оригинал.')
  const raw=asset.content
  if(d.id.startsWith('SRC-')){
    return ['md','markdown'].includes(suffix)?markdown(raw,r):html`<pre class="block" data-preview>${raw}</pre>`
  }
  if(d.kind==='openapi'||d.kind==='asyncapi'){
    const {contract}=await import('./contracts')
    return contract(raw,d.kind)
  }
  if(raw.length>75000)throw Error('Diagram too large')
  if(['mmd','mermaid'].includes(suffix))return image(await renderMermaid(raw),d.title!)
  if(['puml','plantuml','pu'].includes(suffix))return image(await renderPlant(raw,signal),d.title!)
  return empty('Предпросмотр этого формата недоступен. Скачайте оригинал.')
}

export async function attachment(page:Snapshot,d:Doc,r:Route){
  const asset=await page.read<Asset>('show',[d.id],{asset:'true'})
  let body
  try { body=await preview(d,asset,r,page.signal) }
  catch { body=empty('Не удалось отобразить файл. Проверьте исходник или скачайте оригинал.') }
  return {
    file:{asset,name:d.file!.split(/[\\/]/).pop()!},
    block:html`${body}
      <div class="asset-actions">
        <button id="download">${icon('download')} Скачать оригинал</button>
        <small>${d.file}</small>
      </div>
      ${asset.encoding==='utf8'&&d.kind!=='mockup'&&html`<details class="source"><summary>Исходник</summary><pre class="block">${asset.content}</pre></details>`}`
  }
}

export function download(asset:Asset,name:string){
  const bytes=asset.encoding==='utf8'?asset.content:Uint8Array.from(atob(asset.content),c=>c.charCodeAt(0))
  const url=URL.createObjectURL(new Blob([bytes],{type:'application/octet-stream'}))
  const link=document.createElement('a')
  link.href=url
  link.download=name
  link.click()
  window.setTimeout(()=>URL.revokeObjectURL(url),30000)
}
