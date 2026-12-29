// Driven by test_browser.py against mnea view and a disposable training project.
const { chromium } = require('playwright')
const assert = require('node:assert/strict')
const { execFileSync, spawn } = require('node:child_process')
const { createInterface } = require('node:readline')
const fs = require('node:fs')

const { url, exe, stage, names } = JSON.parse(fs.readFileSync(0, 'utf8'))
const origin = new URL(url).origin
const cli = (args, changes) => {
  const output = execFileSync(exe, [...args, '--json'], {
    encoding: 'utf8',
    timeout: 15000,
    input: changes ? JSON.stringify(changes) : undefined,
  })
  return JSON.parse(output)
}

async function checkLayout(page) {
  await page.evaluate(() => document.fonts.ready)
  const extra = await page.evaluate(() => document.documentElement.scrollWidth - innerWidth)
  assert.ok(extra <= 0, 'Page width exceeds viewport by ' + extra + 'px')
}

function publish(changes) {
  const plan = cli(['plan', '-'], {v: 1, base: cli(['status']).revision, changes})
  cli(['apply', plan.data.plan])
  return plan.data.assigned
}

async function diagram(page, name, labels) {
  const image = page.getByRole('img', { name, exact: true })
  await image.waitFor()
  const text = await image.evaluate(async img => {
    await img.decode()
    if (!img.naturalWidth || !img.naturalHeight) throw Error('Image has no size')
    // Verify labels in the actual displayed SVG, excluding hidden source text.
    const comma = img.currentSrc.indexOf(',')
    const raw = img.currentSrc.slice(comma + 1)
    const src = img.currentSrc.slice(0, comma).includes(';base64')
      ? new TextDecoder().decode(Uint8Array.from(atob(raw), ch => ch.charCodeAt(0)))
      : decodeURIComponent(raw)
    const svg = new DOMParser().parseFromString(src, 'image/svg+xml')
    return Array.from(svg.querySelectorAll('text, span')).map(t => t.textContent).join('\n')
  })
  for (const label of labels) assert.ok(text.includes(label), name + ' missing ' + label)
}

async function architecture(page) {
  const main = page.getByRole('main')
  await page.getByRole('navigation', { name: 'Документация' }).getByText('Архитектура').click()
  const context = page.getByRole('region', { name: 'Контекст' })
  await context.getByText('Владелец дневника').waitFor()
  await context.getByText('Личные заметки').click()
  const containers = page.getByRole('region', { name: 'Контейнеры' })
  await containers.getByText('Серверная часть').waitFor()
  assert.equal(((await containers.textContent()).match(/HTTPS/g) || []).length, 1)
  for (const width of [390, 320, 1400]) {
    await page.setViewportSize({ width, height: 850 })
    await checkLayout(page)
  }
  await containers.getByText('Веб-приложение').click()
  const linked = id => main.locator('a[href="#' + id + '"]')
  await linked(names['REQ-014']).waitFor()
  await linked('ART-001').click()
  await diagram(page, 'Сохранение положения карточки', ['Веб-приложение', 'Серверная часть'])
  const downloaded = page.waitForEvent('download')
  await main.getByRole('button', { name: 'Скачать оригинал' }).click()
  const file = await downloaded
  assert.equal(fs.readFileSync(await file.path(), 'utf8'), cli(['show', 'ART-001', '--asset']).data.content)
  await linked('ARCH-004').click()
  await main.getByRole('heading', { name: 'Серверная часть' }).waitFor()
  await linked('ART-001').click()
  await linked(names['REQ-014']).click()
  await main.getByRole('heading', { name: 'Перемещение карточек прошедших дней' }).waitFor()
  const search = page.getByRole('searchbox')
  const query = 'рабочей области'
  await search.fill(query)
  await search.press('Enter')
  await main.getByRole('link', { name: /Термин.*TERM-001/ }).first().waitFor()
  const ids = await main.locator('a[href^="#"]').evaluateAll(links => links.map(l => l.hash.slice(1).split('?')[0]))
  const expected = cli(['find', query, '--limit', '5']).data.items.map(i => i.id)
  assert.deepEqual(ids.slice(0, 5), expected)
  await main.locator('.rows a[href^="#TERM-001?"]').first().click()
  await main.locator('mark').first().waitFor()
  await main.locator('.pin').click()
  await main.getByRole('heading', { name: 'Упоминания' }).waitFor()
  await linked('UC-001').first().click()
  const term = linked('TERM-001').first()
  await term.focus()
  await term.press('Enter')
  await main.getByRole('heading', { name: 'Упоминания' }).waitFor()
}

