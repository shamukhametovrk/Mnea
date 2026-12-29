import {test,expect,host} from './fixture.js'

test('Переход по строке в исходник, повторяющаяся фраза и снятие закрепления',async({page,app})=>{
  const id='SRC-001'
  app.r1.map[id].file='rules.md'
  app.r1.assets[id]='# Режимы\r\n\r\n📌 Режим\r\n\r\n📌 Режим\r\n'
  await page.setViewportSize({width:320,height:680})
  await page.goto(host+'#'+id+'?at=r1&field=%2Fasset&pos=5.3.5')
  const mark=page.locator('details.source[open] mark')
  await expect(mark).toHaveText('Режим')
  await expect(mark).toBeInViewport()
  expect(await mark.evaluate(el=>el.previousSibling.textContent.split('\n').length)).toBe(5)
  expect(await page.evaluate(()=>document.documentElement.scrollWidth)).toBeLessThanOrEqual(320)
  await page.locator('.pin').click()
  await expect(page.locator('mark')).toHaveCount(0)
  await expect(page).toHaveURL(host+'#'+id)
})

test('Подсветка сохраняет ссылку на термин и не ломает разметку',async({page,app})=>{
  app.r1.map.BRD.body='# Холст\n\nНа **холсте** можно рисовать.'
  await page.goto(host+'#BRD?at=r1&field=%2Fbody&pos=3.6.6')
  const mark=page.locator('article strong .term mark')
  await expect(mark).toHaveText('холсте')
  await mark.click()
  await expect(page).toHaveURL(host+'#TERM-001?at=r1')
})

test('Для совпадений в диаграммах открывается исходник, неверная позиция безопасна',async({page,app})=>{
  app.r1.assets['ART-001']='sequenceDiagram\nAlice->>Bob: Message'
  await page.goto(host+'#ART-001?at=r1&field=%2Fasset&pos=2.14.7')
  await expect(page.locator('details.source[open] mark')).toHaveText('Message')
  await page.goto(host+'#BRD?at=r1&field=%2Fbody&pos=99.2.2')
  await expect(page.locator('h1')).toHaveText('Личные заметки')
  await expect(page.locator('mark')).toHaveCount(0)
})

test('Документы, поиск, переходы и история',async({page,app})=>{
  app.r1.map.BRD.body+='\n### BR-001. Бизнес-требование\nПравило проекта\n'
  await page.goto(host+'#BRD')
  await expect(page.locator('h1')).toHaveText('Личные заметки')
  await expect(page.getByRole('link',{name:'Mnea',exact:true})).toHaveAttribute('href','#BRD')
  await expect(page.locator('.logo')).toHaveText('Mnea')
  await expect(page).toHaveTitle('Личные заметки · Mnea')
  await expect(page.locator('h3 a')).toHaveAttribute('href','#BR-001')
  const input=page.getByRole('searchbox')
  await input.fill('переместить карточку')
  await input.press('Enter')
  await page.getByText('Перемещение карточек прошедших дней',{exact:true}).click()
  await expect(page.locator('.criteria')).toHaveCount(2)
  await page.locator('.term').first().hover()
  await expect(page.getByRole('tooltip')).toHaveText('Рабочая область')
  await page.locator('.term').first().click()
  await expect(page.locator('h1')).toHaveText('Холст')
  await page.getByText('На вчерашнем холсте',{exact:true}).click()
  await expect(page.locator('.criteria')).toHaveCount(2)
  await page.locator('.history').click()
  await page.getByText('Сравнить с предыдущей').click()
  await expect(page.locator('.after')).toContainText('Новая редакция')
})

test('После смены редакции показывается полный снимок, история остаётся прежней',async({page,app})=>{
  await page.goto(host+'#REQ-014')
  await expect(page.locator('.criteria')).toHaveCount(2)
  app.r2.map['REQ-014'].title='Новое название'
  app.rev='r2'
  await expect(page.locator('h1')).toHaveText('Новое название')
  await page.goto(host+'#REQ-014?at=r1')
  await expect(page.locator('h1')).toHaveText('Перемещение карточек прошедших дней')
  delete app.r2.map['REQ-014']
  await page.locator('.pin').click()
  await expect(page.locator('h1')).toHaveText('Документ недоступен')
  await page.getByText('Посмотреть историю').click()
  await expect(page.locator('.event')).toHaveCount(1)
})

test('Разметка и внешние ссылки не загружают стороннее содержимое',async({page,app})=>{
  app.r1.map.BRD.body+='\n![Не загружать](https://example.invalid/file.png)\n\n<img src="https://example.invalid/not-loaded.png">\n\n[Недоступно](javascript:alert(0)) [Источник](https://example.org/)\n'
  await page.goto(host)
  await expect(page.locator('h1')).toBeVisible()
  await expect(page.locator('article img')).toHaveCount(0)
  await expect(page.locator('article a')).toHaveCount(1)
  await expect(page.locator('article a')).toHaveAttribute('href','https://example.org/')
})

test('При переходе на другой документ запоздавшие ответы отбрасываются',async({page,app})=>{
  await page.goto(host+'#BRD')
  await expect(page.locator('h1')).toBeVisible()
  let resolve
  const waiting=new Promise(done=>resolve=done)
  let release
  const hang=new Promise(done=>release=done)
  app.delay=async url=>{if(url.searchParams.get('arg')==='REQ-014'){resolve(); await hang}}
  await page.goto(host+'#REQ-014')
  await waiting
  await page.goto(host+'#UC-001')
  await expect(page.locator('h1')).toHaveText(app.r1.map['UC-001'].title)
  release()
  await expect(page.locator('h1')).toHaveText(app.r1.map['UC-001'].title)
})

test('На узких экранах доступны меню, поиск и вопросы',async({page,app})=>{
  await page.setViewportSize({width:320,height:700})
  await page.goto(host+'#REQ-014')
  await expect(page.locator('h1')).toBeVisible()
  expect(await page.evaluate(()=>document.documentElement.scrollWidth)).toBeLessThanOrEqual(320)
  await page.getByLabel('Открыть меню').click()
  await page.getByRole('link',{name:/Вопросы/}).click()
  await expect(page).toHaveURL(/#QST\?state=open$/)
  await expect(page.locator('.row')).toHaveCount(1)
})

test('Исчезновение или добавление одного поля сохраняет переходы к обеим редакциям',async({page,app})=>{
  app.diff=[
    {id:'QST-001',op:'update',fields:[{field:'resolved_by',after:'REQ-014'}]},
    {id:'REQ-014',op:'update',fields:[{field:'related_to',before:['UC-001']}]},
    {id:'BRL-003',op:'delete',fields:[{field:'title',before:'Снятое правило'},{field:'rule',before:'До изменения'}]},
  ]
  await page.goto(host+'#diff?from=r1&to=r2')
  await expect(page.locator('.change-line strong')).toHaveText(['BRL-003','REQ-014','QST-001'])
  await expect(page.locator('.change-op')).toHaveText(['Удалено','Изменено','Изменено'])
  await expect(page.locator('.actions a')).toHaveCount(5)
})

test('Обратный переход к решённому вопросу доступен без общей ссылки',async({page,app})=>{
  const question=app.r1.map['QST-001']
  delete question.related_to
  question.resolved_by='REQ-014'
  await page.goto(host+'#REQ-014')
  await page.locator('.row[href="#QST-001"]').click()
  await expect(page.getByRole('heading',{name:'Основание решения'})).toBeVisible()
  await page.locator('.row[href="#REQ-014"]').click()
  await expect(page.locator('.criteria')).toHaveCount(2)
})
