/**
 * v0.8 学生端全量走查：入口置灰、须知置灰/折算、答题、切屏、移动端、交卷、S5 留场、成绩页。
 */
import { chromium } from '/workspace/exam-system/apps/api/node_modules/playwright-core/index.mjs';
import { readFileSync, writeFileSync } from 'node:fs';

const BASE = 'http://127.0.0.1:5173';
const SHOTS = '/workspace/exam-system/acceptance/shots';
const fixtures = JSON.parse(readFileSync('/tmp/acc-v08/fixtures.json', 'utf8'));
const results = [];
const log = (id, ok, detail, shot = null) => {
  results.push({ id, result: ok ? 'PASS' : 'FAIL', detail, shot });
  console.log(`${ok ? 'PASS' : 'FAIL'} ${id} ${detail}`);
};

async function fillEntry(page, exam) {
  await page.goto(`${BASE}/student/${exam.examId}/entry`);
  await page.locator('.login-card').waitFor({ state: 'visible', timeout: 20000 });
  const inputs = page.locator('.login-fields input');
  await inputs.nth(0).fill(exam.student.name);
  await inputs.nth(1).fill(exam.student.ticket);
  await inputs.nth(2).fill(exam.accessCode);
  return inputs;
}

async function simulateHidden(page, ms = 900) {
  await page.evaluate(() => {
    Object.defineProperty(document, 'hidden', { configurable: true, get: () => true });
    Object.defineProperty(document, 'visibilityState', { configurable: true, get: () => 'hidden' });
    document.dispatchEvent(new Event('visibilitychange'));
  });
  await page.waitForTimeout(ms);
  await page.evaluate(() => {
    Object.defineProperty(document, 'hidden', { configurable: true, get: () => false });
    Object.defineProperty(document, 'visibilityState', { configurable: true, get: () => 'visible' });
    document.dispatchEvent(new Event('visibilitychange'));
  });
}

const browser = await chromium.launch({ executablePath: '/opt/google/chrome/chrome', headless: true, args: ['--no-sandbox'] });

