import {test,expect,host} from './fixture.js'

test('Документы, поиск, переходы и история',async({page,app})=>{
  app.r1.map.BRD.body+='\n### BR-001. Бизнес-требование\nПравило проекта\n'
  await page.goto(host+'#BRD')
  await expect(page.locator('h1')).toHaveText('Личные заметки')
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
    {id:'QST-001',fields:[{field:'resolved_by',after:'REQ-014'}]},
    {id:'REQ-014',fields:[{field:'related_to',before:['UC-001']}]},
    {id:'BRL-003',fields:[{field:'title',before:'Снятое правило'},{field:'rule',before:'До изменения'}]},
  ]
  await page.goto(host+'#diff?from=r1&to=r2')
  await expect(page.locator('h2')).toHaveText(['QST-001','REQ-014','BRL-003 · удалено'])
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
