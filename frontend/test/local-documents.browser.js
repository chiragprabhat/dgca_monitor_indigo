import assert from 'node:assert/strict'
import { mkdir } from 'node:fs/promises'
import { join } from 'node:path'
import { chromium } from 'playwright-core'
import { fixturePdf, original, revised } from './pdf-fixtures.js'

const base = process.env.DGCA_BROWSER_URL ?? 'http://127.0.0.1:5181'
const executablePath = process.env.DGCA_CHROME_PATH
const output = process.env.DGCA_SCREENSHOT_DIR
assert.ok(executablePath && output, 'Set DGCA_CHROME_PATH and DGCA_SCREENSHOT_DIR')
await mkdir(output, { recursive: true })

const browser = await chromium.launch({ executablePath, headless: true })
const authentication = process.env.DGCA_BROWSER_API_AUTH
const context = await browser.newContext({ viewport: { width: 1440, height: 1050 }, deviceScaleFactor: 1 })
const page = await context.newPage()
const errors = []
const forbidden = []
page.on('pageerror', error => errors.push(error.message))
page.on('request', request => {
  if (!['GET', 'HEAD'].includes(request.method()) || /\/api\/(?:compare(?:\/uploads|\/upload|get|\?)|search\?|jobs\/)/.test(request.url())) {
    forbidden.push(request.method() + ' ' + new URL(request.url()).pathname)
  }
})
if (authentication) await page.route('**/api/**', route => route.continue({
  headers: { ...route.request().headers(), authorization: 'Basic ' + authentication }
}))

const oldPdf = fixturePdf(original)
const newPdf = fixturePdf(revised)
const file = (name, buffer, mimeType = 'application/pdf') => ({ name, buffer, mimeType })
const screenshot = name => page.screenshot({ path: join(output, name + '.png'), fullPage: true, animations: 'disabled' })
const navigate = name => page.getByRole('button', { name, exact: true }).click()
const choose = (index, value) => page.locator('input[type=file]').nth(index).setInputFiles(value)
const expectText = async (text, scope = page) => { await scope.getByText(text, { exact: false }).first().waitFor({ state: 'visible' }) }
const search = async query => {
  await page.getByRole('searchbox').fill(query)
  await page.getByRole('button', { name: 'Search', exact: true }).click()
}
const readyCount = async count => {
  await page.waitForFunction(count => document.querySelectorAll('.pdf-file-heading .badge-success').length === count, count)
}