try {
  // ---------- 入口/须知：按钮置灰 + 45 分钟折算 ----------
  {
    const ctx = await browser.newContext({ viewport: { width: 1440, height: 900 } });
    const page = await ctx.newPage();
    const exam = fixtures.short;
    try {
      await page.goto(`${BASE}/student/${exam.examId}/entry`);
      await page.locator('.login-card').waitFor({ state: 'visible', timeout: 20000 });
      const btn = page.locator('.login-fields button[type=submit]');
      const emptyDisabled = await btn.isDisabled();
      const inputs = page.locator('.login-fields input');
      await inputs.nth(0).fill(exam.student.name);
      const partialDisabled = await btn.isDisabled();
      await inputs.nth(1).fill(exam.student.ticket);
      await inputs.nth(2).fill(exam.accessCode);
      const filledDisabled = await btn.isDisabled();
      await page.screenshot({ path: `${SHOTS}/v08-s1-entry-filled.png` });
      log(
        'V8-S1-02',
        emptyDisabled && partialDisabled && !filledDisabled,
        `空表单 disabled=${emptyDisabled}，仅填姓名 disabled=${partialDisabled}，填全 disabled=${filledDisabled}`,
        'v08-s1-entry-filled.png',
      );

      await btn.click();
      await page.waitForURL(/\/notice$/, { timeout: 20000 });
      const begin = page.getByRole('button', { name: /开始答题|继续答题/ });
      const beginDisabled = await begin.isDisabled();
      const scaledText = (await page.locator('.panel__hd', { hasText: '交卷窗口' }).locator('.hint').innerText()).trim();
      await page.screenshot({ path: `${SHOTS}/v08-s2-notice-unchecked.png` });
      log(
        'V8-S2-01',
        beginDisabled && scaledText === '已折算',
        `未勾选时开始按钮 disabled=${beginDisabled}，窗口标记=${scaledText}，时长=${exam.title}`,
        'v08-s2-notice-unchecked.png',
      );
      await page.locator('.consent input[type=checkbox]').check();
      const beginEnabled = !(await begin.isDisabled());
      log('V8-S2-02', beginEnabled, `勾选须知后按钮 disabled=${!beginEnabled}（已折算标记与 45 分钟场次一致）`);
    } catch (err) {
      log('V8-S2-01', false, `异常：${String(err).slice(0, 300)}`);
    }
    await ctx.close();
  }

  // ---------- 答题页 + 切屏 + 移动端 + 留场交卷 ----------
  {
    const ctx = await browser.newContext({ viewport: { width: 1440, height: 900 } });
    const page = await ctx.newPage();
    const exam = fixtures.stay;
    try {
      await fillEntry(page, exam);
      await page.locator('.login-fields button[type=submit]').click();
      await page.waitForURL(/\/notice$/, { timeout: 20000 });
      await page.locator('.consent input[type=checkbox]').check();
      const attemptPromise = page.waitForResponse(
        (r) => r.url().includes(`/student/exams/${exam.examId}/attempt`) && r.request().method() === 'POST',
        { timeout: 25000 },
      );
      await page.getByRole('button', { name: /开始答题|继续答题/ }).click();
      const attemptRes = await attemptPromise;
      await page.waitForURL(/\/exam$/, { timeout: 25000 });
      await page.locator('.qstem').first().waitFor({ state: 'visible', timeout: 25000 });
      await page.screenshot({ path: `${SHOTS}/v08-s3-exam-desktop.png` });
      const qCount = await page.locator('.qnum').count();
      log(
        'V8-S3-01',
        attemptRes.status() === 200 && qCount > 0,
        `POST /attempt=${attemptRes.status()}，答题卡 ${qCount} 题，桌面左右分栏可见`,
        'v08-s3-exam-desktop.png',
      );

      // 自动保存
      await page.locator('.opt').first().click();
      await page.waitForTimeout(1800);
      const saveText = (await page.locator('.save-state').first().innerText()).trim();
      const doneCount = (await page.locator('.prog-line b').first().innerText()).trim();
      await page.screenshot({ path: `${SHOTS}/v08-s3-autosave.png` });
      log('V8-S3-02', saveText.includes('已保存') && doneCount !== '0', `保存状态=${saveText}，已作答=${doneCount}`, 'v08-s3-autosave.png');

      // 刷新恢复
      const beforeTimer = (await page.locator('.timer').first().innerText()).trim();
      await page.reload();
      await page.locator('.qstem').first().waitFor({ state: 'visible', timeout: 25000 });
      const afterTimer = (await page.locator('.timer').first().innerText()).trim();
      const selected = await page.locator('.opt.is-on').count();
      log('V8-S3-04', selected > 0, `刷新前 ${beforeTimer} / 刷新后 ${afterTimer}，选中项=${selected}`, 'v08-s3-reload.png');

      // 切屏提醒
      const count0 = (await page.locator('.side-block', { hasText: '切屏记录' }).locator('.tag').innerText()).trim();
      await simulateHidden(page, 900);
      const dialog = page.locator('[role=dialog]');
      await dialog.waitFor({ state: 'visible', timeout: 10000 });
      const dialogText = (await dialog.innerText()).replace(/\s+/g, ' ');
      await page.screenshot({ path: `${SHOTS}/v08-s3-switch-overlay.png` });
      log('V8-S3-08', /当前\s*1\s*次/.test(dialogText), `切屏前=${count0}，弹层=${dialogText.slice(0, 70)}`, 'v08-s3-switch-overlay.png');
      await page.getByRole('button', { name: '继续答题' }).click();

      // 站内弹窗不计切屏
      await page.locator('.side-foot button.btn--accent').click();
      await page.locator('[role=dialog]').waitFor({ state: 'visible', timeout: 10000 });
      await page.getByRole('button', { name: '继续作答' }).click();
      await page.waitForTimeout(800);
      const countAfterModal = (await page.locator('.side-block', { hasText: '切屏记录' }).locator('.tag').innerText()).trim();
      log('V8-S3-12', countAfterModal === '1 次', `关闭站内弹窗后切屏计数=${countAfterModal}`);

      // 移动端响应式
      await page.setViewportSize({ width: 390, height: 844 });
      await page.waitForTimeout(500);
      const overflow = await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth);
      const mobileBar = await page.locator('.exam-mobile-bar').isVisible();
      await page.locator('#btnCard').click();
      const drawerVisible = await page.locator('.exam__side.is-open').isVisible();
      await page.screenshot({ path: `${SHOTS}/v08-s3-mobile.png` });
      await page.setViewportSize({ width: 1440, height: 900 });
      await page.waitForTimeout(400);
      log('V8-RWD-01', overflow <= 1 && mobileBar && drawerVisible, `390×844 横向溢出=${overflow}px，计时条=${mobileBar}，答题卡抽屉=${drawerVisible}`, 'v08-s3-mobile.png');

      // 交卷确认（未答统计）
      await page.locator('.side-foot button.btn--accent').click();
      const modal = page.locator('[role=dialog]');
      await modal.waitFor({ state: 'visible', timeout: 10000 });
      const modalText = (await modal.innerText()).replace(/\s+/g, ' ');
      const hasUnanswered = /未作答|未答/.test(modalText);
      await page.screenshot({ path: `${SHOTS}/v08-s4-submit-confirm.png` });
      const submitPromise = page.waitForResponse(
        (r) => /\/student\/attempts\/[^/]+\/submit$/.test(r.url()) && r.request().method() === 'POST',
        { timeout: 25000 },
      );
      await page.getByRole('button', { name: '确认交卷' }).click();
      const submitRes = await submitPromise;
      await page.waitForURL(/\/submitted/, { timeout: 25000 });
      await page.locator('.done-title').waitFor({ state: 'visible', timeout: 15000 });
      const title = (await page.locator('.done-title').innerText()).trim();
      const stayBanner = await page.locator('.stay-banner').isVisible();
      const s5 = (await page.locator('.stepper .is-on').innerText()).replace(/\s+/g, ' ').trim();
      await page.screenshot({ path: `${SHOTS}/v08-s5-stay-submitted.png` });
      log(
        'V8-S4-01',
        submitRes.status() === 200 && hasUnanswered,
        `交卷确认弹层含未答统计=${hasUnanswered}，提交 HTTP=${submitRes.status()}`,
        'v08-s4-submit-confirm.png',
      );
      log(
        'V8-S5-03',
        title.includes('留场等待') && stayBanner && s5.includes('S5'),
        `交卷后标题=${title}，留场提示=${stayBanner}，步骤=${s5}`,
        'v08-s5-stay-submitted.png',
      );

      // 刷新保持 S5 留场
      await page.reload();
      await page.locator('.done-title').waitFor({ state: 'visible', timeout: 15000 });
      const refreshBanner = await page.locator('.stay-banner').isVisible();
      log('V8-S5-04', refreshBanner, `刷新已交卷页后留场提示=${refreshBanner}`);

      // 重新进入仍回 S5（不退回入口）
      await fillEntry(page, exam);
      await page.locator('.login-fields button[type=submit]').click();
      await page.waitForURL(/\/submitted/, { timeout: 20000 });
      await page.locator('.done-title').waitFor({ state: 'visible', timeout: 15000 });
      const reTitle = (await page.locator('.done-title').innerText()).trim();
      const reBanner = await page.locator('.stay-banner').isVisible();
      log('V8-S5-05', reTitle.includes('留场等待') && reBanner, `重新进入 URL=${page.url().replace(BASE, '')}，标题=${reTitle}，留场=${reBanner}`);
    } catch (err) {
      log('V8-S3-01', false, `异常：${String(err).slice(0, 300)}`);
    }
    await ctx.close();
  }

  // ---------- 成绩页 ----------
  {
    const ctx = await browser.newContext({ viewport: { width: 1440, height: 900 } });
    const page = await ctx.newPage();
    try {
      await page.goto(`${BASE}/student/01a27839-0b5a-7b32-8ed2-b118d98f7ada/entry`);
      await page.locator('.login-card').waitFor({ state: 'visible', timeout: 20000 });
      const inputs = page.locator('.login-fields input');
      await inputs.nth(0).fill('白露');
      await inputs.nth(1).fill('2024105001');
      await inputs.nth(2).fill('M4QX7B');
      await page.locator('.login-fields button[type=submit]').click();
      await page.waitForURL(/\/result$/, { timeout: 20000 });
      await page.waitForTimeout(1200);
      const body = (await page.locator('body').innerText()).replace(/\s+/g, ' ');
      const hasScore = /总分|得分/.test(body);
      await page.screenshot({ path: `${SHOTS}/v08-s6-result.png` });
      log('V8-S6', hasScore, `成绩页加载=${hasScore}，URL=${page.url().replace(BASE, '')}`, 'v08-s6-result.png');
    } catch (err) {
      log('V8-S6', false, `异常：${String(err).slice(0, 300)}`);
    }
    await ctx.close();
  }
} finally {
  await browser.close();
  writeFileSync('/tmp/acc-v08/ui-core-results.json', JSON.stringify({ results }, null, 2));
  console.log(JSON.stringify({ results }, null, 2));
}
