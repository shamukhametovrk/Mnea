import {test as base,expect} from '@playwright/test'
import {spawnSync,spawn} from 'node:child_process'
import {mkdtempSync,writeFileSync,rmSync} from 'node:fs'
import {tmpdir} from 'node:os'
import {resolve,join} from 'node:path'
import {once} from 'node:events'
import {createInterface} from 'node:readline'

const exe=process.env.MNEA_TEST_EXE&&resolve(process.env.MNEA_TEST_EXE)
const test=base.extend({
  project:async({page},use)=>{
    const dir=mkdtempSync(join(tmpdir(),'mnea-web-'))
    const processes=[]
    const options={cwd:dir,windowsHide:true}
    const cli=(args,payload)=>{
      const out=spawnSync(exe,[...args,'--json'],{...options,input:payload?JSON.stringify(payload):'',encoding:'utf8',timeout:20000})
      if(out.status!==0)throw Error(out.stdout+out.stderr)
      return JSON.parse(out.stdout)
    }
    async function open(args){
      const child=spawn(exe,[...args,'--no-open','--json'],options)
      processes.push(child)
      const lines=createInterface({input:child.stdout})
      const [first]=await once(lines,'line')
      const result=JSON.parse(first)
      if(!result.ok)throw Error(JSON.stringify(result.issues))
      return result.data.url
    }
    const key=()=>['--key',crypto.randomUUID()]
    const errors=[]
    if(process.env.MNEA_LIVE_DIST)await page.route('**/*',route=>{
      const path=new URL(route.request().url()).pathname
      if(path.startsWith('/api/'))return route.continue()
      return route.fulfill({path:join(process.env.MNEA_LIVE_DIST,path==='/'?'index.html':path)})
    })
    page.on('pageerror',e=>errors.push(e.message))
    try{
      const revision=cli(['init']).revision
      writeFileSync(join(dir,'screen.fig'),Buffer.from([0,1,254]))
      const propose=()=>{
        const changes=[
          {op:'create',as:'pin',type:'REQ',set:{kind:'functional',title:'Закрепление',statement:'Положение сохраняется'}},
          {op:'create',as:'case',type:'UC',set:{title:'Возврат',actor:'Владелец',goal:'Сохранить',main_flow:[{id:'S1',action:'Закрепить'}],related_to:['@pin']}},
          {op:'create',as:'mock',type:'ART',attach:'screen.fig',set:{title:'Макет холста',kind:'mockup',file:'screen.fig',related_to:['@pin']}}
        ]
        const plan=cli(['plan','-'],{v:1,base:revision,changes}).data.plan
        cli(['review','submit',plan,'--title','Положение карточек',...key()])
        return plan
      }
      await use({open,propose,cli,key,revision})
      expect(errors).toEqual([])
    }finally{
      for(const child of processes)if(child.exitCode===null&&child.signalCode===null){
        const exited=once(child,'exit')
        child.kill()
        await exited
      }
      rmSync(dir,{recursive:true,force:true,maxRetries:5})
    }
  }
})
test.skip(!exe,'Set MNEA_TEST_EXE to a freshly built Mnea binary')
const action=(p,name)=>p.getByRole('button',{name,exact:true})
const field=(p,path)=>p.locator('[data-path="'+path+'"]')

