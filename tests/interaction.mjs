import { chromium } from 'playwright-core';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import assert from 'node:assert/strict';

const EXE = process.env.CHROME_PATH || 'C:/Program Files/Google/Chrome/Application/chrome.exe';
const base = pathToFileURL(path.resolve('index.html')).href;
const browser = await chromium.launch({ executablePath: EXE, headless: true });
const context = await browser.newContext({ viewport: { width: 1440, height: 1000 } });
const page = await context.newPage();
const errors = [];
page.on('console', m => { if (m.type() === 'error') errors.push('console: ' + m.text()); });
page.on('pageerror', e => errors.push('pageerror: ' + e.message));
const results = [];
async function step(name, fn) {
  try { await fn(); results.push(['PASS', name]); console.log('PASS', name); }
  catch (e) { results.push(['FAIL', name, e.message]); console.log('FAIL', name, '\n   ', e.message); }
}
const wait = ms => page.waitForTimeout(ms);

await page.goto(base, { waitUntil: 'load' });
await wait(500);

await step('home renders hero, board and stage map', async () => {
  assert.match(await page.locator('h1').innerText(), /真正学通/);
  assert.equal(await page.locator('.stack-layer').count(), 6);
  assert.equal(await page.locator('.stage-card').count(), 6);
  assert.equal(await page.locator('.bridge-card').count(), 3);
  assert.ok(await page.locator('.symptom-item').count() >= 8);
});

await step('stack layer click updates detail', async () => {
  await page.locator('[data-stack-layer="subsystem"]').click();
  assert.match(await page.locator('#board-detail').innerText(), /外设子系统|外设/);
  assert.equal(await page.locator('[data-stack-layer="subsystem"]').getAttribute('aria-pressed'), 'true');
});

await step('search modal opens, finds results, keyboard opens a result', async () => {
  await page.locator('[data-open-search]').first().click();
  await page.locator('.search-input').fill('DMA');
  await wait(250);
  assert.ok(await page.locator('.search-result').count() >= 1, 'expected DMA search results');
  await page.keyboard.press('Escape');
  assert.equal(await page.locator('#search-overlay').count(), 0);
  await page.keyboard.press('Control+k');
  await page.locator('.search-input').fill('probe');
  await wait(250);
  assert.ok(await page.locator('.search-result').count() >= 1, 'expected probe search results');
  const href = await page.locator('.search-result').first().getAttribute('href');
  await page.keyboard.press('Enter');
  await wait(700);
  assert.equal(await page.evaluate(() => location.hash), href);
  assert.ok((await page.locator('h1').innerText()).length > 4);
});

await step('theme toggles and persists across reload', async () => {
  const before = await page.locator('html').getAttribute('data-theme');
  await page.locator('[data-theme-toggle]').click();
  const after = await page.locator('html').getAttribute('data-theme');
  assert.notEqual(before, after);
  await page.reload({ waitUntil: 'load' });
  await wait(400);
  assert.equal(await page.locator('html').getAttribute('data-theme'), after);
  await page.locator('[data-theme-toggle]').click();
});

await step('roadmap resets scroll and shows routes/weeks', async () => {
  await page.goto(base, { waitUntil: 'load' });
  await wait(400);
  await page.evaluate(() => window.scrollTo(0, 2500));
  await wait(150);
  await page.locator('.sidebar a[href="#/roadmap"]').first().click();
  await wait(550);
  assert.equal(await page.evaluate(() => location.hash), '#/roadmap');
  assert.ok(await page.evaluate(() => window.scrollY) < 50, 'roadmap should be at top');
  assert.ok(await page.locator('.route-choose').count() === 3);
  assert.ok(await page.locator('.week-row').count() === 16);
  assert.ok(await page.locator('.rm-stage').count() === 6);
  assert.ok(await page.locator('#page-toc-slot .page-toc a').count() >= 4);
});

