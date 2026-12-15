<script setup lang="ts">
import { computed, onBeforeUnmount, ref } from 'vue';
import { ApiError, errorMessage, formatTime, request } from '../lib/api';

interface QuestionScore {
  no: number;
  type: string;
  score: number | null;
  maxScore: number;
}

interface AnalysisRow {
  no: number;
  analysis: string | null;
  rubrics: Array<{ description: string; score: number }>;
}

interface ScoreData {
  candidateName: string;
  title: string;
  subject: string;
  totalScore: number;
  fullScore: number;
  passScore: number;
  passed: boolean;
  publishedAt: string;
  questionScores?: QuestionScore[];
  objectiveScore?: number;
  subjectiveScore?: number;
  correctAnswers?: Array<{ no: number; answer: unknown }>;
  analysis?: AnalysisRow[];
}

const name = ref('');
const ticketNo = ref('');
const accessCode = ref('');
const loading = ref(false);
const error = ref('');
const errorTitle = ref('查询未通过');
const data = ref<ScoreData | null>(null);
const lockedSeconds = ref(0);
let timer: number | undefined;

const formReady = computed(() => Boolean(name.value.trim() && ticketNo.value.trim() && accessCode.value.trim()));
const lockedText = computed(() => {
  const s = lockedSeconds.value;
  if (s <= 0) return '';
  const m = Math.floor(s / 60);
  const sec = s % 60;
  return `${m} 分 ${String(sec).padStart(2, '0')} 秒`;
});

function normalizeCode() {
  accessCode.value = accessCode.value.toUpperCase().replace(/[^A-Z0-9]/g, '').slice(0, 6);
}

function startLockCountdown(seconds: number) {
  lockedSeconds.value = Math.max(0, Math.floor(seconds));
  if (timer) window.clearInterval(timer);
  timer = window.setInterval(() => {
    lockedSeconds.value = Math.max(0, lockedSeconds.value - 1);
    if (lockedSeconds.value === 0 && timer) {
      window.clearInterval(timer);
      timer = undefined;
    }
  }, 1000);
}

async function submit() {
  error.value = '';
  errorTitle.value = '查询未通过';
  data.value = null;
  if (!formReady.value) {
    error.value = '请完整填写姓名、准考证号与考试口令';
    return;
  }
  loading.value = true;
  try {
    data.value = await request<ScoreData>('/public/score-query', {
      method: 'POST',
      body: {
        name: name.value.trim(),
        ticketNo: ticketNo.value.trim(),
        accessCode: accessCode.value.trim().toUpperCase(),
      },
    });
  } catch (err) {
    if (err instanceof ApiError) {
      error.value = err.message;
      errorTitle.value =
        err.code === 'SCORE_QUERY_LOCKED'
          ? '暂时无法查询'
          : err.code === 'RESULT_NOT_PUBLISHED'
            ? '成绩尚未发布'
            : err.code === 'SCORE_QUERY_EXPIRED'
              ? '查询已过期'
              : err.code === 'SCORE_QUERY_NO_ATTEMPT'
                ? '未找到答卷'
                : '查询未通过';
      if (err.code === 'SCORE_QUERY_LOCKED') startLockCountdown(Number(err.details?.retryAfterSeconds ?? 900));
    } else {
      error.value = errorMessage(err);
    }
  } finally {
    loading.value = false;
  }
}

function answerText(value: unknown): string {
  if (Array.isArray(value)) return value.join('、');
  if (value === null || value === undefined || value === '') return '—';
  return String(value);
}

function typeLabel(type: string): string {
  return { single: '单选', multiple: '多选', judge: '判断', fill: '填空', analysis: '主观' }[type] ?? type;
}

onBeforeUnmount(() => {
  if (timer) window.clearInterval(timer);
});
</script>