test('Scoped launch, filtered comment, return, restart, acceptance and lost reply',async({page,project})=>{
  const {open,propose,cli,key,revision}=project
  const v=propose()
  const link=await open(['review','link',v])
  await page.goto(link)
  await expect(page.locator('h1')).toHaveText('Положение карточек')
  expect(page.url()).not.toContain('launch=')
  await expect(page.locator('aside')).toBeHidden()
  await page.reload()
  const entry=page.locator('[data-key="@pin"]')
  await entry.locator('summary').click()
  await entry.getByText('Открыть после изменения').click()
  await expect(page.locator('h1')).toHaveText('Закрепление')
  await page.getByText('К предложению').click()
  await page.getByLabel('Вид материала').selectOption('functional')
  await action(page,'Комментировать весь пакет').click()
  await page.locator('#comment-text').fill('Мой ввод')
  const initial=cli(['review','show',v]).data
  cli(['review','comment',v,'--target','@case','--text','Только здесь','--if-seen',initial.stamp,...key()])
  const accept=page.getByRole('button',{name:/Принять и опубликовать/})
  await expect(accept).toBeDisabled({timeout:6000})
  await action(page,'Показать новое').click()
  await expect(page.getByText('Только здесь',{exact:true}).first()).toBeVisible()
  await expect(page.locator('#comment-text')).toHaveValue('Мой ввод')
  await expect(page.getByLabel('Вид материала')).toHaveValue('functional')
  await action(page,'Вернуть на доработку').click()
  await page.getByRole('checkbox',{name:'Только здесь'}).check()
  await action(page,'Вернуть пакет').click()
  await expect(page.locator('.review-meta')).toContainText('На доработке')
  const returned=cli(['review','show',v]).data
  const changes=cli(['review','source',v]).data.changes
  changes[0].set.statement='Сохранить на этом холсте'
  const plan=cli(['plan','-','--from-version',v,'--if-seen',returned.stamp,...key()],{v:2,base:revision,changes}).data.plan
  cli(['review','replace',v,plan,'--if-seen',returned.stamp,...key()])
  await page.reload()
  await expect(page.locator('.review-meta')).toContainText('Заменено')
  await expect(page.getByText('Новая версия')).toHaveCount(0)
  await page.goto(await open(['web']))
  await page.getByRole('link',{name:'Изменения'}).click()
  await page.getByText('Положение карточек').click()
  const attempts=[]
  await page.route('**/api/v2/reviews/'+plan,async route=>{
    const req=route.request()
    if(req.method()==='POST'){
      attempts.push(req.headers()['idempotency-key'])
      if(attempts.length===1){await route.fetch();return route.abort()}
    }
    return route.continue()
  })
  await accept.click()
  await expect(page.locator('.review-meta')).toContainText('Опубликовано')
  expect(attempts.length).toBe(2)
  expect(attempts[1]).toBe(attempts[0])
  expect(cli(['history']).data.items.length).toBe(2)
  expect(cli(['show','ART-001']).data.items[0].record.related_to).toEqual(['REQ-001'])
  await page.getByText('Открыть публикацию').click()
  await action(page,'Комментировать весь пакет').click()
  await page.locator('#comment-text').fill('Из истории')
  await action(page,'Отправить комментарий').click()
  await expect(page.locator('.note-text p')).toHaveText('Из истории')
})

test('Owner corrects a proposal, saving the package in one revision',async({page,project})=>{
  const {open,propose,cli}=project
  const v=propose()
  await page.goto(await open(['web']))
  await page.getByRole('link',{name:'Изменения'}).click()
  await page.getByText('Положение карточек').click()
  await action(page,'Исправить самому').click()
  await field(page,'statement').fill('Сохранить на этом холсте')
  await action(page,'Проверить изменения').click()
  await expect(page.locator('.difference')).toHaveCount(3)
  await action(page,'Сохранить').click()
  await expect(page.locator('h1')).toHaveText('Закрепление')
  expect(cli(['review','show',v]).data.state).toBe('superseded')
  expect(cli(['history']).data.items.length).toBe(2)
  expect(cli(['show','REQ-001']).data.items[0].record.statement).toBe('Сохранить на этом холсте')
  expect(cli(['show','ART-001','--asset']).data.content).toBe('AAH+')
})

