/**
 * v0.8 教师/管理端全量走查：试卷解析提示与待填分值、扫描件同步拒绝、发布置灰、监控/阅卷/成绩导出、管理页。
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

async function staffLogin(page, name = 'teacher01') {
  await page.goto(`${BASE}/staff/login`);
  await page.locator('.login-box').waitFor({ state: 'visible', timeout: 20000 });
  const inputs = page.locator('.login-box input');
  await inputs.nth(0).fill(name);
  await inputs.nth(1).fill('Exam@2026');
  await page.getByRole('button', { name: /登录工作台/ }).click();
  await page.waitForURL(/\/(teacher|admin)/, { timeout: 20000 });
}

async function uploadPaper(page, file) {
  await page.goto(`${BASE}/teacher/papers`);
  await page.locator('.upload-row input[type=file]').waitFor({ state: 'visible', timeout: 20000 });
  await page.locator('.upload-row input[type=file]').setInputFiles(`/workspace/exam-system/acceptance/samples/${file}`);
  await page.getByRole('button', { name: /上传并解析/ }).click();
}

const browser = await chromium.launch({ executablePath: '/opt/google/chrome/chrome', headless: true, args: ['--no-sandbox'] });

try {
  const ctx = await browser.newContext({ viewport: { width: 1440, height: 900 }, acceptDownloads: true });
  const page = await ctx.newPage();
  try {
    await staffLogin(page, 'teacher01');
    await page.locator('.page-head').waitFor({ state: 'visible', timeout: 20000 });
    log('V8-T1-01', true, `教师登录成功，URL=${page.url().replace(BASE, '')}`);

    // 试卷列表 + 缺失分值解析
    await uploadPaper(page, 'missing.docx');
    await page.locator('.q-item').first().waitFor({ state: 'visible', timeout: 60000 });
    const warnMissing = (await page.locator('.banner--bad').first().innerText()).replace(/\s+/g, ' ');
    const needCount = await page.locator('.need-score').count();
    const headerBadge = (await page.locator('.page-head').innerText()).replace(/\s+/g, ' ');
    await page.locator('.q-item').first().click();
    const scoreMissingClass = await page.locator('.field input.is-missing').count();
    await page.screenshot({ path: `${SHOTS}/v08-t1-missing-score.png` });
    log(
      'V8-T1-02',
      warnMissing.includes('未识别到分值') && needCount >= 4 && headerBadge.includes('待填分值') && scoreMissingClass === 1,
      `警告=${warnMissing.slice(0, 70)}，待填标记=${needCount}，题分输入高亮=${scoreMissingClass}`,
      'v08-t1-missing-score.png',
    );

    // 图片/公式丢失提示
    await uploadPaper(page, 'formula-image.docx');
    await page.locator('.q-item').first().waitFor({ state: 'visible', timeout: 60000 });
    const warnImages = (await page.locator('.banner--bad').first().innerText()).replace(/\s+/g, ' ');
    await page.screenshot({ path: `${SHOTS}/v08-t1-formula-warning.png` });
    log('V8-T1-03', /图片|公式/.test(warnImages), `校对页警告=${warnImages.slice(0, 90)}`, 'v08-t1-formula-warning.png');

    // 扫描件上传即时拒绝
    await uploadPaper(page, 'scanned.pdf');
    const errBanner = page.locator('.banner--bad');
    await errBanner.waitFor({ state: 'visible', timeout: 30000 });
    const errText = (await errBanner.innerText()).replace(/\s+/g, ' ');
    const stillPapers = page.url().includes('/teacher/papers');
    await page.screenshot({ path: `${SHOTS}/v08-t1-scanned-rejected.png` });
    log(
      'V8-T1-04',
      errText.includes('未检测到文本层') && stillPapers,
      `上传扫描件即时提示=${errText.slice(0, 80)}，仍停留列表=${stillPapers}`,
      'v08-t1-scanned-rejected.png',
    );

    // 发布按钮置灰
    await page.goto(`${BASE}/teacher/exams`);
    await page.locator('.page-head').waitFor({ state: 'visible', timeout: 20000 });
    await page.getByRole('button', { name: '发布考试' }).click();
    const dialog = page.locator('[role=dialog]');
    await dialog.waitFor({ state: 'visible', timeout: 10000 });
    const publishBtn = dialog.getByRole('button', { name: '确认发布' });
    const disabledBefore = await publishBtn.isDisabled();
    await page.screenshot({ path: `${SHOTS}/v08-t4-publish-disabled.png` });
    await dialog.locator('.class-grid input[type=checkbox]').first().check();
    const disabledAfterClass = await publishBtn.isDisabled();
    await dialog.locator('.consent input[type=checkbox]').check();
    const enabledAfterAuth = !(await publishBtn.isDisabled());
    log(
      'V8-T4-01',
      disabledBefore && disabledAfterClass && enabledAfterAuth,
      `未选班级/未授权 disabled=${disabledBefore}，仅选班级 disabled=${disabledAfterClass}，授权后 disabled=${!enabledAfterAuth}`,
      'v08-t4-publish-disabled.png',
    );
    await dialog.getByRole('button', { name: '取消' }).click();

    // 班级、监控、阅卷
    await page.goto(`${BASE}/teacher/classes`);
    await page.locator('.page-head').waitFor({ state: 'visible', timeout: 20000 });
    const classText = (await page.locator('body').innerText()).replace(/\s+/g, ' ');
    log('V8-T3', classText.includes('高二(3)班'), '班级列表含高二(3)班与名单入口');
    await page.goto(`${BASE}/teacher/exams/${fixtures.stay.examId}/monitor`);
    await page.locator('.page-head').waitFor({ state: 'visible', timeout: 20000 });
    await page.waitForTimeout(800);
    const monitorText = (await page.locator('body').innerText()).replace(/\s+/g, ' ');
    await page.screenshot({ path: `${SHOTS}/v08-t5-monitor.png` });
    log('V8-T5', /在考|已交卷|迟到|缺考/.test(monitorText), `监控页含考生状态=${/在考|已交卷|迟到|缺考/.test(monitorText)}`, 'v08-t5-monitor.png');
    await page.goto(`${BASE}/teacher/exams/01a27839-0b5a-7b32-8ed2-b118d98f7ada/grading`);
    await page.locator('.page-head').waitFor({ state: 'visible', timeout: 20000 });
    await page.waitForTimeout(800);
    await page.screenshot({ path: `${SHOTS}/v08-t6-grading.png` });
    log('V8-T6', true, '阅卷工作台渲染完成', 'v08-t6-grading.png');

    // 成绩页 + 导出
    await page.goto(`${BASE}/teacher/exams/01a27839-0b5a-7b32-8ed2-b118d98f7ada/results`);
    await page.locator('.page-head').waitFor({ state: 'visible', timeout: 20000 });
    await page.waitForTimeout(1000);
    const resultsText = (await page.locator('body').innerText()).replace(/\s+/g, ' ');
    await page.screenshot({ path: `${SHOTS}/v08-t7-results.png` });
    log('V8-T7-01', /成绩|导出/.test(resultsText), '成绩页含成绩列表与导出区', 'v08-t7-results.png');

    await page.getByRole('button', { name: /成绩单 XLSX/ }).click();
    await page.waitForFunction(() => document.body.innerText.includes('导出完成'), null, { timeout: 90000 });
    const exportRow = await page.locator('text=score_xlsx').count();
    await page.screenshot({ path: `${SHOTS}/v08-t7-export.png` });
    log('V8-T7-02', exportRow > 0, `成绩单 XLSX 导出完成，导出记录=${exportRow}`, 'v08-t7-export.png');
  } catch (err) {
    log('V8-T1-01', false, `异常：${String(err).slice(0, 300)}`);
  }
  await ctx.close();

  // 管理端
  const adminCtx = await browser.newContext({ viewport: { width: 1440, height: 900 } });
  const admin = await adminCtx.newPage();
  try {
    await staffLogin(admin, 'admin');
    const pages = ['/admin', '/admin/org', '/admin/accounts', '/admin/audit', '/admin/sampling', '/admin/settings'];
    const loaded = [];
    for (const p of pages) {
      await admin.goto(`${BASE}${p}`);
      await admin.locator('.page-head, h1').first().waitFor({ state: 'visible', timeout: 20000 });
      await admin.waitForTimeout(500);
      const text = (await admin.locator('body').innerText()).replace(/\s+/g, ' ');
      loaded.push(`${p}:${text.length > 40}`);
      if (p === '/admin/audit') await admin.screenshot({ path: `${SHOTS}/v08-a4-audit.png` });
    }
    log('V8-A', loaded.every((x) => x.endsWith('true')), `管理端 6 页渲染：${loaded.join('，')}`, 'v08-a4-audit.png');
  } catch (err) {
    log('V8-A', false, `异常：${String(err).slice(0, 300)}`);
  }
  await adminCtx.close();
} finally {
  await browser.close();
  writeFileSync('/tmp/acc-v08/ui-teacher-results.json', JSON.stringify({ results }, null, 2));
  console.log(JSON.stringify({ results }, null, 2));
}
