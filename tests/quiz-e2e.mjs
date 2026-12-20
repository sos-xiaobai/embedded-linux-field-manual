// Click the correct option for every quiz question and assert the UI grades it right.
import { chromium } from 'playwright-core';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

const browser = await chromium.launch({ executablePath: process.env.CHROME_PATH || 'C:/Program Files/Google/Chrome/Application/chrome.exe', headless: true });
const page = await browser.newPage({ viewport: { width: 1280, height: 900 } });
const base = pathToFileURL(path.resolve('index.html')).href;
const errors = [];
page.on('console', m => { if (m.type() === 'error') errors.push(m.text()); });
page.on('pageerror', e => errors.push(e.message));

let total = 0, failed = 0;
await page.goto(base + '#/chapter/01-map', { waitUntil: 'load' });
await page.waitForTimeout(400);
const chapterIds = await page.evaluate(() => window.__EL_DATA__.chapters.map(c => c.id));
for (const id of chapterIds) {
  await page.goto(`${base}#/chapter/${id}`, { waitUntil: 'load' });
  await page.waitForTimeout(250);
  const answers = await page.evaluate(id => window.__EL_DATA__.quizzes[id]?.questions.map(q => q.answer) ?? [], id);
  const items = page.locator('.quiz-item');
  if (await items.count() !== answers.length) { console.log(`FAIL ${id}: quiz item count mismatch`); failed++; continue; }
  for (let i = 0; i < answers.length; i++) {
    total++;
    const item = items.nth(i);
    await item.locator('.quiz-option').nth(answers[i]).click();
    await item.locator('[data-quiz-check]').click();
    const fb = item.locator('.quiz-feedback');
    const cls = await fb.getAttribute('class');
    const txt = await fb.innerText();
    if (!cls.includes('is-right') || !txt.includes('回答正确')) {
      console.log(`FAIL ${id} Q${i + 1}: expected right, classes=${cls}, text=${txt.slice(0, 80)}`);
      failed++;
    }
  }
  const score = await page.locator('[data-quiz-score]').innerText();
  if (!score.includes(`正确 ${answers.length}`)) { console.log(`FAIL ${id}: score ${score}`); failed++; }
}
console.log(`Quiz E2E: ${total - failed}/${total} correct-option checks passed; console errors: ${errors.length}`);
if (errors.length) console.log(errors.slice(0, 5));
await browser.close();
if (failed || errors.length) process.exitCode = 1;