const commitDraft=async(page)=>{
  await action(page,'Проверить изменения').click()
  await expect(page.locator('.difference').first()).toBeVisible()
  await action(page,'Сохранить').click()
  await expect(page).toHaveURL(/saved=true/)
}
const visit=async(page,hash)=>{
  await page.evaluate(h=>{location.hash=h},hash)
  await expect(page.locator('[data-editor]')).toBeVisible()
}
test('Create all REQ kinds and BR, delete a section, then restore it without rolling back BRD',async({page,project})=>{
  const {open,cli}=project
  await page.goto(await open(['web']))
  await expect(page.locator('h1')).toBeVisible()
  for(const [index,kind] of ['functional','quality','data','constraint','interface'].entries()){
    await visit(page,'#edit?type=REQ')
    await field(page,'kind').selectOption(kind)
    await field(page,'title').fill('Вариант '+index)
    await field(page,'statement').fill('Условие '+index)
    await commitDraft(page)
    expect(cli(['show','REQ-00'+(index+1)]).data.items[0].record.kind).toBe(kind)
  }
  await visit(page,'#edit?type=BR')
  await field(page,'title').fill('Область действия')
  await field(page,'body').fill('На одном холсте.')
  await commitDraft(page)
  expect(cli(['show','BR-001']).data.items[0].record.title).toContain('Область действия')
  await visit(page,'#edit?id=BR-001')
  await action(page,'Удалить').click()
  await commitDraft(page)
  await expect(page.locator('.history')).toBeVisible()
  await page.locator('.history').click()
  await page.getByText('Сравнить с предыдущей').first().click()
  await page.getByRole('link',{name:/Восстановить раздел/}).click()
  await commitDraft(page)
  expect(cli(['show','BR-001']).data.items[0].record.body).toContain('На одном холсте.')
})

test('Mixed draft, Markdown, question, architecture and uploaded ART are accessible from CLI',async({page,project})=>{
  const {open,cli}=project
  await page.goto(await open(['web']))
  await expect(page.locator('h1')).toBeVisible()
  await visit(page,'#edit?type=TERM')
  await field(page,'title').fill('День')
  await field(page,'definition').fill('Период')
  await action(page,'Добавить в пакет').click()
  await action(page,'Требование').click()
  await field(page,'title').fill('Переход')
  await field(page,'statement').fill('Сменить день')
  await action(page,'Добавить связь').click()
  await page.locator('[data-ed=pick]').filter({hasText:'День'}).click()
  await action(page,'Отложить').click()
  await expect(page.locator('h1')).toHaveText('Черновики')
  await page.reload()
  await page.getByRole('link',{name:/День/}).click()
  await commitDraft(page)
  expect(cli(['show','REQ-001']).data.items[0].record.related_to).toEqual(['TERM-001'])
  await visit(page,'#edit?type=GUIDE')
  await field(page,'title').fill('Порядок')
  await field(page,'body').fill('Пример **инструкции**')
  await commitDraft(page)
  expect(cli(['show','GUIDE-001']).data.items[0].record.body).toContain('**инструкции**')
  await visit(page,'#edit?type=QST')
  await field(page,'question').fill('Что делать?')
  await commitDraft(page)
  await visit(page,'#edit?id=QST-001')
  await page.locator('[data-mode=question]').selectOption('resolved_by')
  await page.locator('[data-arg=resolved_by]').click()
  await page.locator('[data-ed=pick]').filter({hasText:'Переход'}).click()
  await commitDraft(page)
  expect(cli(['show','QST-001']).data.items[0].record.resolved_by).toBe('REQ-001')
  await visit(page,'#edit?type=ARCH')
  await field(page,'kind').selectOption('system')
  await field(page,'title').fill('Холст')
  await field(page,'description').fill('Система')
  await commitDraft(page)
  await visit(page,'#edit?type=ARCH')
  await field(page,'kind').selectOption('container')
  await field(page,'title').fill('Клиент')
  await field(page,'description').fill('Браузер')
  await page.locator('[data-arg=system]').click()
  await page.locator('[data-ed=pick]').filter({hasText:'Холст'}).click()
  await commitDraft(page)
  expect(cli(['show','ARCH-002']).data.items[0].record.system).toBe('ARCH-001')
  await visit(page,'#edit?type=ART')
  await field(page,'title').fill('Макет')
  await page.locator('[data-upload]').setInputFiles({name:'screen.fig',mimeType:'application/octet-stream',buffer:Buffer.from([1,2,3,255])})
  await action(page,'Скачать оригинал').waitFor()
  await action(page,'Добавить связь').click()
  await page.locator('[data-ed=pick]').filter({hasText:'Клиент'}).click()
  await commitDraft(page)
  expect(cli(['show','ART-001','--asset']).data.content).toBe('AQID/w==')
  expect(cli(['show','ART-001']).data.items[0].record.related_to).toEqual(['ARCH-002'])
})

