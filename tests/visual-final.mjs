import { chromium } from 'playwright-core';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { mkdir } from 'node:fs/promises';

await mkdir('verification/shots', { recursive: true });
const browser = await chromium.launch({ executablePath: process.env.CHROME_PATH || 'C:/Program Files/Google/Chrome/Application/chrome.exe', headless: true });
const page = await browser.newPage({ viewport: { width: 1440, height: 1000 }, deviceScaleFactor: 1 });
const base = pathToFileURL(path.resolve('index.html')).href;

async function go(hash, shot, opts = {}) {
  await page.goto(base + hash, { waitUntil: 'load' });
  await page.waitForTimeout(650);
  if (opts.scrollTo) { await page.evaluate(y => window.scrollTo(0, y), opts.scrollTo); await page.waitForTimeout(250); }
  await page.screenshot({ path: `verification/shots/${shot}.png` });
  console.log('shot', shot);
}

await go('', 'final-home');
await go('', 'final-home-mid', { scrollTo: 980 });
await go('', 'final-home-mid2', { scrollTo: 2450 });
await go('', 'final-home-bottom', { scrollTo: 3500 });
await go('#/roadmap', 'final-roadmap');
await go('#/roadmap', 'final-roadmap-routes', { scrollTo: 2700 });
await go('#/chapter/09-concurrency', 'final-chapter-top');
await go('#/chapter/09-concurrency', 'final-chapter-mid', { scrollTo: 1700 });
await go('#/chapter/09-concurrency', 'final-chapter-quiz', { scrollTo: 9000 });
await go('#/reference', 'final-reference');
await go('#/sources', 'final-sources');
await go('#/labs', 'final-labs');

// Dark theme on home + one chapter
await page.evaluate(() => { document.documentElement.dataset.theme = 'dark'; localStorage.setItem('el-manual:theme', 'dark'); });
await go('', 'final-home-dark');
await go('#/chapter/09-concurrency', 'final-chapter-dark');

// Mobile
await page.setViewportSize({ width: 390, height: 844 });
await go('', 'final-mobile-home');
await go('#/chapter/07-device-model', 'final-mobile-chapter');
await page.locator('.menu-btn').click();
await page.waitForTimeout(350);
await page.screenshot({ path: 'verification/shots/final-mobile-nav.png' });

await browser.close();