async function searchLocations(page) {
  const query = async (words, id) => {
    const input = page.getByRole('searchbox')
    await input.fill(words)
    await input.press('Enter')
    const row = page.locator('main .rows a[href^="#'+id+'?"]')
    await row.waitFor()
    await row.click()
    const mark = page.locator('main mark').first()
    await mark.waitFor()
    return mark
  }
  const marked = await query('полностью закрывает', names['REQ-014'])
  assert.equal(await marked.textContent(), 'полностью закрывает')
  assert.equal(await marked.evaluate(m => m.closest('dd').dataset.field), '/acceptance_criteria/0/given')
  await page.locator('.pin').click()
  await page.locator('mark').waitFor({state:'detached'})
  const file = 'passages.md'
  const raw = '# Устав\r\n\r\nПеремещение разрешено.\r\n\r\n' +
      'Остальные условия.\r\n\r\n'.repeat(90) + '## Архив\r\n\r\n📌 Перемещение запрещено в архиве.\r\n'
  fs.writeFileSync(file,raw,{flag:'wx'})
  const source = publish([{op:'create',type:'SRC',set:{title:'Ограничения',file},attach:file}])[0].id
  const pinned = cli(['status']).revision
  const target = await query('Перемещение запрещено',source)
  assert.equal(await target.textContent(),'Перемещение запрещено')
  assert.equal(await target.evaluate(m=>!!m.closest('article')),true)
  const box = await target.boundingBox()
  assert.ok(box.y > 0 && box.y < 850, 'Target should be in view')
  assert.equal(new URLSearchParams(page.url().split('?')[1]).get('at'),pinned)
  fs.writeFileSync(file,'Перемещение снова разрешено.')
  publish([{op:'update',id:source,set:{file},attach:file}])
  await page.reload()
  await target.waitFor()
  assert.equal(await target.textContent(),'Перемещение запрещено')
  await page.locator('.pin').click()
  await page.locator('article').getByText('Перемещение снова разрешено.').waitFor()
  assert.equal(await page.locator('mark').count(),0)
  assert.equal(page.url().split('#')[1],source)
}

async function formats(page) {
  const samples = [
    ['sequence', 'sequence.puml', '@startuml\nAlice -> Bob: Ping\nBob --> Alice: Pong\n@enduml\n',
      ['Alice', 'Bob', 'Ping', 'Pong']],
    ['er', 'data.mmd', 'erDiagram\n    CLIENT ||--o{ BOOK : reads\n', ['CLIENT', 'BOOK']],
    ['class', 'classes.puml', '@startuml\nclass Book\nclass Reader\nReader --> Book\n@enduml\n',
      ['Book', 'Reader']],
    ['openapi', 'api.yaml', 'openapi: 3.0.3\ninfo:\n  title: Notes API\n  version: 1.0.0\npaths:\n  /notes:\n    get:\n      summary: Read notes\n      responses:\n        "200":\n          description: List of notes\n',
      /GET.*\/notes/],
    ['asyncapi', 'async.json', JSON.stringify({asyncapi: '2.6.0', info: {title:'Events',version:'1.0.0'},
      channels: {'notes/saved': {subscribe: {message:{name:'Saved',payload:{type:'string'}}}}}}),
      /notes\/saved/],
    ['other', 'unsupported.xyz', 'Not a diagram.', /Предпросмотр.*недоступен/],
  ]
  const assigned = publish(samples.map(([kind, file, body]) => {
    fs.writeFileSync(file, body, { flag: 'wx' })
    return { op: 'create', type: 'ART', set: {title: 'Example ' + file, kind, file}, attach: file }
  }))
  for (const {id, index} of assigned) {
    const [, file, body, expected] = samples[index]
    await page.goto(url.split('#')[0] + '#' + id)
    await page.getByRole('heading', {name: 'Example ' + file}).waitFor()
    if (Array.isArray(expected)) await diagram(page, 'Example ' + file, expected)
    else await page.getByText(expected).first().waitFor()
    const downloaded = page.waitForEvent('download')
    await page.getByRole('button', {name: 'Скачать оригинал'}).click()
    assert.equal(fs.readFileSync(await (await downloaded).path(), 'utf8'), body)
    await page.setViewportSize({ width: 390, height: 850 })
    await checkLayout(page)
    await page.setViewportSize({ width: 1400, height: 850 })
  }
}

