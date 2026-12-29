import {test,expect,host} from './fixture.js'
const open=async (page,app,name,kind,text)=>{
  const doc=app.r1.map['ART-001']
  doc.file=name
  doc.kind=kind
  app.r1.assets[doc.id]=text
  await page.goto(host+'#ART-001')
}
const visibleDiagram=async page=>{
  const img=page.locator('.diagram img')
  await expect(img).toBeVisible({timeout:15000})
  await expect.poll(()=>img.evaluate(i=>i.naturalWidth)).toBeGreaterThan(0)
}
test('Контекст C4, система, общий артефакт и обратная связь',async({page,app})=>{
  await page.goto(host+'#ARCH')
  await expect(page.locator('.node')).toHaveCount(2)
  await expect(page.locator('.edges polyline')).toHaveCount(1)
  await page.locator('.node[href="#ARCH-001"]').click()
  await expect(page.locator('.node')).toHaveCount(3)
  await expect(page.locator('.edges polyline')).toHaveCount(2)
  await expect(page.locator('.edge-label')).toContainText(['Перемещает','Передаёт'])
  await page.locator('.node[href="#ARCH-003"]').click()
  await expect(page.locator('h1')).toHaveText('Веб-приложение')
  await page.locator('a.row[href="#ART-001"]').click()
  await visibleDiagram(page)
  await page.locator('a.row[href="#ARCH-004"]').click()
  await expect(page.locator('h1')).toHaveText('Серверная часть')
  await page.locator('a.row[href="#ART-001"]').click()
  await visibleDiagram(page)
  await page.locator('a.row[href="#REQ-014"]').click()
  await expect(page.locator('.criteria')).toHaveCount(2)
})
test('Диаграмма PlantUML',async({page,app})=>{
  await open(page,app,'example.puml','class','@startuml\nclass Owner\nclass Note\nOwner --> Note\n@enduml')
  await visibleDiagram(page)
})
test('Последовательность PlantUML',async({page,app})=>{
  await open(page,app,'example.puml','sequence','@startuml\nВладелец -> Диалог: Сохранить запись\n@enduml')
  await visibleDiagram(page)
})
test('Модель данных Mermaid',async({page,app})=>{
  await open(page,app,'model.mmd','er','erDiagram\nOwner ||--o{ Note : creates')
  await visibleDiagram(page)
})
test('Контракт OpenAPI в YAML',async({page,app})=>{
  await open(page,app,'api.yaml','openapi','openapi: 3.1.0\ninfo:\n  title: Редактор\n  version: 1.0.0\npaths:\n  /notes:\n    get:\n      responses:\n        "200":\n          description: "Список заметок"')
  await page.locator('.contract > summary').first().click()
  await expect(page.locator('.contract').first()).toContainText('Список заметок')
})
test('Контракт AsyncAPI в JSON',async({page,app})=>{
  await open(page,app,'pub.json','asyncapi',JSON.stringify({asyncapi:'3.0.0',info:{title:'События'},channels:{notes:{address:'notes.created'}}}))
  await expect(page.locator('.contract').first()).toContainText('notes.created')
})
for(const [ext,input] of [['mmd','invalid !'],['puml','@startuml\n!include https://example.invalid/inject.puml\n@enduml'],['mmd','flowchart TD\nclick A "https://example.invalid/external"']]){
  test('Некорректный или небезопасный материал — '+input.slice(0,16),async({page,app})=>{
    await open(page,app,'example.'+ext,'sequence',input)
    await expect(page.locator('.empty')).toBeVisible()
    await page.locator('.source summary').click()
    await expect(page.locator('.source pre')).toHaveText(input)
    await page.locator('a.row[href="#REQ-014"]').click()
    await expect(page.locator('.criteria')).toHaveCount(2)
  })
}

test('По умолчанию выбрана система с контейнерами, явный выбор имеет приоритет',async({page,app})=>{
  const external={id:'ARCH-005',kind:'system',title:'Платёжный шлюз',description:'Обрабатывает платежи',interactions:[{target:'ARCH-001',label:'Выплата'}]}
  app.r1.map={[external.id]:external,...app.r1.map}
  await page.goto(host+'#ARCH')
  await expect(page.locator('.node.core')).toContainText('Личные заметки')
  await expect(page.locator('.node')).toHaveCount(3)
  await page.goto(host+'#ARCH?system=ARCH-005')
  await expect(page.locator('.node.core')).toContainText('Платёжный шлюз')
  await expect(page.locator('.node')).toHaveCount(2)
})

test('На телефоне контейнеры доступны с клавиатуры, масштаб сохраняется при публикации',async({page,app})=>{
  await page.setViewportSize({width:360,height:780})
  await page.goto(host+'#ARCH-001')
  await expect(page.locator('.node')).toHaveCount(3)
  await page.getByLabel('Увеличить').click()
  const zoom=await page.locator('.diagram').evaluate(d=>d.style.transform)
  app.r2.map['ARCH-003'].title='Обновлённый клиент'
  app.rev='r2'
  await expect(page.locator('.node.core').first()).toContainText('Обновлённый клиент')
  expect(await page.locator('.diagram').evaluate(d=>d.style.transform)).toBe(zoom)
  expect(await page.evaluate(()=>document.documentElement.scrollWidth)).toBeLessThanOrEqual(360)
  await page.locator('.node[href="#ARCH-003"]').press('Enter')
  await expect(page.locator('h1')).toHaveText('Обновлённый клиент')
})
