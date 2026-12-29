import {readFileSync} from 'node:fs'
import {test,expect,host} from './fixture.js'

async function open(page,app,file,bytes){
  const record=app.r1.map['ART-001']
  Object.assign(record,{file,kind:'mockup',title:'Карточка на холсте'})
  const binary=Buffer.isBuffer(bytes)
  const content=binary?bytes.toString('base64'):bytes
  app.r1.assets[record.id]=content
  if(binary)await page.route('**/api/show?*',route=>{
    const query=new URL(route.request().url()).searchParams
    if(!query.has('asset')||query.get('arg')!==record.id)return route.fallback()
    return route.fulfill({json:{ok:true,revision:'r1',data:{id:record.id,encoding:'base64',content}}})
  })
  await page.goto(host+'#ART-001')
}

async function original(page,file,bytes){
  const event=page.waitForEvent('download')
  await page.getByRole('button',{name:'Скачать оригинал'}).click()
  const download=await event
  expect(download.suggestedFilename()).toBe(file)
  expect(readFileSync(await download.path()).equals(Buffer.from(bytes))).toBe(true)
}

for(const format of ['png','jpeg','webp']){
  test('Макет '+format+' можно увеличить и скачать без преобразования',async({page,app})=>{
    await page.setViewportSize({width:320,height:680})
    const data=await page.evaluate(type=>{
      const canvas=document.createElement('canvas')
      canvas.width=820
      canvas.height=400
      canvas.getContext('2d').fillRect(10,20,500,300)
      return canvas.toDataURL('image/'+type).split(',')[1]
    },format)
    const file='Экран.'+format.toUpperCase()
    const bytes=Buffer.from(data,'base64')
    await open(page,app,file,bytes)
    const image=page.getByRole('img',{name:'Карточка на холсте'})
    await expect(image).toBeVisible()
    await expect.poll(()=>image.evaluate(img=>img.naturalWidth)).toBe(820)
    const width=(await image.boundingBox()).width
    await page.getByLabel('Увеличить').press('Enter')
    expect((await image.boundingBox()).width).toBeGreaterThan(width)
    expect(await page.evaluate(()=>document.documentElement.scrollWidth)).toBeLessThanOrEqual(320)
    await original(page,file,bytes)
  })
}

test('HTML остаётся текстом, без выполнения скриптов и загрузки ресурсов',async({page,app})=>{
  const source='<img src="https://example.invalid/mockup"><script>document.title="Injected"</script>'
  await open(page,app,'Экран.html',source)
  await expect(page.locator('pre[data-preview]')).toHaveText(source)
  await expect(page.locator('main img,main script,iframe')).toHaveCount(0)
  await original(page,'Экран.html',source)
})

test('Локальный PDF можно перелистать с клавиатуры и закрыть',async({page,app})=>{
  await page.setViewportSize({width:320,height:680})
  await page.setContent('<h1 style="break-after:page">Первый экран</h1><h1>Второй экран</h1>')
  const bytes=await page.pdf()
  await open(page,app,'Экраны.pdf',bytes)
  await expect(page.getByRole('img',{name:'Страница 1 из 2'})).toBeVisible({timeout:15000})
  await page.getByLabel('Следующая страница').press('Enter')
  await expect(page.getByRole('img',{name:'Страница 2 из 2'})).toBeVisible()
  await expect(page.getByLabel('Следующая страница')).toBeDisabled()
  await page.getByLabel('Предыдущая страница').press('Enter')
  await expect(page.getByRole('img',{name:'Страница 1 из 2'})).toBeVisible()
  await expect(page.locator('main canvas')).toHaveCount(1)
  expect(await page.evaluate(()=>document.documentElement.scrollWidth)).toBeLessThanOrEqual(320)
  await original(page,'Экраны.pdf',bytes)
  await page.locator('a.row[href="#REQ-014"]').click()
  await expect(page.locator('.criteria')).toHaveCount(2)
  await expect.poll(()=>page.workers().length).toBe(0)
})

for(const [ext,bytes] of [
  ['fig',Buffer.from([0,255])],['pdf',Buffer.from('%PDF-1.4\n')],['jpg',Buffer.from('broken')],
  ['png',Buffer.from('89504e470d0a1a0a0000000d494844520000400000004000','hex')],
  ['webp',Buffer.from('524946460000000057454250565038580a00000000000000010000010000','hex')]
]){
  test('Оригинал доступен без предпросмотра '+ext,async({page,app})=>{
    await open(page,app,'Макет.'+ext,bytes)
    await expect(page.locator('main .empty')).toContainText('Скачайте оригинал',{timeout:15000})
    await expect(page.locator('main img,main canvas')).toHaveCount(0)
    await original(page,'Макет.'+ext,bytes)
  })
}

test('Контейнер показывает прямые материалы по группам без повторов и загрузки оригиналов',async({page,app})=>{
  const {map}=app.r1
  const container=map['ARCH-003']
  container.related_to=['ART-002','ART-003','GUIDE-001','REQ-014']
  for(const [id,kind,title,target] of [
    ['ART-002','mockup','Карточка на холсте',container.id],
    ['ART-003','openapi','Сохранение позиции',null],
    ['ART-004','mockup','Другая страница','REQ-014']
  ])map[id]={id,kind,title,file:id+'.png',related_to:target?[target]:[]}
  const requests=[]
  page.on('request',req=>{
    const url=new URL(req.url())
    if(url.pathname==='/api/show')requests.push(url.searchParams)
  })
  await page.goto(host+'#ARCH-003')
  const main=page.locator('main')
  for(const group of ['Взаимодействия','Макеты','Требования','Диаграммы','Контракты','Инструкции']){
    await expect(main.getByRole('heading',{name:group,exact:true})).toBeVisible()
  }
  await expect(main.getByRole('link',{name:/Карточка на холсте/})).toHaveCount(1)
  await expect(main.getByRole('link',{name:/Сохранение позиции/})).toHaveCount(1)
  await expect(main.getByText('Другая страница')).toHaveCount(0)
  expect(requests.some(p=>p.has('asset'))).toBeFalsy()
  const batches=requests.filter(p=>p.getAll('arg').some(id=>id.startsWith('ART-')))
  expect(batches).toHaveLength(1)
  expect(batches[0].get('at')).toBe('r1')
  expect(batches[0].getAll('arg').sort()).toEqual(['ART-001','ART-002','ART-003'])
})

test('Текстовый макет без предпросмотра открывается на найденной строке',async({page,app})=>{
  Object.assign(app.r1.map['ART-001'],{file:'canvas.txt',kind:'mockup'})
  app.r1.assets['ART-001']='Макет\nПеремещение карточки'
  await page.goto(host+'#ART-001?at=r1&field=%2Fasset&pos=2.13.8')
  await expect(page.locator('details.source[open] mark')).toHaveText('карточки')
})
