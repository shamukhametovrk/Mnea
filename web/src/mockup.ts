import './mockup.css'
import {JPG} from 'image-size/types/jpg'
import {PNG} from 'image-size/types/png'
import {WEBP} from 'image-size/types/webp'
import {View} from 'image-size/types/view'
import type {PDFDocumentLoadingTask,RenderTask} from 'pdfjs-dist'
import workerUrl from 'pdfjs-dist/build/pdf.worker.min.mjs?url'
import {graphic,mountGraphic} from './graphics'
import type {Asset,Doc} from './model'
import {empty,html,icon,type Markup} from './ui'

const maxBytes=32*1024*1024
const maxPixels=25_000_000
const tooLarge=empty('Макет слишком большой для просмотра. Скачайте оригинал.')
const failed=empty('Не удалось показать макет. Скачайте оригинал.')
const pdfResources=import.meta.env.DEV?'/node_modules/pdfjs-dist/':'/pdfjs/'

function decode(data:string){
  const raw=atob(data)
  const bytes=new Uint8Array(raw.length)
  for(let i=0;i<raw.length;i++)bytes[i]=raw.charCodeAt(i)
  return bytes
}

export function mockup(d:Doc,asset:Asset):Markup {
  const ext=d.file?.split('.').pop()?.toLowerCase()
  const name=d.title||d.file||'Макет'
  const {content,encoding}=asset
  if(ext==='html'||ext==='htm'){
    if(encoding!=='utf8')return failed
    if(content.length>1_000_000)return tooLarge
    return html`<pre class="block" data-preview>${content}</pre>`
  }
  if(content.length>(encoding==='base64'?4*Math.ceil(maxBytes/3):maxBytes))return tooLarge
  if(ext==='pdf'){
    return html`<div class="mockup-pdf" data-title="${name}" aria-busy="true">
      <div class="mockup-pages">
        <button hidden aria-label="Предыдущая страница" title="Предыдущая страница">${icon('back')}</button>
        <small role="status">Открываем PDF…</small>
        <button hidden aria-label="Следующая страница" title="Следующая страница">${icon('arrow')}</button>
      </div>
    </div>`
  }
  const type=ext==='png'?PNG:ext==='jpg'||ext==='jpeg'?JPG:ext==='webp'?WEBP:undefined
  if(!type)return empty('Просмотр этого формата недоступен. Скачайте оригинал.')
  if(encoding!=='base64')return failed
  try {
    // Check the header and pixel budget before giving the file to the browser.
    const header=View.from(decode(content.slice(0,1024*1024)))
    if(!type.validate(header))return failed
    let {width,height,orientation}=type.calculate(header)
    if(!(width>0&&height>0))return failed
    if(width>32768||height>32768||width*height>maxPixels)return tooLarge
    if(orientation&&orientation>=5)[width,height]=[height,width]
    // Keep the base64 payload out of the HTML assembled by the reader.
    const mime=type===JPG?'jpeg':ext
    return graphic(html`<img class="mockup-image" data-type="${mime}" alt="${name}" draggable="false">`,width,height,name)
  } catch {return failed}
}

export function mountMockup(root:HTMLElement,asset:Asset):void {
  const image=root.querySelector<HTMLImageElement>('.mockup-image')
  const box=root.querySelector<HTMLElement>('.mockup-pdf')
  if(image){
    const frame=image.closest('.graphic')!
    image.src='data:image/'+image.dataset.type+';base64,'+asset.content
    void image.decode().catch(()=>{if(frame.isConnected)frame.outerHTML=failed.value})
  }
  if(box)void mountPdf(root,box,asset)
}

async function mountPdf(root:HTMLElement,box:HTMLElement,asset:Asset){
  let loading:PDFDocumentLoadingTask|undefined
  let render:RenderTask|undefined
  let stopped=false
  let timer=window.setTimeout(fail,20000)
  // The reader replaces the article even when the next screen has no attachment.
  const observer=new MutationObserver(()=>{if(!root.contains(box))stop()})
  observer.observe(root,{childList:true})
  function stop(){
    if(stopped)return
    stopped=true
    observer.disconnect()
    clearTimeout(timer)
    render?.cancel()
    void loading?.destroy().catch(()=>{})
  }
  function fail(){
    if(stopped)return
    stop()
    box.outerHTML=failed.value
  }
  try {
    const pdf=await import('pdfjs-dist')
    if(stopped)return
    pdf.GlobalWorkerOptions.workerSrc=workerUrl
    // Only the canvas renderer is used. No PDF viewer, script sandbox or live links.
    const data=asset.encoding==='utf8'?new TextEncoder().encode(asset.content):decode(asset.content)
    if(data.length>maxBytes)throw Error('PDF too large')
    loading=pdf.getDocument({data,enableXfa:false,stopAtErrors:true,maxImageSize:maxPixels,
      canvasMaxAreaInBytes:maxPixels*4,useSystemFonts:false,
      cMapUrl:pdfResources+'cmaps/',standardFontDataUrl:pdfResources+'standard_fonts/',
      wasmUrl:pdfResources+'wasm/',iccUrl:pdfResources+'iccs/'})
    const doc=await loading.promise
    if(stopped)return
    const pages=box.querySelector<HTMLElement>('.mockup-pages')!
    const [prev,next]=pages.querySelectorAll('button')
    const status=pages.querySelector('small')!
    let current=0,busy=false
    async function show(number:number){
      if(stopped||busy||number<1||number>doc.numPages)return
      busy=true
      if(current)status.textContent='Загрузка…'
      box.setAttribute('aria-busy','true')
      clearTimeout(timer)
      timer=window.setTimeout(fail,20000)
      try {
        const page=await doc.getPage(number)
        if(stopped)return
        const {width,height}=page.getViewport({scale:1})
        if(!(width>0&&height>0&&width<=32768&&height<=32768))throw Error('Invalid PDF page')
        const scale=Math.min(2,4096/width,4096/height,Math.sqrt(8_000_000/(width*height)))
        const viewport=page.getViewport({scale})
        const canvas=document.createElement('canvas')
        canvas.width=Math.ceil(viewport.width)
        canvas.height=Math.ceil(viewport.height)
        canvas.setAttribute('role','img')
        canvas.setAttribute('aria-label',`Страница ${number} из ${doc.numPages}`)
        render=page.render({canvas,viewport,annotationMode:pdf.AnnotationMode.DISABLE})
        await render.promise
        render=undefined
        page.cleanup()
        if(stopped)return
        if(!current){
          box.insertAdjacentHTML('beforeend',graphic(html``,width,height,box.dataset.title!).value)
          box.querySelector('.zoom')!.prepend(pages)
          pages.hidden=doc.numPages===1
          prev.hidden=next.hidden=false
        }
        const frame=box.querySelector<HTMLElement>('.graphic')!
        frame.dataset.width=String(width)
        frame.dataset.height=String(height)
        frame.querySelector('.diagram')!.replaceChildren(canvas)
        mountGraphic(box,location.href+'#pdf')
        current=number
        busy=false
        prev.setAttribute('aria-disabled',String(current===1))
        next.setAttribute('aria-disabled',String(current===doc.numPages))
        status.textContent=`${current} из ${doc.numPages}`
        box.setAttribute('aria-busy','false')
        clearTimeout(timer)
        if(doc.numPages===1)stop()
      } catch {fail()}
    }
    prev.onclick=()=>void show(current-1)
    next.onclick=()=>void show(current+1)
    await show(1)
  } catch {fail()}
}