await step('roadmap anchor from home route card scrolls to route', async () => {
  await page.goto(base, { waitUntil: 'load' });
  await wait(400);
  await page.evaluate(() => window.scrollTo(0, 2600));
  await page.locator('.route-card').first().click();
  await wait(700);
  const y = await page.evaluate(() => window.scrollY);
  assert.ok(y > 500, 'expected anchored scroll, got ' + y);
  assert.match(await page.evaluate(() => location.hash), /^#\/roadmap#route-/);
});

await step('chapter page: content, TOC, quiz, completion and persistence', async () => {
  await page.goto(base + '#/chapter/05-kernel-module', { waitUntil: 'load' });
  await wait(500);
  assert.match(await page.locator('h1').innerText(), /内核源码与模块/);
  assert.ok(await page.locator('#doc-body h2').count() >= 4);
  assert.ok(await page.locator('#toc-rail-inner .toc-list a').count() >= 4);
  assert.ok(await page.locator('.codeblock').count() >= 3);
  assert.ok(await page.locator('.callout').count() >= 3);
  assert.ok(await page.locator('.doc-sources .source-foot-list > li').count() >= 4);
  assert.ok(await page.locator('.quiz-item').count() >= 3);
  await page.locator('.quiz-item').first().locator('.quiz-option').first().click();
  await page.locator('.quiz-item').first().locator('[data-quiz-check]').click();
  assert.equal(await page.locator('.quiz-item').first().locator('.quiz-feedback').isVisible(), true);
  assert.match(await page.locator('[data-quiz-score]').innerText(), /已核对/);
  const btn = page.locator('[data-complete-chapter="05-kernel-module"]').first();
  await btn.click();
  assert.match(await page.locator('#side-progress-slot').innerText(), /1 \/ 30/);
  const stored = await page.evaluate(() => JSON.parse(localStorage.getItem('el-manual:progress:v1')));
  assert.deepEqual(stored.completedChapters, ['05-kernel-module']);
  await page.reload({ waitUntil: 'load' });
  await wait(500);
  assert.equal(await page.locator('[data-complete-chapter="05-kernel-module"]').first().getAttribute('aria-pressed'), 'true');
  await page.locator('[data-complete-chapter="05-kernel-module"]').first().click();
  assert.match(await page.locator('#side-progress-slot').innerText(), /0 \/ 30/);
});

await step('TOC link scrolls and updates hash', async () => {
  await page.goto(base + '#/chapter/01-map', { waitUntil: 'load' });
  await wait(500);
  const link = page.locator('#toc-rail-inner .toc-list a').nth(1);
  const id = await link.getAttribute('data-anchor');
  await link.click();
  await wait(700);
  assert.equal(await page.evaluate(() => window.scrollY) > 100, true);
  assert.match(decodeURIComponent(await page.evaluate(() => location.hash)), new RegExp('h=' + id));
});

await step('source filter works and citation focus opens source card', async () => {
  await page.goto(base + '#/sources', { waitUntil: 'load' });
  await wait(400);
  const chipText = await page.locator('#source-filters').innerText();
  assert.ok(!chipText.includes('undefined'), 'filter labels must not be undefined: ' + chipText);
  const allText = await page.locator('#source-result-count').innerText();
  await page.locator('[data-source-filter="source-code"]').click();
  await wait(150);
  const filtered = await page.locator('#source-result-count').innerText();
  assert.notEqual(allText, filtered);
  assert.ok(await page.locator('.source-card').count() > 0);
  await page.goto(base + '#/chapter/05-kernel-module', { waitUntil: 'load' });
  await wait(400);
  await page.locator('.citation a').first().click();
  await wait(800);
  assert.match(await page.evaluate(() => location.hash), /^#\/sources\?focus=/);
  assert.ok(await page.locator('.source-focus-banner').count() === 1);
  assert.ok(await page.locator('.source-card.is-focus').count() === 1);
});

await step('reference page: page TOC, glossary search and citation', async () => {
  await page.goto(base + '#/reference', { waitUntil: 'load' });
  await wait(400);
  assert.ok(await page.locator('#page-toc-slot .page-toc a').count() >= 5);
  assert.ok(await page.locator('.glossary-item').count() >= 30);
  await page.locator('#glossary-search').fill('DMA');
  await wait(100);
  const n = await page.locator('.glossary-item').count();
  assert.ok(n > 0 && n < 15, 'glossary filter count unexpected: ' + n);
  assert.ok((await page.locator('.glossary-grid').innerText()).includes('DMA'));
});

await step('404 route shows helpful page', async () => {
  await page.goto(base + '#/chapter/not-a-chapter', { waitUntil: 'load' });
  await wait(300);
  assert.match(await page.locator('h1').innerText(), /不存在/);
  assert.ok(await page.locator('.notfound a[href="#/"]').count() === 1);
});

await step('mobile navigation opens, routes and closes', async () => {
  await page.setViewportSize({ width: 390, height: 844 });
  await page.goto(base, { waitUntil: 'load' });
  await wait(400);
  assert.equal(await page.locator('.menu-btn').isVisible(), true);
  await page.locator('.menu-btn').click();
  await wait(250);
  assert.equal(await page.locator('body').evaluate(el => el.classList.contains('nav-open')), true);
  await page.locator('.sidebar .chapter-link').first().click();
  await wait(500);
  assert.equal(await page.evaluate(() => location.hash), '#/chapter/01-map');
  assert.equal(await page.locator('body').evaluate(el => el.classList.contains('nav-open')), false);
  const overflow = await page.evaluate(() => ({ sw: document.documentElement.scrollWidth, cw: document.documentElement.clientWidth }));
  assert.ok(overflow.sw <= overflow.cw + 2, `horizontal overflow on mobile: ${JSON.stringify(overflow)}`);
  await page.setViewportSize({ width: 1440, height: 1000 });
});

console.log('\nConsole errors:', errors);
if (errors.length) { results.push(['FAIL', 'console errors', errors.join(' | ')]); }
const failed = results.filter(r => r[0] === 'FAIL');
console.log(`\n${results.length - failed.length}/${results.length} checks passed`);
await browser.close();
if (failed.length) process.exitCode = 1;
