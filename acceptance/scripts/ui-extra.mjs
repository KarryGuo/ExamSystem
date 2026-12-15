/**
 * v0.8 补充走查：学生首页、错误凭证提示、普通交卷 S5（非留场）。
 */
import { chromium } from '/workspace/exam-system/apps/api/node_modules/playwright-core/index.mjs';
import { readFileSync, writeFileSync } from 'node:fs';

const BASE = 'http://127.0.0.1:5173';
const SHOTS = '/workspace/exam-system/acceptance/shots';
const fixtures = JSON.parse(readFileSync('/tmp/acc-v08/fixtures.json', 'utf8'));
const roster0 = JSON.parse(readFileSync('/tmp/acc-v08/roster0.json', 'utf8'));
const results = [];
const log = (id, ok, detail, shot = null) => {
  results.push({ id, result: ok ? 'PASS' : 'FAIL', detail, shot });
  console.log(`${ok ? 'PASS' : 'FAIL'} ${id} ${detail}`);
};

async function fill(page, examId, name, ticket, code) {
  await page.goto(`${BASE}/student/${examId}/entry`);
  await page.locator('.login-card').waitFor({ state: 'visible', timeout: 20000 });
  const inputs = page.locator('.login-fields input');
  await inputs.nth(0).fill(name);
  await inputs.nth(1).fill(ticket);
  await inputs.nth(2).fill(code);
}

const browser = await chromium.launch({ executablePath: '/opt/google/chrome/chrome', headless: true, args: ['--no-sandbox'] });
try {
  const ctx = await browser.newContext({ viewport: { width: 1440, height: 900 } });
  const page = await ctx.newPage();

  await page.goto(`${BASE}/student`);
  await page.locator('.exam-card').first().waitFor({ state: 'visible', timeout: 20000 });
  const cards = await page.locator('.exam-card').count();
  await page.screenshot({ path: `${SHOTS}/v08-s1-home.png` });
  log('V8-S1-01', cards > 0, `学生首页考试卡片=${cards} 个`, 'v08-s1-home.png');

  await fill(page, fixtures.short.examId, fixtures.short.student.name, fixtures.short.student.ticket, 'ZZZZZZ');
  await page.locator('.login-fields button[type=submit]').click();
  const err = page.locator('.banner--bad');
  await err.waitFor({ state: 'visible', timeout: 15000 });
  const errText = (await err.innerText()).replace(/\s+/g, ' ');
  log('V8-S1-03', /不匹配|核对|错误|口令/.test(errText) && page.url().includes('/entry'), `错误口令提示=${errText.slice(0, 60)}，仍停留入口=${page.url().includes('/entry')}`);

  await fill(page, fixtures.capacity.cap500.examId, roster0.name, roster0.ticket_no, fixtures.capacity.cap500.accessCode);
  await page.locator('.login-fields button[type=submit]').click();
  await page.waitForURL(/\/submitted/, { timeout: 20000 });
  await page.locator('.done-title').waitFor({ state: 'visible', timeout: 15000 });
  const title = (await page.locator('.done-title').innerText()).trim();
  const stayBanner = await page.locator('.stay-banner').count();
  const s5 = (await page.locator('.stepper .is-on').innerText()).replace(/\s+/g, ' ').trim();
  await page.screenshot({ path: `${SHOTS}/v08-s5-normal-submitted.png` });
  log('V8-S5-01', title === '本场考试已交卷' && stayBanner === 0 && s5.includes('S5'), `普通交卷页标题=${title}，留场提示=${stayBanner}，步骤=${s5}`, 'v08-s5-normal-submitted.png');

  await ctx.close();
} finally {
  await browser.close();
  writeFileSync('/tmp/acc-v08/ui-extra-results.json', JSON.stringify({ results }, null, 2));
  console.log(JSON.stringify({ results }, null, 2));
}