test('History comments after a direct edit survive switching tabs and explicit refresh',async({page,context,project})=>{
  const {open,cli}=project
  await page.goto(await open(['web']))
  await expect(page.locator('h1')).toBeVisible()
  await visit(page,'#edit?type=BRL')
  await field(page,'title').fill('Заметка')
  await field(page,'rule').fill('Правило заметки')
  await commitDraft(page)
  const revision=cli(['status']).revision
  const history=async p=>{
    await p.locator('.history').click()
    await p.getByText('Сравнить с предыдущей').first().click()
    await expect(p.locator('.difference')).toHaveCount(1)
  }
  await history(page)
  await action(page,'Комментировать').click()
  await page.locator('#comment-text').fill('Первая вкладка')
  await page.reload()
  await expect(page.locator('#comment-text')).toHaveValue('Первая вкладка')
  const second=await context.newPage()
  await second.goto(await open(['web']))
  await second.getByRole('link',{name:'Бизнес-правила'}).click()
  await second.getByText('Заметка',{exact:true}).click()
  await history(second)
  await action(second,'Комментировать').click()
  await second.locator('#comment-text').fill('Другая вкладка')
  await action(second,'Отправить комментарий').click()
  await expect(second.locator('.note-text p')).toHaveText('Другая вкладка')
  await page.bringToFront()
  await action(page,'Показать новое').click()
  await expect(page.locator('#comment-text')).toHaveValue('Первая вкладка')
  await action(page,'Отправить комментарий').click()
  await expect(page.locator('.note-text p')).toHaveText(['Другая вкладка','Первая вкладка'])
  await page.reload()
  await expect(page.locator('.note-text p')).toHaveCount(2)
  await action(page,'Ответить').first().click()
  await page.locator('#comment-text').fill('Уточнение')
  await action(page,'Отправить комментарий').click()
  await expect(page.locator('.reply p')).toHaveText('Уточнение')
  await action(page,'Снять замечание').first().click()
  await expect(page.getByText('Замечание снято')).toHaveCount(1)
  expect(cli(['status']).revision).toBe(revision)
  expect(cli(['discussion','show',revision]).data.comments.map(c=>c.target)).toEqual(Array(3).fill('BRL-001'))
  await second.close()
})

test('A rejected source cannot be published from an older checked editor tab',async({page,project})=>{
  const {open,propose,cli,revision,key}=project
  const v=propose()
  await page.goto(await open(['web']))
  await page.getByRole('link',{name:'Изменения'}).click()
  await page.getByText('Положение карточек').click()
  await action(page,'Исправить самому').click()
  await field(page,'statement').fill('Черновик владельца')
  await action(page,'Проверить изменения').click()
  await expect(action(page,'Сохранить')).toBeVisible()
  const source=cli(['review','show',v]).data
  cli(['review','decide',v,'reject','--if-seen',source.stamp,...key()])
  await action(page,'Сохранить').click()
  await expect(page.locator('#ed-error')).toBeVisible()
  expect(cli(['status']).revision).toBe(revision)
  expect(cli(['review','show',v]).data.state).toBe('rejected')
  expect(cli(['draft','list']).data.items.length).toBe(1)
})