<template>
  <div class="sq-page">
    <header class="sq-top">
      <div class="sq-wordmark">
        <span class="mark">考</span>
        <div><b>考试系统</b><span>SCORE INQUIRY</span></div>
      </div>
      <RouterLink to="/student" class="sq-top__link">考试入口</RouterLink>
    </header>

    <main class="sq-main">
      <section class="sq-hero">
        <div class="sq-eyebrow">PUBLIC SCORE INQUIRY · 公开成绩查询</div>
        <h1>成绩查询</h1>
        <p>
          输入姓名、准考证号与本场考试口令，即可查询已发布的考试成绩。
          无需登录，适用于手机浏览器与微信内打开。
        </p>
        <div class="sq-hero__rule"><i />成绩以学校发布的最终版本为准</div>
      </section>

      <section class="sq-card">
        <div class="sq-card__hd">
          <div>
            <div class="sq-eyebrow">VERIFY &amp; QUERY</div>
            <h2>核对考生信息</h2>
          </div>
          <span class="sq-seal">查</span>
        </div>

        <form class="sq-form" @submit.prevent="submit">
          <label class="sq-field">
            <span>姓名</span>
            <input v-model="name" class="sq-input" type="text" maxlength="50" autocomplete="name" placeholder="请输入考生姓名" />
          </label>
          <label class="sq-field">
            <span>准考证号</span>
            <input v-model="ticketNo" class="sq-input" type="text" maxlength="30" inputmode="numeric" autocomplete="off" placeholder="请输入准考证号" />
          </label>
          <label class="sq-field">
            <span>考试口令</span>
            <input
              v-model="accessCode"
              class="sq-input sq-input--code"
              type="text"
              maxlength="6"
              autocomplete="off"
              autocapitalize="characters"
              spellcheck="false"
              placeholder="6 位口令"
              @input="normalizeCode"
            />
          </label>

          <div v-if="error" class="sq-alert" :class="{ 'is-lock': lockedSeconds > 0 }" role="alert">
            <b>{{ errorTitle }}</b>
            <span>{{ error }}</span>
            <span v-if="lockedSeconds > 0" class="sq-alert__meta">剩余锁定时间：{{ lockedText }}</span>
          </div>

          <button class="sq-submit" type="submit" :disabled="loading || !formReady || lockedSeconds > 0">
            {{ loading ? '正在查询…' : lockedSeconds > 0 ? '已锁定，请稍后重试' : '查询成绩' }}
          </button>
        </form>

        <p class="sq-privacy">
          隐私说明：本页仅用于考生本人核对成绩。系统会记录查询时间与脱敏后的网络标识用于安全审计，
          不会公开展示姓名、准考证号或成绩给其他访问者。如信息有误，请联系学校教务老师。
        </p>
      </section>

      <section v-if="data" class="sq-result">
        <div class="sq-result__hd">
          <div>
            <div class="sq-eyebrow">SCORE RECORD · 已发布</div>
            <h2>{{ data.title }}</h2>
            <p>{{ data.candidateName }} · {{ data.subject }} · 发布于 {{ formatTime(data.publishedAt) }}</p>
          </div>
          <div class="sq-result__stamp" :class="{ 'is-fail': !data.passed }">
            <span>{{ data.passed ? '已通过' : '未通过' }}</span>
            <small>{{ data.passed ? 'PASSED' : 'FAILED' }}</small>
          </div>
        </div>

        <div class="sq-score">
          <div class="sq-score__main">
            <div class="k">TOTAL SCORE · 总分</div>
            <div class="v">{{ data.totalScore }}<small>/ {{ data.fullScore }}</small></div>
          </div>
          <div class="sq-score__item">
            <div class="k">及格线</div>
            <div class="v2">{{ data.passScore }}</div>
          </div>
          <div class="sq-score__item">
            <div class="k">是否及格</div>
            <div class="v2" :class="{ 'is-red': !data.passed }">{{ data.passed ? '及格' : '不及格' }}</div>
          </div>
        </div>

        <div v-if="data.questionScores" class="sq-block">
          <div class="sq-block__hd">
            <h3>分项得分</h3>
            <span v-if="data.objectiveScore !== undefined" class="mono">
              客观 {{ data.objectiveScore }} · 主观 {{ data.subjectiveScore ?? 0 }}
            </span>
          </div>
          <div class="sq-table-wrap">
            <table class="sq-table">
              <thead><tr><th>题号</th><th>题型</th><th class="num">得分</th><th class="num">满分</th></tr></thead>
              <tbody>
                <tr v-for="item in data.questionScores" :key="item.no">
                  <td class="mono">Q{{ String(item.no).padStart(2, '0') }}</td>
                  <td>{{ typeLabel(item.type) }}</td>
                  <td class="num">{{ item.score ?? '—' }}</td>
                  <td class="num">{{ item.maxScore }}</td>
                </tr>
              </tbody>
            </table>
          </div>
        </div>

        <div v-if="data.correctAnswers" class="sq-block">
          <div class="sq-block__hd"><h3>正确答案</h3><span class="mono">ANSWER KEY</span></div>
          <ul class="sq-answer-list">
            <li v-for="item in data.correctAnswers" :key="item.no">
              <span class="mono">Q{{ String(item.no).padStart(2, '0') }}</span>
              <span>{{ answerText(item.answer) }}</span>
            </li>
          </ul>
        </div>

        <div v-if="data.analysis" class="sq-block">
          <div class="sq-block__hd"><h3>试题解析</h3><span class="mono">ANALYSIS</span></div>
          <div v-for="item in data.analysis" :key="item.no" class="sq-analysis">
            <div class="sq-analysis__no mono">Q{{ String(item.no).padStart(2, '0') }}</div>
            <div>
              <p>{{ item.analysis || '暂无文字解析' }}</p>
              <ul v-if="item.rubrics?.length" class="sq-rubrics">
                <li v-for="(rubric, i) in item.rubrics" :key="i">
                  <span>{{ rubric.description }}</span><b>{{ rubric.score }} 分</b>
                </li>
              </ul>
            </div>
          </div>
        </div>

        <p class="sq-result__foot">
          如对成绩有疑问，请在成绩发布后按学校规定的时间联系任课教师或教务处；
          本页面不会展示其他考生信息。
        </p>
      </section>

      <footer class="sq-foot">
        <span>EXAM SYSTEM · PUBLIC SCORE INQUIRY</span>
        <RouterLink to="/">返回首页</RouterLink>
      </footer>
    </main>
  </div>
