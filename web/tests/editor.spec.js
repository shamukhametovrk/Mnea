import {test,expect,host} from './fixture.js'
import path from 'node:path'

const owner={token:'owner-token',scope:'workspace',project:'p1'}
const button=(page,name)=>page.getByRole('button',{name,exact:true})
const field=(page,path)=>page.locator('[data-path="'+path+'"]')

async function workspace(page,app){
  const state={calls:[],draft:null,uploads:[],source:'returned'}
  await page.addInitScript(session=>sessionStorage.setItem('mnea.session',JSON.stringify(session)),owner)
  await page.route(host+'**',async route=>{
    const request=route.request(),url=new URL(request.url())
    if(!url.pathname.startsWith('/api/v2/')){
      if(process.env.MNEA_EDITOR_DIST&&!url.pathname.startsWith('/api/')){
        return route.fulfill({path:path.join(process.env.MNEA_EDITOR_DIST,url.pathname==='/'?'index.html':url.pathname)})
      }
      return route.fallback()
    }
    const headers=request.headers()
    const target=url.pathname.slice('/api/v2'.length)
    const send=data=>route.fulfill({json:{v:2,ok:true,revision:'r1',data,issues:[]}})
    const conflict=code=>route.fulfill({status:412,json:{ok:false,issues:[{code,severity:'error'}]}})
    expect(headers.authorization).toBe('Bearer '+owner.token)
    if(target==='/session')return send(owner)
    if(request.method()==='GET'){
      if(target==='/drafts')return send({items:state.draft?[state.draft]:[]})
      if(target==='/drafts/d1')return send(state.draft)
      if(target==='/reviews/v1')return send({version:'v1',state:state.source,stamp:'review1',comments:[]})
    }
    expect(headers['idempotency-key']).toBeTruthy()
    if(target==='/drafts/d1/files'){
      expect(headers['content-type']).toBe('application/octet-stream')
      state.uploads.push(request.postDataBuffer())
      return send({upload:'u'+state.uploads.length})
    }
    const body=request.postDataJSON()
    state.calls.push({target,body,headers})
    if(target==='/drafts'){
      state.draft={...body,draft:'d1',stamp:'s1',save:1}
      return send(state.draft)
    }
    if(target==='/reviews/v1'){
      expect(headers['if-match']).toBe('"review1"')
      return send({state:'published',version:'v2',revision:'r2'})
    }
    if(target!=='/drafts/d1')throw Error(target)
    if(headers['if-match']!=='"'+state.draft.stamp+'"')return conflict('STAMP_CHANGED')
    if(body.op==='save'||body.op==='rebase'){
      const save=state.draft.save+1
      state.draft={...state.draft,...body,save,stamp:'s'+save}
      return send(state.draft)
    }
    if(body.op==='check'){
      const keys={}
      const changes=state.draft.changes.map((op,i)=>{
        const id=op.id||op.type+'-00'+(i+1)
        if(op.as)keys['@'+op.as]=id
        const base=app.r1.map[id]
        const title=op.set?.title||base?.title||id
        return {id,op:op.op,after_item:{id,title,kind:op.set?.kind||base?.kind},
          fields:[{field:'title',after:title}]}
      })
      return send({plan:'check1',keys,changes})
    }
    if(body.op==='publish')return send({plan:body.plan,revision:'r2'})
    throw Error(JSON.stringify(body))
  })
  return state
}