try {
  await Promise.all([
    page.waitForResponse(response => response.url().endsWith('/api/monitor/status') && response.ok()),
    page.goto(base)
  ])
  await navigate('Search in Documents')
  assert.equal(await page.getByRole('searchbox').count(), 0)
  await screenshot('01-search-empty')
  await choose(0, file('Reporting standard - original.pdf', oldPdf))
  await readyCount(1)
  await expectText('Executive summary')
  await expectText('2 pages')
  await screenshot('02-search-summary')
  await page.getByRole('button', { name: 'Hide Summary' }).click()
  await search('OPERATORS reports')
  await expectText('1 matching page')
  await search('"incident register" OR "operating weight"')
  await expectText('2 matching pages')
  assert.deepEqual(await page.locator('.pdf-result mark').allTextContents(), ['operating weight', 'incident register'])
  await page.getByRole('button', { name: 'View page text' }).last().click()
  await expectText('Supervisors must keep', page.locator('.pdf-page-text'))
  await screenshot('03-search-results')
  await search('"missing phrase"')
  await expectText('No matching text')
  await choose(0, file('Reporting standard - revised.pdf', newPdf))
  await readyCount(1)
  assert.equal(await page.getByRole('searchbox').inputValue(), '')
  await expectText('1,600 kg')
  await choose(0, file('invalid.txt', Buffer.from('not a PDF'), 'text/plain'))
  await expectText('Select a PDF file.')
  await choose(0, file('invalid.pdf', Buffer.from('not a valid PDF')))
  await expectText('valid PDF signature')
  await choose(0, file('broken.pdf', Buffer.from('%PDF-1.7\nbroken')))
  await expectText('could not be opened')
  await choose(0, file('Image-only sample.pdf', fixturePdf([null])))
  await expectText('No extractable text')
  assert.equal(await page.getByRole('searchbox').count(), 0)
  await page.getByRole('button', { name: 'Remove document' }).click()
  await expectText('Drag and drop a PDF here')
  await page.clock.setFixedTime(new Date('2026-01-01T10:00:00Z'))
  const dragData = await page.evaluateHandle(base64 => {
    const item = new File([Uint8Array.from(atob(base64), char => char.charCodeAt(0))], 'Dropped sample.pdf', { type: 'application/pdf' })
    const data = new DataTransfer()
    data.items.add(item)
    return data
  }, oldPdf.toString('base64'))
  await page.locator('.pdf-drop').dispatchEvent('drop', { dataTransfer: dragData })
  await readyCount(1)
  await page.clock.setFixedTime(new Date('2026-01-01T11:00:01Z'))
  await page.evaluate(() => window.dispatchEvent(new Event('focus')))
  await expectText('document expired after 60 minutes')
  assert.equal(await page.getByRole('searchbox').count(), 0)
  console.log('PASS search, summary, drag and drop, validation, scanned PDF, replacement, removal and controlled expiry')

  await navigate('Document Comparison')
  const run = page.getByRole('button', { name: 'Compare Documents' })
  assert.equal(await run.isDisabled(), true)
  await choose(0, file('Document A - original.pdf', oldPdf))
  await readyCount(1)
  assert.equal(await run.isDisabled(), true)
  await choose(1, file('Document B - revised.pdf', newPdf))
  await readyCount(2)
  await screenshot('04-comparison-ready')
  const summaryButtons = page.getByRole('button', { name: 'View Summary' })
  await summaryButtons.first().click()
  await summaryButtons.first().click()
  const summaries = page.locator('.pdf-summary')
  assert.equal(await summaries.count(), 2)
  assert.match(await summaries.nth(0).innerText(), /1,800 kg/)
  assert.match(await summaries.nth(1).innerText(), /1,600 kg/)
  await screenshot('05-comparison-summaries')
  const hideSummaries = page.getByRole('button', { name: 'Hide Summary' })
  await hideSummaries.first().click()
  await hideSummaries.first().click()
  await run.click()
  await expectText('Executive comparison summary')
  await expectText('30 days to 15 days')
  await expectText('must be completed sooner')
  assert.deepEqual(await page.locator('.pdf-stat-grid strong').allTextContents(), ['1', '1', '3', '2'])
  await screenshot('06-comparison-structured')
  await page.locator('summary').filter({ hasText: 'View Detailed Text Differences' }).click()
  await page.locator('.pdf-diff-added').first().waitFor()
  await screenshot('07-comparison-detailed-diff')
  await choose(1, file('Document B - identical.pdf', oldPdf))
  await readyCount(2)
  assert.equal(await page.locator('.pdf-executive').count(), 0)
  await run.click()
  await expectText('No substantive differences')
  await choose(0, file('invalid.pdf', Buffer.from('invalid')))
  await expectText('valid PDF signature')
  assert.equal(await run.isDisabled(), true)
  await choose(0, file('Restored original.pdf', oldPdf))
  await readyCount(2)
  await page.clock.setFixedTime(new Date('2026-01-01T12:00:02Z'))
  await page.evaluate(() => window.dispatchEvent(new Event('focus')))
  await expectText('document expired after 60 minutes')
  assert.equal(await run.isDisabled(), true)
  console.log('PASS two-document comparison, independent summaries, clause changes, reordered sections, text diff, identical files and expiry')

  await navigate('Search in Documents')
  const limit = 40 * 1024 * 1024
  const startXref = oldPdf.lastIndexOf('startxref')
  const largest = Buffer.concat([oldPdf.subarray(0, startXref), Buffer.alloc(limit - oldPdf.length, 32), oldPdf.subarray(startXref)])
  await choose(0, file('40 MiB boundary.pdf', largest))
  await readyCount(1)
  await expectText('40.0 MiB')
  await choose(0, file('Over the limit.pdf', Buffer.concat([largest, Buffer.from(' ')])))
  await expectText('up to 40 MiB')
  await navigate('Document Comparison')
  await page.setViewportSize({ width: 690, height: 950 })
  const panels = await page.locator('.pdf-doc-grid .pdf-upload').evaluateAll(items => items.map(item => item.getBoundingClientRect().top))
  assert.ok(panels[1] > panels[0], 'Comparison cards should stack on smaller screens')
  await page.setViewportSize({ width: 1440, height: 1050 })
  console.log('PASS 40 MiB boundary, oversized rejection and responsive upload cards')

  await page.getByRole('button', { name: 'CAR Section 8 in force' }).click()
  await expectText('Refresh from DGCA')
  const core = await page.evaluate(async () => Promise.all(
    ['/api/health', '/api/monitor/status', '/api/cars', '/api/settings', '/api/notifications/history', '/api/updates?limit=1'].map(async endpoint => {
      const response = await fetch(endpoint)
      return [endpoint, response.status]
    })
  ))
  assert.ok(core.every(([, status]) => status === 200), JSON.stringify(core))
  const reviewStatus = await page.evaluate(async () => {
    const { data } = await (await fetch('/api/updates?limit=1')).json()
    return data.length ? (await fetch('/api/updates/' + encodeURIComponent(data[0].id) + '/review-log')).status : null
  })
  assert.equal(reviewStatus, 200, 'Review history should remain readable')
  assert.equal(await page.getByText('Backend offline', { exact: true }).count(), 0)
  assert.deepEqual(forbidden, [])
  assert.deepEqual(errors, [])
  console.log('PASS real deployment-test app dashboard, CAR library, settings, notifications and request isolation')
} finally {
  await browser.close()
}