</template>

<style scoped>
.sq-page { min-height: 100vh; background: var(--navy-900); color: #fff; }
.sq-top { display: flex; align-items: center; justify-content: space-between; gap: 16px; padding: 18px clamp(18px, 4vw, 56px); border-bottom: 1px solid rgba(255,255,255,.12); }
.sq-wordmark { display: flex; align-items: center; gap: 12px; }
.sq-wordmark .mark { width: 30px; height: 30px; border: 1px solid rgba(255,255,255,.65); display: grid; place-items: center; font-family: var(--serif); font-size: 15px; }
.sq-wordmark b { display: block; font-family: var(--serif); font-size: 15px; letter-spacing: .12em; font-weight: 600; }
.sq-wordmark span { display: block; font-family: var(--mono); font-size: 8.5px; letter-spacing: .22em; color: rgba(255,255,255,.45); }
.sq-top__link { font-family: var(--mono); font-size: 10px; letter-spacing: .08em; color: rgba(255,255,255,.75); text-decoration: none; border-bottom: 1px solid rgba(255,255,255,.35); padding-bottom: 2px; }
.sq-top__link:hover { color: #fff; border-color: #fff; }
.sq-main { width: min(860px, 100%); margin: 0 auto; padding: clamp(28px, 6vw, 64px) clamp(18px, 4vw, 40px) 40px; }
.sq-hero { padding-bottom: 30px; border-bottom: 1px solid rgba(255,255,255,.14); }
.sq-eyebrow { font-family: var(--mono); font-size: 9px; letter-spacing: .2em; color: rgba(255,255,255,.5); text-transform: uppercase; }
.sq-hero h1 { font-family: var(--serif); font-size: clamp(34px, 7vw, 52px); line-height: 1.15; font-weight: 600; letter-spacing: .06em; margin: 14px 0 12px; }
.sq-hero p { margin: 0; max-width: 620px; color: rgba(255,255,255,.68); font-size: 13px; line-height: 1.9; }
.sq-hero__rule { margin-top: 18px; display: flex; align-items: center; gap: 10px; font-family: var(--mono); font-size: 10px; letter-spacing: .06em; color: rgba(255,255,255,.5); }
.sq-hero__rule i { width: 26px; height: 2px; background: var(--red); display: inline-block; }
.sq-card { margin-top: 28px; background: var(--bg-1); color: var(--fg); padding: clamp(20px, 4vw, 34px); border-top: 3px solid var(--red); box-shadow: 0 18px 50px rgba(0,0,0,.22); }
.sq-card__hd { display: flex; align-items: flex-start; justify-content: space-between; gap: 16px; padding-bottom: 18px; border-bottom: 1px solid var(--line); }
.sq-card__hd .sq-eyebrow { color: var(--fg-3); }
.sq-card__hd h2 { font-family: var(--serif); font-size: 22px; font-weight: 600; letter-spacing: .04em; margin: 6px 0 0; }
.sq-seal { flex: none; width: 46px; height: 46px; border: 2px solid var(--red); color: var(--red); display: grid; place-items: center; font-family: var(--serif); font-size: 22px; font-weight: 600; transform: rotate(-3deg); }
.sq-form { display: grid; gap: 16px; padding-top: 20px; }
.sq-field { display: grid; gap: 7px; }
.sq-field > span { font-family: var(--mono); font-size: 9.5px; letter-spacing: .12em; color: var(--fg-3); text-transform: uppercase; }
.sq-input { width: 100%; border: 1px solid var(--line-2); background: #fff; padding: 12px 13px; font-family: var(--sans); font-size: 16px; color: var(--fg); outline: none; border-radius: 0; }
.sq-input:focus { border-color: var(--navy-700); box-shadow: 0 0 0 2px rgba(18,58,90,.08); }
.sq-input--code { max-width: 220px; font-family: var(--mono); letter-spacing: .35em; text-transform: uppercase; }
.sq-alert { display: grid; gap: 3px; padding: 12px 14px; border: 1px solid var(--line); border-left: 3px solid var(--red); background: #FBF1F0; color: #8F1D17; font-size: 12px; line-height: 1.7; }
.sq-alert b { font-size: 12.5px; }
.sq-alert__meta { font-family: var(--mono); font-size: 10.5px; color: var(--red-dark); }
.sq-alert.is-lock { background: #FFF8E6; border-left-color: var(--warn); color: #6B4A00; }
.sq-submit { margin-top: 4px; width: 100%; min-height: 48px; border: 1px solid var(--navy-900); background: var(--navy-900); color: #fff; font-family: var(--sans); font-size: 14px; letter-spacing: .18em; cursor: pointer; }
.sq-submit:hover:not(:disabled) { background: var(--navy-700); border-color: var(--navy-700); }
.sq-submit:disabled { cursor: not-allowed; background: #D7DFE7; border-color: #D7DFE7; color: #7C8A97; letter-spacing: .08em; }
.sq-privacy { margin: 18px 0 0; padding-top: 14px; border-top: 1px dashed var(--line); color: var(--fg-3); font-size: 11px; line-height: 1.85; }
.sq-result { margin-top: 28px; background: var(--bg-1); color: var(--fg); padding: clamp(20px, 4vw, 34px); box-shadow: 0 18px 50px rgba(0,0,0,.18); }
.sq-result__hd { display: flex; align-items: flex-start; justify-content: space-between; gap: 18px; padding-bottom: 20px; border-bottom: 1px solid var(--line); }
.sq-result__hd .sq-eyebrow { color: var(--fg-3); }
.sq-result__hd h2 { font-family: var(--serif); font-size: 24px; font-weight: 600; letter-spacing: .04em; margin: 7px 0 5px; }
.sq-result__hd p { margin: 0; color: var(--fg-3); font-size: 11.5px; }
.sq-result__stamp { flex: none; width: 86px; height: 86px; border: 2px solid var(--ok); color: var(--ok); display: grid; place-items: center; align-content: center; gap: 2px; transform: rotate(-4deg); }
.sq-result__stamp span { font-family: var(--serif); font-size: 20px; font-weight: 600; letter-spacing: .08em; }
.sq-result__stamp small { font-family: var(--mono); font-size: 7.5px; letter-spacing: .2em; }
.sq-result__stamp.is-fail { border-color: var(--red); color: var(--red); }
.sq-score { display: grid; grid-template-columns: 1.4fr 1fr 1fr; gap: 1px; background: var(--line); margin: 22px 0 6px; border: 1px solid var(--line); }
.sq-score > div { background: var(--bg-1); padding: 16px 18px; }
.sq-score .k { font-family: var(--mono); font-size: 8.5px; letter-spacing: .16em; color: var(--fg-3); }
.sq-score__main .v { font-family: var(--mono); font-size: 42px; line-height: 1.1; letter-spacing: -.02em; margin-top: 4px; }
.sq-score__main .v small { font-size: 13px; color: var(--fg-3); letter-spacing: 0; margin-left: 4px; }
.sq-score .v2 { font-family: var(--mono); font-size: 20px; margin-top: 8px; }
.sq-score .v2.is-red { color: var(--red); }
.sq-block { margin-top: 24px; padding-top: 20px; border-top: 1px solid var(--line); }
.sq-block__hd { display: flex; align-items: baseline; justify-content: space-between; gap: 12px; margin-bottom: 12px; }
.sq-block__hd h3 { margin: 0; font-family: var(--serif); font-size: 17px; font-weight: 600; letter-spacing: .06em; }
.sq-block__hd .mono { color: var(--fg-3); font-size: 9.5px; letter-spacing: .08em; }
.sq-table-wrap { overflow-x: auto; }
.sq-table { width: 100%; border-collapse: collapse; font-size: 12px; }
.sq-table th { text-align: left; font-family: var(--mono); font-size: 9px; letter-spacing: .1em; color: var(--fg-3); text-transform: uppercase; padding: 8px 10px; background: var(--bg-2); border-bottom: 1px solid var(--line); white-space: nowrap; }
.sq-table td { padding: 9px 10px; border-bottom: 1px solid var(--line); }
.sq-table .num { text-align: right; font-family: var(--mono); }
.sq-answer-list, .sq-rubrics { list-style: none; margin: 0; padding: 0; }
.sq-answer-list li { display: flex; gap: 14px; padding: 8px 10px; border-bottom: 1px solid var(--line); font-size: 12.5px; }
.sq-answer-list li .mono { color: var(--fg-3); font-size: 10px; min-width: 34px; }
.sq-analysis { display: flex; gap: 12px; padding: 10px 0; border-bottom: 1px solid var(--line); }
.sq-analysis__no { color: var(--fg-3); font-size: 10px; min-width: 34px; padding-top: 2px; }
.sq-analysis p { margin: 0; font-size: 12.5px; line-height: 1.85; color: var(--fg-2); }
.sq-rubrics { margin-top: 8px; }
.sq-rubrics li { display: flex; justify-content: space-between; gap: 12px; font-size: 11.5px; color: var(--fg-3); padding: 4px 0; }
.sq-rubrics b { font-family: var(--mono); color: var(--fg-2); font-weight: 500; white-space: nowrap; }
.sq-result__foot { margin: 24px 0 0; padding-top: 14px; border-top: 1px dashed var(--line); color: var(--fg-3); font-size: 11px; line-height: 1.85; }
.sq-foot { display: flex; justify-content: space-between; gap: 16px; margin-top: 30px; padding-top: 16px; border-top: 1px solid rgba(255,255,255,.14); font-family: var(--mono); font-size: 9px; letter-spacing: .1em; color: rgba(255,255,255,.42); }
.sq-foot a { color: rgba(255,255,255,.6); text-decoration: none; }
.sq-foot a:hover { color: #fff; }
@media (max-width: 680px) {
  .sq-score { grid-template-columns: 1fr 1fr; }
  .sq-score__main { grid-column: 1 / -1; }
  .sq-result__hd { flex-direction: column-reverse; align-items: flex-start; }
  .sq-result__stamp { width: 72px; height: 72px; }
  .sq-result__stamp span { font-size: 17px; }
  .sq-card, .sq-result { padding: 20px 16px; }
  .sq-input--code { max-width: none; }
}
</style>
