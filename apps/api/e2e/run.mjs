/**
 * 三条主流程 E2E：
 * 1) 教师发布考试 → 学生准入/答题/交卷 → 教师阅卷/发布 → 学生成绩/通知
 * 2) 教师发布 → 阅卷 → 发布成绩（与 1 同一条链路，独立断言）
 * 3) 管理员账号、审计与发布后改分
 *
 * 运行前：pnpm dev（API 3000、Web 5173、Worker）与 pnpm e2e:setup。
 */
import { chromium } from 'playwright-core';
import { readFileSync, writeFileSync } from 'node:fs';

const BASE = process.env.E2E_BASE_URL || 'http://127.0.0.1:5173';
const SHOTS = process.env.E2E_SHOTS_DIR || '/tmp/exam-e2e';
const fixtures = JSON.parse(readFileSync('/tmp/exam-e2e/fixtures.json', 'utf8'));
const results = [];
const log = (id, ok, detail) => {
  results.push({ id, result: ok ? 'PASS' : 'FAIL', detail });
  console.log(`${ok ? 'PASS' : 'FAIL'} ${id} ${detail}`);
};

function localInputValue(date) {
  const pad = (n) => String(n).padStart(2, '0');
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}T${pad(date.getHours())}:${pad(date.getMinutes())}`;
}

async function staffLogin(page, loginName, password) {
  await page.goto(`${BASE}/staff/login`);
  await page.locator('.login-box').waitFor({ state: 'visible', timeout: 20000 });
  const inputs = page.locator('.login-box input');
  await inputs.nth(0).fill(loginName);
  await inputs.nth(1).fill(password);
  await page.getByRole('button', { name: /登录工作台/ }).click();
  await page.waitForURL(/\/(teacher|admin)/, { timeout: 20000 });
}

async function selectByText(page, selector, text) {
  const option = page.locator(`${selector} option`).filter({ hasText: text }).first();
  const value = await option.getAttribute('value');
  if (!value) throw new Error(`下拉框找不到选项：${text}`);
  await page.locator(selector).selectOption(value);
}

const browser = await chromium.launch({
  executablePath: process.env.CHROMIUM_PATH || '/opt/google/chrome/chrome',
  headless: true,
  args: ['--no-sandbox'],
});
let exitCode = 0;

try {
  // ================= 1. 教师发布考试 =================
  const teacherCtx = await browser.newContext({ viewport: { width: 1440, height: 950 } });
  const teacher = await teacherCtx.newPage();
  let examId = '';
  let accessCode = '';
  const examTitle = `E2E全流程-${Date.now()}`;
  await staffLogin(teacher, fixtures.teacher.loginName, fixtures.teacher.password);
  await teacher.goto(`${BASE}/teacher/exams`);
  await teacher.locator('.page-head').waitFor({ state: 'visible', timeout: 20000 });
  await teacher.getByRole('button', { name: '发布考试' }).click();
  const publishDialog = teacher.locator('[role=dialog]');
  await publishDialog.waitFor({ state: 'visible', timeout: 10000 });
  await selectByText(teacher, '[role=dialog] select', fixtures.paperTitle);
  await publishDialog.locator('.field', { hasText: '考试名称' }).locator('input').fill(examTitle);
  await publishDialog.locator('.field', { hasText: '学科' }).locator('input').fill('计算机基础');
  // 开考时间提前 35 分钟：90 分钟场次的禁止交卷段为前 30 分钟，此时可正常交卷
  await publishDialog.locator('input[type=datetime-local]').fill(localInputValue(new Date(Date.now() - 35 * 60_000)));
  await publishDialog.locator('.field', { hasText: '考试时长' }).locator('input').fill('90');
  // 关闭迟到入场限制，避免提前开考被判定为迟到拒绝入场
  const lateLimit = publishDialog.locator('.field', { hasText: '迟到入场限制' }).locator('input[type=checkbox]');
  if (await lateLimit.isChecked()) await lateLimit.uncheck();
  await publishDialog.locator('.class-grid label').filter({ hasText: fixtures.className }).locator('input').check();
  await publishDialog.locator('.consent input[type=checkbox]').check();
  const publishedP = teacher.waitForResponse(
    (r) => r.url().endsWith('/api/v1/teacher/exams') && r.request().method() === 'POST',
    { timeout: 30000 },
  );
  await publishDialog.getByRole('button', { name: '确认发布' }).click();
  const publishedRes = await publishedP;
  const publishedBody = await publishedRes.json();
  examId = publishedBody.data.examId;
  accessCode = publishedBody.data.accessCode;
  await teacher.waitForFunction(() => document.body.innerText.includes('考试已发布'), null, { timeout: 15000 });
  await teacher.screenshot({ path: `${SHOTS}/e2e-01-publish.png` });
  log('E2E-01 教师发布', publishedRes.status() === 200 && Boolean(examId) && Boolean(accessCode), `HTTP=${publishedRes.status()}，examId=${examId}，口令=${accessCode}`);

  // ================= 2. 学生准入 → 答题 → 交卷 =================
  const studentCtx = await browser.newContext({ viewport: { width: 1440, height: 950 } });
  const student = await studentCtx.newPage();
  await student.goto(`${BASE}/student/${examId}/entry`);
  await student.locator('.login-card').waitFor({ state: 'visible', timeout: 20000 });
  const entryInputs = student.locator('.login-fields input');
  await entryInputs.nth(0).fill(fixtures.student.name);
  await entryInputs.nth(1).fill(fixtures.student.ticket);
  await entryInputs.nth(2).fill(accessCode);
  await student.locator('.login-fields button[type=submit]').click();
  await student.waitForURL(/\/notice$/, { timeout: 20000 });
  await student.locator('.consent input[type=checkbox]').check();
  await student.getByRole('button', { name: /开始答题|继续答题/ }).click();
  await student.waitForURL(/\/exam$/, { timeout: 25000 });
  await student.locator('.qstem').first().waitFor({ state: 'visible', timeout: 25000 });
  await student.locator('.opt').first().click();
  await student.getByRole('button', { name: /下一题/ }).click();
  await student.locator('textarea.textarea').fill('栈遵循后进先出（LIFO）；队列遵循先进先出（FIFO）。');
  await student.waitForTimeout(1800);
  const saved = (await student.locator('.save-state').first().innerText()).trim();
  await student.locator('.side-foot button.btn--accent').click();
  await student.locator('[role=dialog]').waitFor({ state: 'visible', timeout: 10000 });
  await student.getByRole('button', { name: '确认交卷' }).click();
  await student.waitForURL(/\/submitted/, { timeout: 25000 });
  await student.locator('.done-title').waitFor({ state: 'visible', timeout: 15000 });
  await student.screenshot({ path: `${SHOTS}/e2e-02-submitted.png` });
  log('E2E-02 学生交卷', saved.includes('已保存'), `自动保存状态=${saved}，交卷后进入 S5`);

  // ================= 3. 教师阅卷 / 发布成绩 =================
  await teacher.goto(`${BASE}/teacher/exams/${examId}/grading`);
  await teacher.locator('.page-head').waitFor({ state: 'visible', timeout: 20000 });
  await teacher.waitForTimeout(1200);

  // 阶段一：逐条确认待阅任务（需先给出分数，否则前端校验拦截提交）
  await teacher.getByRole('button', { name: '待阅', exact: true }).click();
  await teacher.waitForTimeout(500);
  let confirmed = 0;
  for (let i = 0; i < 10; i += 1) {
    const task = teacher.locator('.task-item').first();
    if ((await task.count()) === 0) break;
    await task.click();
    await teacher.waitForTimeout(400);
    // 先请求 AI 建议并等待返回，教师给不同分数即可触发差异复核
    const aiBtn = teacher.getByRole('button', { name: '请求 AI 建议' });
    if ((await aiBtn.count()) > 0 && (await aiBtn.first().isEnabled())) {
      await aiBtn.first().click();
      await teacher
        .waitForFunction(
          () => {
            const el = [...document.querySelectorAll('.form-grid .field')].find((x) =>
              x.textContent?.includes('AI 建议'),
            );
            return el && /\d/.test(el.querySelector('.mono')?.textContent ?? '');
          },
          null,
          { timeout: 15000 },
        )
        .catch(() => {});
      await teacher.waitForTimeout(1800);
    }
    await teacher.locator('.form-grid input[type=number]').first().fill('10');
    const confirmBtn = teacher.getByRole('button', { name: '确认本题分数' });
    if ((await confirmBtn.count()) === 0 || !(await confirmBtn.first().isEnabled())) break;
    await confirmBtn.first().click();
    confirmed += 1;
    await teacher.waitForTimeout(1000);
  }

  // 阶段二：差异复核（教师分与 AI 建议差异超阈值时阻塞发布）
  await teacher.getByRole('button', { name: '待复核', exact: true }).click();
  await teacher.waitForTimeout(500);
  let diffReviewed = 0;
  for (let i = 0; i < 10; i += 1) {
    const task = teacher.locator('.task-item').first();
    if ((await task.count()) === 0) break;
    await task.click();
    await teacher.waitForTimeout(400);
    const diffBlock = teacher.locator('.diff-block');
    if ((await diffBlock.count()) === 0) break;
    await diffBlock.locator('textarea').fill('E2E 差异复核：维持教师评分');
    await teacher.getByRole('button', { name: '提交复核' }).click();
    diffReviewed += 1;
    await teacher.waitForTimeout(900);
  }
  await teacher.screenshot({ path: `${SHOTS}/e2e-03-grading.png` });
  log('E2E-03 教师阅卷', confirmed >= 1 && diffReviewed >= 1, `确认主观题 ${confirmed} 题，差异复核 ${diffReviewed} 项`);

  await teacher.goto(`${BASE}/teacher/exams/${examId}/results`);
  await teacher.locator('.page-head').waitFor({ state: 'visible', timeout: 20000 });
  await teacher.waitForTimeout(1200);
  const publishBtn = teacher.getByRole('button', { name: /发布全部成绩/ });
  await publishBtn.waitFor({ state: 'visible', timeout: 15000 });
  if (await publishBtn.isDisabled()) {
    const blockers = (await teacher.locator('.banner').allInnerTexts()).join(' ').replace(/\s+/g, ' ');
    throw new Error(`发布成绩按钮不可用：${blockers.slice(0, 200)}`);
  }
  const publishP = teacher.waitForResponse(
    (r) => r.url().includes(`/teacher/exams/${examId}/results/publish`) && r.request().method() === 'POST',
    { timeout: 30000 },
  );
  await teacher.getByRole('button', { name: /发布全部成绩/ }).click();
  const publishRes = await publishP;
  await teacher.waitForFunction(() => document.body.innerText.includes('已发布'), null, { timeout: 20000 });
  await teacher.screenshot({ path: `${SHOTS}/e2e-04-results-published.png` });
  log('E2E-04 教师发布成绩', publishRes.status() === 200, `HTTP=${publishRes.status()}，发布按钮可用并成功发布`);

  // ================= 4. 学生成绩 + 通知中心 =================
  await student.goto(`${BASE}/student/${examId}/result`);
  await student.waitForTimeout(1200);
  const resultText = (await student.locator('body').innerText()).replace(/\s+/g, ' ');
  await student.screenshot({ path: `${SHOTS}/e2e-05-result.png` });
  log('E2E-05 学生成绩', /总分|得分/.test(resultText), `成绩页含总分/得分=${/总分|得分/.test(resultText)}`);

  await student.goto(`${BASE}/student/${examId}/notifications`);
  await student.waitForTimeout(800);
  const noticeText = (await student.locator('body').innerText()).replace(/\s+/g, ' ');
  await student.screenshot({ path: `${SHOTS}/e2e-06-notifications.png` });
  log('E2E-06 站内通知', noticeText.includes('考试提醒') && noticeText.includes('成绩已发布'), `含考前提醒=${noticeText.includes('考试提醒')}，含成绩发布=${noticeText.includes('成绩已发布')}`);

  // ================= 5. 管理员账号 / 审计 / 发布后改分 =================
  const adminCtx = await browser.newContext({ viewport: { width: 1440, height: 950 } });
  const admin = await adminCtx.newPage();
  await staffLogin(admin, fixtures.admin.loginName, fixtures.admin.password);
  await admin.goto(`${BASE}/admin/accounts`);
  await admin.locator('.page-head').waitFor({ state: 'visible', timeout: 20000 });
  const accountsText = (await admin.locator('body').innerText()).replace(/\s+/g, ' ');
  await admin.goto(`${BASE}/admin/audit`);
  await admin.locator('.page-head').waitFor({ state: 'visible', timeout: 20000 });
  await admin.waitForTimeout(800);
  const auditText = (await admin.locator('body').innerText()).replace(/\s+/g, ' ');
  await admin.screenshot({ path: `${SHOTS}/e2e-07-audit.png` });
  log('E2E-07 管理员账号与审计', accountsText.includes('teacher01') && auditText.includes('审计'), `账号页含 teacher01=${accountsText.includes('teacher01')}，审计页渲染=${auditText.includes('审计')}`);

  await admin.goto(`${BASE}/admin/results`);
  await admin.locator('.page-head').waitFor({ state: 'visible', timeout: 20000 });
  await selectByText(admin, 'select.input', examTitle);
  await admin.waitForTimeout(1000);
  const row = admin.locator('tbody tr').filter({ hasText: fixtures.student.ticket }).first();
  await row.waitFor({ state: 'visible', timeout: 15000 });
  const beforeText = (await row.innerText()).replace(/\s+/g, ' ');
  await row.getByRole('button', { name: '改分' }).click();
  const adjustDialog = admin.locator('[role=dialog]');
  await adjustDialog.waitFor({ state: 'visible', timeout: 10000 });
  await adjustDialog.locator('input[type=number]').fill('18');
  await adjustDialog.locator('textarea').fill('E2E：发布后复核，调整最终分');
  const adjustP = admin.waitForResponse(
    (r) => r.url().includes('/admin/exams/') && r.url().includes('/adjust') && r.request().method() === 'POST',
    { timeout: 30000 },
  );
  await adjustDialog.getByRole('button', { name: '确认改分' }).click();
  const adjustRes = await adjustP;
  await admin.waitForFunction(() => document.body.innerText.includes('已生成成绩'), null, { timeout: 20000 });
  await admin.waitForTimeout(800);
  const afterRow = (await admin.locator('tbody tr').filter({ hasText: fixtures.student.ticket }).first().innerText()).replace(/\s+/g, ' ');
  await admin.screenshot({ path: `${SHOTS}/e2e-08-admin-adjust.png` });
  log('E2E-08 管理员发布后改分', adjustRes.status() === 200 && afterRow.includes('v2'), `HTTP=${adjustRes.status()}，改前=${beforeText}，改后=${afterRow}`);

  await student.goto(`${BASE}/student/${examId}/notifications`);
  await student.waitForTimeout(800);
  const adjustNotice = (await student.locator('body').innerText()).replace(/\s+/g, ' ');
  log('E2E-09 改分通知', adjustNotice.includes('成绩已更正'), `学生收到更正通知=${adjustNotice.includes('成绩已更正')}`);
  await student.screenshot({ path: `${SHOTS}/e2e-09-adjust-notice.png` });

  await teacherCtx.close();
  await studentCtx.close();
  await adminCtx.close();
} catch (err) {
  exitCode = 1;
  log('E2E-ERROR', false, String(err).slice(0, 500));
} finally {
  await browser.close();
  const failed = results.filter((r) => r.result === 'FAIL').length;
  writeFileSync(`${SHOTS}/results.json`, JSON.stringify({ results, failed }, null, 2));
  console.log(JSON.stringify({ failed, results }, null, 2));
  if (failed > 0) exitCode = 1;
  process.exitCode = exitCode;
}