test('one draft keeps aliases, classification, GWT and the full checked package',async({page,app})=>{
  const state=await workspace(page,app)
  await page.goto(host+'#edit?type=TERM')
  await field(page,'title').fill('Карандаш')
  await field(page,'definition').fill('Инструмент')
  await button(page,'Добавить в пакет').click()
  await button(page,'Требование').click()
  await field(page,'kind').selectOption('quality')
  await field(page,'title').fill('Скорость')
  await field(page,'statement').fill('Нажатие за 10 мс')
  await button(page,'Добавить критерий').click()
  for(const name of ['given','when','then'])await field(page,'acceptance_criteria.0.'+name).fill(name)
  await button(page,'Добавить связь').click()
  await page.locator('[data-ed=pick]').filter({hasText:'Карандаш'}).click()
  await button(page,'Отложить').click()
  await expect(page.locator('h1')).toHaveText('Черновики')
  const [term,req]=state.draft.changes
  expect(req.set.related_to).toEqual(['@'+term.as])
  expect(req.set.kind).toBe('quality')
  expect(req.set.acceptance_criteria).toEqual([{given:'given',when:'when',then:'then'}])
  await page.getByRole('link',{name:/Карандаш/}).click()
  await button(page,'Проверить изменения').click()
  await expect(page.locator('.difference')).toHaveCount(2)
  await button(page,'Сохранить').click()
  await expect.poll(()=>state.calls.at(-1).body).toEqual({op:'publish',plan:'check1'})
})
test('stale tab retains text and requires explicit comparison, never overwrites',async({page,app})=>{
  const state=await workspace(page,app)
  await page.goto(host+'#edit?id=REQ-014')
  await field(page,'statement').fill('Черновик')
  await expect(page.getByRole('status')).toContainText('Черновик сохранён')
  state.draft.stamp='other'
  state.draft.changes[0].set.statement='Другой текст'
  await field(page,'statement').fill('Мой текст')
  await button(page,'Проверить изменения').click()
  await button(page,'Сверить изменения').click()
  await expect(page.locator('.ed-conflict')).toContainText('Другой текст')
  await expect(page.locator('.ed-conflict')).toContainText('Мой текст')
  await expect(field(page,'statement')).toHaveValue('Мой текст')
  await expect(button(page,'Перенести мои изменения')).toHaveCount(0)
  expect(state.calls.some(c=>c.body.op==='publish')).toBeFalsy()
})
test('manual correction publishes only through its source and exact stamp',async({page,app})=>{
  const state=await workspace(page,app)
  state.draft={draft:'d1',stamp:'s1',save:1,base:'r1',source_version:'v1',source_stamp:'review1',
    changes:[{op:'update',id:'REQ-014',set:{statement:'Предложение агента'}}]}
  await page.goto(host+'#edit?draft=d1')
  await field(page,'statement').fill('Формулировка владельца')
  await button(page,'Проверить изменения').click()
  await button(page,'Сохранить').click()
  await expect.poll(()=>state.calls.at(-1).body).toEqual({op:'publish-edit',plan:'check1'})
  expect(state.calls.at(-1).target).toBe('/reviews/v1')
})
test('file uploads never pass the browser path, only the chosen name and draft reference',async({page,app})=>{
  const state=await workspace(page,app)
  await page.goto(host+'#edit?type=ART')
  await field(page,'title').fill('Главное окно')
  const bytes=Buffer.from([0,1,2,3,255])
  await page.locator('[data-upload]').setInputFiles({name:'screen.fig',mimeType:'application/octet-stream',buffer:bytes})
  await expect(button(page,'Скачать оригинал')).toBeVisible()
  expect(state.uploads).toEqual([bytes])
  expect(state.draft.changes[0].asset_ref).toEqual({upload:'u1'})
  expect(state.draft.changes[0].set.file).toBe('screen.fig')
  expect(JSON.stringify(state.draft)).not.toContain('fakepath')
})
test('BR sections keep stable aliases and explicit order across draft reload',async({page,app})=>{
  const state=await workspace(page,app)
  await page.goto(host+'#edit?type=BR')
  await field(page,'title').fill('Область применения')
  await field(page,'body').fill('Для личных записей')
  await button(page,'Добавить в пакет').click()
  await button(page,'Бизнес-требование').click()
  await field(page,'title').fill('Поиск')
  await field(page,'body').fill('По содержанию записи')
  await button(page,'Выбрать раздел').click()
  await page.locator('[data-ed=pick]').filter({hasText:'Область применения'}).click()
  await expect(page.locator('.ed-status')).toHaveText('Черновик сохранён')
  const [first,second]=state.draft.changes
  expect(second.after).toBe('@'+first.as)
  await page.reload()
  await button(page,'Поиск').click()
  await expect(page.locator('[data-ed=search][data-arg=after]')).toHaveText('Область применения')
})
test('typed contract source is uploaded by autosave before a page reload',async({page,app})=>{
  const state=await workspace(page,app)
  await page.goto(host+'#edit?type=ART')
  await field(page,'kind').selectOption('openapi')
  await field(page,'title').fill('API')
  await button(page,'Написать исходник').click()
  const code='openapi: 3.1.0\ninfo:\n  title: Notes\n  version: 1.0.0\npaths: {}'
  await field(page,'sourceText').fill(code)
  await expect(page.locator('.ed-status')).toHaveText('Черновик сохранён')
  expect(state.uploads.at(-1).toString('utf8')).toBe(code)
  expect(state.draft.changes[0].asset_ref).toEqual({upload:'u1'})
})
test('rebase keeps unsent file bytes and Back cannot silently discard a conflicted edit',async({page,app})=>{
  const state=await workspace(page,app)
  await page.goto(host+'#BRD')
  await page.locator('h1').first().waitFor()
  await page.evaluate(()=>{location.hash='edit?type=ART'})
  await field(page,'kind').selectOption('openapi')
  await field(page,'title').fill('API')
  await button(page,'Написать исходник').click()
  await field(page,'sourceText').fill('openapi: 3.0.0')
  await expect(page.locator('.ed-status')).toHaveText('Черновик сохранён')
  app.rev='r2'
  await expect(button(page,'Сверить изменения')).toBeVisible({timeout:6000})
  await field(page,'sourceText').fill('openapi: 3.1.1')
  await button(page,'Сверить изменения').click()
  await field(page,'sourceText').fill('openapi: 3.1.2')
  const dialog=page.waitForEvent('dialog')
  await page.evaluate(()=>history.back())
  await (await dialog).dismiss()
  await expect(field(page,'sourceText')).toHaveValue('openapi: 3.1.2')
  await button(page,'Перенести мои изменения').click()
  await expect.poll(()=>state.draft.base).toBe('r2')
  expect(state.uploads.at(-1).toString('utf8')).toBe('openapi: 3.1.2')
  expect(state.draft.changes[0].asset_ref).toEqual({upload:'u'+state.uploads.length})
})
test('narrow editor supports a UC reorder and prevents dangling alternatives',async({page,app})=>{
  await workspace(page,app)
  await page.setViewportSize({width:320,height:800})
  await page.goto(host+'#edit?type=UC')
  await field(page,'main_flow.0.action').fill('Открыть')
  await button(page,'Добавить шаг').click()
  await field(page,'main_flow.1.action').fill('Закрыть')
  await button(page,'Добавить альтернативу').click()
  await field(page,'alternatives.0.before_step').selectOption({index:1})
  await field(page,'alternatives.0.resume_at').selectOption({index:2})
  const first=await field(page,'alternatives.0.before_step').inputValue()
  await button(page,'Переместить шаг 2 вверх').click()
  await expect(field(page,'main_flow.1.action')).toHaveValue('Открыть')
  await expect(field(page,'alternatives.0.before_step')).toHaveValue(first)
  await button(page,'Убрать шаг 2').click()
  await expect(page.locator('#ed-error')).toContainText('другой шаг')
  expect(await page.evaluate(()=>document.body.scrollWidth<=innerWidth)).toBeTruthy()
})
