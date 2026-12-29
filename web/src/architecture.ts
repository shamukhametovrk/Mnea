import dagre from '@dagrejs/dagre'
const {graphlib,layout}=dagre
import type {Doc,Snapshot} from './model'
import {empty,html,icon,kinds,row,Route,tabs,type Icon} from './ui'
import {graphic} from './graphics'

interface Interaction {source:string;target:string;label:string;protocol?:string;index:number}
function connected(all:Doc[]) {
  return all.flatMap(item=>(item.interactions||[]).map((edge,index)=>({...edge,source:item.id,index})))
}
function visual(nodes:Doc[],edges:Interaction[],r:Route,system?:string,center?:string){
  const ids=new Set(nodes.map(d=>d.id))
  const compact=window.innerWidth<1080
  const graph=new graphlib.Graph({multigraph:true})
  graph.setGraph({rankdir:compact?'TB':'LR',ranksep:compact?32:46,nodesep:32,marginx:32,marginy:32})
  for(const d of nodes)graph.setNode(d.id,{width:224,height:135})
  const visible=edges.filter(e=>ids.has(e.source)&&ids.has(e.target))
  for(const [i,e] of visible.entries()){
    graph.setEdge(e.source,e.target,{labelpos:'c',width:compact?220:135,height:compact?56:100},String(i))
  }
  layout(graph)
  const width=graph.graph().width!
  const height=graph.graph().height!
  const positions=graph.edges().map(edge=>({...graph.edge(edge),info:visible[Number(edge.name)]}))
  const connectors=html`<svg class="edges" width="${width}" height="${height}" viewBox="0 0 ${width} ${height}" aria-hidden="true">
    <defs><marker id="arrow" viewBox="0 0 12 12" refX="10" refY="6" markerWidth="8" markerHeight="8" orient="auto-start-reverse">
      <path d="M1 1L11 6L1 11z" fill="currentColor"/></marker></defs>
    ${positions.map(({points})=>html`<polyline points="${points.map((p:{x:number;y:number})=>p.x+','+p.y).join(' ')}" fill="none" stroke="currentColor" stroke-width="1.7" marker-end="url(#arrow)"/>`)}
  </svg>`
  const captions=positions.map(({x,y,width,info})=>html`<div class="edge-label" style="left:${x}px;top:${y}px;width:${width}px" title="${info.label}">
    <span>${info.label}</span>${info.protocol&&html`<small>${info.protocol}</small>`}</div>`)
  const boxes=nodes.map(d=>{
    const {x,y}=graph.node(d.id)
    const core=system?d.system===system:d.id===center
    return html`<a href="${r.link(d.id)}" class="node ${core?'core':'outside'}" style="left:${x}px;top:${y}px" title="${d.title} · ${d.description}">
      <span class="node-meta">${icon(d.kind as Icon)} ${d.technology||kinds[d.kind!]}</span>
      <strong>${d.title}</strong><span class="description">${d.description}</span>
    </a>`
  })
  return graphic(html`${connectors}${captions}${boxes}`,width,height,system?'Контейнеры':'Контекст')
}

export async function context(page:Snapshot,r:Route){
  const all=await page.all('ARCH')
  const systems=all.filter(d=>d.kind==='system')
  if(!all.length)return html`<h1>Архитектура</h1>${empty('Пока нет описания архитектуры.')}`
  const list=r.get('mode')==='list'
  const owners=new Set(all.map(d=>d.system).filter(Boolean))
  const central=systems.find(s=>s.id===r.get('system'))||systems.find(s=>owners.has(s.id))||systems[0]
  const edges=connected(all)
  const selected=edges.filter(e=>e.source===central?.id||e.target===central?.id)
  const neighbors=new Set(selected.flatMap(e=>[e.source,e.target]))
  const nodes=all.filter(d=>d===central||(d.kind!=='container'&&neighbors.has(d.id)))
  const others=systems.filter(d=>!nodes.includes(d))
  return html`<h1>Архитектура</h1>${tabs([
    {name:'Контекст',url:r.change({mode:undefined}),selected:!list},
    {name:'Все элементы',url:r.change({mode:'list'}),selected:list},
  ])}
  ${list||!central
    ?all.map(d=>row(r.link(d.id),d.title!,d.id,d.description,undefined,d.kind))
    :html`${visual(nodes,selected,r,undefined,central.id)}
      ${others.length>0&&html`<h2>Другие системы</h2>${others.map(s=>row(r.link('ARCH',{system:s.id}),s.title!,s.id,undefined,undefined,s.kind))}`}`}`
}

export async function details(page:Snapshot,r:Route,d:Doc){
  const all=await page.all('ARCH')
  const edges=connected(all)
  const names=new Map(all.map(d=>[d.id,d.title]))
  const containers=new Set(all.filter(node=>node.system===d.id).map(node=>node.id))
  const connections=edges.filter(e=>containers.has(e.source)||containers.has(e.target))
  const included=new Set([...containers,...connections.flatMap(e=>[e.source,e.target])])
  const nodes=all.filter(n=>included.has(n.id))
  const relationships=edges.filter(e=>e.source===d.id||e.target===d.id)
  const path=d.system?r.link(d.system):r.link('ARCH',{system:d.kind==='system'?d.id:undefined})
  return html`<div class="actions"><a href="${path}">${icon('back')}${d.system?names.get(d.system):'Контекст'}</a></div>
  ${nodes.length>0&&html`<h2>Контейнеры</h2>${visual(nodes,connections,r,d.id)}`}
  ${relationships.length>0&&html`<h2>Взаимодействия</h2>${relationships.map(e=>{
    const other=e.source===d.id?e.target:e.source
    const outgoing=e.source===d.id
    const field='/interactions/'+e.index
    const label=outgoing?html`<span data-field="${field}/label">${e.label}</span>${e.protocol&&html` · <span data-field="${field}/protocol">${e.protocol}</span>`}`
      :e.label+(e.protocol?' · '+e.protocol:'')
    return row(r.link(other),names.get(other)||other,other,label,outgoing?'Исходящее':'Входящее',all.find(n=>n.id===other)?.kind)
  })}`}`
}