async function history(page) {
  const main = page.getByRole('main')
  await page.getByRole('link', {name: 'О проекте'}).click()
  await main.getByRole('heading', {name: 'Личные заметки'}).waitFor()
  await main.getByRole('link', {name: 'История'}).click()
  await main.getByRole('heading', {name: 'История · BRD'}).waitFor()
  await main.getByRole('link', {name: 'Сравнить с предыдущей'}).first().click()
  await main.getByRole('heading', {name: 'Изменения'}).waitFor()
  assert.match(await main.innerText(), /КОНТРОЛЬНОЕ\s+ОБНОВЛЕНИЕ/)
  await main.getByRole('link', { name: 'Открыть до изменения' }).click()
  const pinned = main.getByRole('link', {name: /^(Прошлая|Закреплённая) редакция$/})
  await pinned.waitFor()
  assert.match(page.url(), /#BRD\?at=.+$/)
  const old = page.url()
  publish([{op: 'update', id: 'BRD', set: {body: '# НОВАЯ РЕДАКЦИЯ'}}])
  await page.waitForTimeout(1600)
  assert.equal(page.url(), old)
  assert.ok(!(await main.innerText()).includes('НОВАЯ РЕДАКЦИЯ'))
  await pinned.click()
  await main.getByRole('heading', {name: 'НОВАЯ РЕДАКЦИЯ'}).waitFor()
}

async function review(browser) {
  const plan = cli(['plan', '-'], {v:1,base:cli(['status']).revision,changes:[
    {op:'create',type:'REQ',set:{kind:'functional',title:'Возврат позиции',statement:'Владелец отменяет перемещение.',
      acceptance_criteria:[{given:'Макет открыт',when:'Нажата отмена',then:'Положение восстановлено'}]}},
    {op:'update',id:'BRD',set:{body:'# НОВАЯ РЕДАКЦИЯ С ОТМЕНОЙ'}}
  ]}).data.plan
  const proc=spawn(exe,['view','--plan',plan,'--no-open','--json'],{windowsHide:true})
  const page=await browser.newPage({viewport:{width:320,height:780}})
  page.setDefaultTimeout(8500)
  try {
    const line=await new Promise((resolve,reject)=>{
      createInterface({input:proc.stdout}).once('line',resolve)
      proc.once('exit',()=>reject(Error('Proposal process stopped')))
    })
    const link=JSON.parse(line).data.url
    assert.ok(!link.includes(plan))
    await page.goto(link)
    await page.locator('.difference').first().waitFor()
    await checkLayout(page)
    assert.equal(await page.locator('.difference:visible').count(),2)
    await page.getByLabel('Вид материала').selectOption({label:'FR · Функции'})
    assert.equal(await page.locator('.difference:visible').count(),1)
    const change=page.locator('.difference:visible')
    if(!await change.evaluate(item=>item.open))await change.locator('summary').click()
    assert.ok((await change.locator('.compare dt').allInnerTexts()).includes('Дано'))
    await page.getByRole('link',{name:'Открыть после изменения'}).click()
    await page.getByRole('heading',{name:'Возврат позиции'}).waitFor()
    await page.getByText('Предложенная версия').click()
    await page.locator('.difference:visible').first().waitFor()
    assert.equal(await page.getByLabel('Вид материала').inputValue(),'functional')
    cli(['apply',plan])
    publish([{op:'update',id:'BRD',set:{body:'# ЕЩЁ ПОЗЖЕ'}}])
    await page.getByText('Изменения сохранены').waitFor()
    const body=await page.locator('main').innerText()
    assert.ok(body.includes('С ОТМЕНОЙ')&&!body.includes('ЕЩЁ ПОЗЖЕ'))
    await checkLayout(page)
  } finally {
    proc.kill()
    await page.close()
  }
}

async function run() {
  const browser = await chromium.launch({
    executablePath: process.env.MNEA_CHROME || undefined,
    headless: true,
    args: ['--disable-background-networking'],
  })
  try {
    const errors = []
    const page = await browser.newPage({ viewport: { width: 1400, height: 850 }, reducedMotion: 'reduce' })
    page.setDefaultTimeout(10000)
    page.on('pageerror', error => errors.push(error.message))
    await page.route('**/*', route => {
      const target = new URL(route.request().url())
      if (target.origin === origin || ['blob:', 'data:'].includes(target.protocol)) {
        return route.continue()
      }
      errors.push('External resource ' + target.toString().slice(0, 120))
      return route.abort()
    })
    await page.goto(url)
    const before = cli(['show', 'BRD']).data.items[0].record.body
    await page.getByText(before.split(/\r?\n/)[0].replace(/^#\s+/, ''), { exact: false }).first().waitFor()
    for (const width of [1400, 390, 320]) {
      await page.setViewportSize({ width, height: 850 })
      await checkLayout(page)
    }
    await page.setViewportSize({ width: 1400, height: 850 })
    if (stage >= 2) {
      const previous = page.url()
      const marker = 'КОНТРОЛЬНОЕ ОБНОВЛЕНИЕ'
      const input = {
        v: 1,
        base: cli(['status']).revision,
        changes: [{ op: 'update', id: 'BRD', set: { body: before + '\n\n' + marker } }],
      }
      const plan = cli(['plan', '-'], input).data.plan
      // Leave at least one complete 1s polling period for detecting a leaked preview.
      await page.waitForTimeout(1600)
      assert.ok(!(await page.locator('body').innerText()).includes(marker))
      await page.evaluate(() => { window.acceptancePage = 42 })
      cli(['apply', plan])
      await page.getByText(marker, { exact: false }).first().waitFor()
      assert.equal(await page.evaluate(() => window.acceptancePage), 42, 'Page reloaded')
      assert.equal(page.url(), previous)
    }
    if (stage >= 4) {
      await architecture(page)
      await formats(page)
      await history(page)
      await page.goto(url)
      await searchLocations(page)
      await review(browser)
    }
    assert.deepEqual(errors, [])
  } finally {
    await browser.close()
  }
}
run().catch(error => { console.error(error); process.exitCode = 1 })
