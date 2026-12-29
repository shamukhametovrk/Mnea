// Node.js, Playwright, Chromium. Uses an isolated temporary sample.
const {chromium} = require('playwright')
const {spawn} = require('node:child_process')
const path = require('node:path')
const {createInterface} = require('node:readline')
const assert = require('node:assert/strict')
async function main(){
  const server = spawn(process.env.PYTHON || 'python',['-B', path.join(__dirname,'web_probe.py')],
      {windowsHide:true,stdio:['pipe','pipe','inherit']})
  const lines=createInterface({input:server.stdout})[Symbol.asyncIterator]()
  const action=async name=>{server.stdin.write(name+'\n');assert.equal((await lines.next()).value,'ok')}
  let browser
  try {
    const url = (await lines.next()).value
    assert.match(url,/^http:\/\/127\.0\.0\.1:\d+\/$/)
    browser = await chromium.launch({headless:true,executablePath:process.env.CHROME || undefined,
      args:['--disable-background-networking','--no-first-run']})
    const page=await browser.newPage()
    page.setDefaultTimeout(8000)
    let navigations=0
    page.on('framenavigated',()=>navigations++)
    await page.goto(url+'#QST-001')
    await page.waitForFunction(()=>current===1)
    await action('plan')
    await page.waitForFunction(()=>unchanged>=1)
    assert.equal(await page.evaluate(()=>current),1)
    const started=Date.now()
    await action('apply')
    await page.waitForFunction(()=>current===2)
    console.log('apply => r2 on screen in',Date.now()-started,'ms at 1 s interval')
    await page.context().setOffline(true)
    await page.waitForFunction(()=>failures>0)
    await action('reopen')
    assert.equal(await page.evaluate(()=>current),2)
    await page.context().setOffline(false)
    await page.waitForFunction(()=>current===3)
    const frames=await page.evaluate(()=>snapshots)
    assert.deepEqual(frames.map(v=>v.seq),[1,2,3])
    for (const frame of frames) {
      assert.equal(frame.question.resolved_by==='REQ-021',frame.seq===2)
      assert.equal(frame.requirement.statement.includes('ровно один раз'), frame.seq===2)
    }
    assert.equal(navigations,1)
    assert.equal(page.url(),url+'#QST-001')
    assert.deepEqual(JSON.parse(await page.locator('main').innerText()),frames[2])
    console.log('OK: one navigation, no draft, three consistent snapshots, reconnect and route preserved.')
  } finally {
    server.stdin.end('quit\n')
    if(browser) await browser.close()
  }
}
main().catch(e=>{console.error(e);process.exitCode=1})
