import {html,icon,type Markup} from './ui'

export function graphic(body:Markup,width:number,height:number,label:string){
  return html`<div class="graphic" data-width="${width}" data-height="${height}">
    <div class="zoom">
      <button data-zoom="out" aria-label="Уменьшить" title="Уменьшить">${icon('smaller')}</button>
      <button data-zoom="fit" aria-label="Вписать" title="Вписать">${icon('fit')}</button>
      <button data-zoom="in" aria-label="Увеличить" title="Увеличить">${icon('bigger')}</button>
    </div>
    <div class="viewport" tabindex="0" role="region" aria-label="${label}">
      <div class="frame"><div class="diagram">${body}</div></div>
    </div>
  </div>`
}
type Position={scale?:number;x:number;y:number}
const states=new Map<string,Position>()
let observer:ResizeObserver|undefined

export function mountGraphic(page:HTMLElement,key:string){
  observer?.disconnect()
  const element=page.querySelector<HTMLElement>('.graphic')
  if(!element)return
  const viewport=element.querySelector<HTMLElement>('.viewport')!
  const frame=element.querySelector<HTMLElement>('.frame')!
  const diagram=element.querySelector<HTMLElement>('.diagram')!
  const width=Number(element.dataset.width),height=Number(element.dataset.height)
  const state=states.get(key)||{x:0,y:0}
  states.set(key,state)
  diagram.style.width=width+'px'
  diagram.style.height=height+'px'
  const fit=()=>Math.min(1,(viewport.clientWidth-8)/width)
  function draw(){
    const scale=state.scale||fit()
    diagram.style.transform='scale('+scale+')'
    frame.style.width=width*scale+'px'
    frame.style.height=height*scale+'px'
    viewport.scrollTo(state.x,state.y)
    element!.querySelector<HTMLButtonElement>('[data-zoom="out"]')!.disabled=scale<=.1
    element!.querySelector<HTMLButtonElement>('[data-zoom="in"]')!.disabled=scale>=4
  }
  element.querySelectorAll<HTMLButtonElement>('[data-zoom]').forEach(b=>b.onclick=()=>{
    const prev=state.scale||fit()
    const mode=b.dataset.zoom
    state.scale=mode==='fit'?undefined:Math.min(4,Math.max(.1,prev*(mode==='in'?1.25:.8)))
    const factor=(state.scale||fit())/prev
    state.x=mode==='fit'?0:(state.x+viewport.clientWidth/2)*factor-viewport.clientWidth/2
    state.y=mode==='fit'?0:(state.y+viewport.clientHeight/2)*factor-viewport.clientHeight/2
    draw()
  })
  viewport.onscroll=()=>{state.x=viewport.scrollLeft;state.y=viewport.scrollTop}
  viewport.onpointerdown=e=>{
    if(e.pointerType!=='mouse'||e.button!==0||(e.target as Element).closest('a'))return
    viewport.setPointerCapture(e.pointerId)
    viewport.onpointermove=drag=>viewport.scrollBy(-drag.movementX,-drag.movementY)
    viewport.onlostpointercapture=()=>viewport.onpointermove=null
  }
  observer=new ResizeObserver(draw)
  observer.observe(viewport)
  draw()
}
