// Evaluate an expression in the game page (QA build) and print the JSON result.
//   URL=... node review/world30/peek.mjs "<js expression using g = window.__game>"
import { chromium } from 'playwright-core';

const URL = process.env.URL ?? 'http://localhost:5194';
const browser = await chromium.launch({
  executablePath: process.env.CHROME ?? '/opt/pw-browsers/chromium-1243/chrome-linux64/chrome',
  args: ['--use-angle=swiftshader', '--enable-unsafe-swiftshader', '--ignore-gpu-blocklist'],
});
const page = await browser.newPage({ viewport: { width: 640, height: 360 } });
await page.goto(`${URL}/?qa&q=low&w=3`, { waitUntil: 'load' });
await page.waitForFunction(() => document.body.dataset.ready === '1', null, { timeout: 900000, polling: 500 });
console.log(JSON.stringify(await page.evaluate((src) => {
  const g = window.__game;
  return new Function('g', `return (${src});`)(g);
}, process.argv[2])));
await browser.close();
