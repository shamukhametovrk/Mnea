// Driven by test_browser.py against docs view and a disposable training project.
const { chromium } = require('playwright')
const assert = require('node:assert/strict')
const { execFileSync } = require('node:child_process')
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

async function run() {
  const browser = await chromium.launch({
    executablePath: process.env.DOCS_CHROME || undefined,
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
    assert.deepEqual(errors, [])
  } finally {
    await browser.close()
  }
}
run().catch(error => { console.error(error); process.exitCode = 1 })
