import {test,expect,host} from './fixture.js'

test('В заголовках и связанных материалах видны виды карточек и точные названия',async({page,app})=>{
  const m=app.r1.map
  m['REQ-014'].related_to=['ARCH-002','TERM-001']
  m['ARCH-002'].kind='system'
  m['REQ-014'].kind='constraint'
  m['TERM-001'].title=m['ARCH-002'].title='День'
  await page.setViewportSize({width:320,height:680})
  await page.goto(host+'#REQ-014')
  await expect(page.locator('.document-type')).toContainText('Ограничение')
  await expect(page.locator('.row[href="#ARCH-002"] .material')).toHaveText('Система')
  await expect(page.locator('.row[href="#TERM-001"] .material')).toHaveText('Термин')
  expect(await page.evaluate(()=>document.documentElement.scrollWidth)).toBeLessThanOrEqual(320)
})

test('Виды, скрытые последствия, связи, изменения UC и возврат в сравнение',async({page,app})=>{
  const req={id:'REQ-014',kind:'functional',title:'Закрепление карточки'}
  const uc={id:'UC-001',title:'Вход'}
  const old=[{id:'a',action:'Начало'},{id:'b',action:'Конец'}]
  app.diff=[
    {id:req.id,op:'update',before_item:req,after_item:req,fields:[{field:'related_to',before:['TERM-001','BRL-003'],after:['TERM-001']}]},
    {id:uc.id,op:'update',before_item:uc,after_item:uc,fields:[{field:'main_flow',before:old,after:[old[0],{id:'c',action:'Вставка'},old[1]]}]},
    {id:'GUIDE-001',op:'delete',before_item:{id:'GUIDE-001',title:'Руководство'},fields:[{field:'body',before:'Текст'}]},
    {id:'REQ-023',op:'restore',after_item:{id:'REQ-023',kind:'quality',title:'Доступность'},fields:[]}
  ]
  await page.setViewportSize({width:320,height:680})
  await page.goto(host+'#diff?from=r1&to=r2')
  const list=page.locator('.difference')
  await expect(list.locator('.material')).toHaveText(['Use Case','FR · Функции','NFR · Качество','Инструкция'])
  await expect(list.locator('.change-op')).toHaveText(['Изменено','Изменено','Восстановлено','Удалено'])
  await page.getByLabel('Вид материала').selectOption('UC')
  await expect(page.locator('.difference:visible')).toHaveCount(1)
  await expect(page.locator('[data-total]')).toContainText('Скрыто 3')
  await expect(page.getByText('Удаляемые связи')).toBeVisible()
  const ucRow=page.locator('[data-key="UC-001"]')
  await ucRow.locator('summary').click()
  await expect(ucRow).toContainText('Вставка')
  await expect(ucRow).not.toContainText('Конец')
  expect(await page.evaluate(()=>document.documentElement.scrollWidth)).toBeLessThanOrEqual(320)
  await ucRow.getByText('Открыть после изменения').click()
  await expect(page.locator('h1')).toBeVisible()
  await page.goBack()
  await expect(ucRow.locator('summary')).toBeFocused()
  await expect(ucRow.locator('.difference-body')).toBeVisible()
  await expect(page.getByLabel('Вид материала')).toHaveValue('UC')
  await page.getByLabel('Вид материала').selectOption('')
  await page.getByLabel('Действие').selectOption('delete')
  await expect(page.locator('.difference:visible .actions a')).toHaveAttribute('href','#GUIDE-001?at=r1')
})

test('История открывает удаление в родительской редакции и показывает один BRD',async({page,app})=>{
  app.history=[{revision:'r2',parent:'r1',time:'2026-12-29T10:30:00Z',ids:['BRD','BR-001','REQ-014'],changes:[
    {id:'BRD',op:'update',after_item:{title:'Продукт'}},
    {id:'BR-001',op:'update',after_item:{title:'Раздел'}},
    {id:'REQ-014',op:'delete',before_item:{title:'Старая формулировка',kind:'functional'}}
  ]}]
  await page.goto(host+'#history')
  await expect(page.locator('.event .change-line')).toHaveCount(2)
  await expect(page.locator('.event .change-line').last()).toHaveAttribute('href','#REQ-014?at=r1')
  await expect(page.locator('.event .change-line').last()).toContainText('Старая формулировка')
})
