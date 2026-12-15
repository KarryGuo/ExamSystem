<script setup lang="ts">
import { computed, onMounted, ref } from 'vue';
import { useRoute, useRouter } from 'vue-router';
import { TYPE_LABEL } from '@exam/shared';
import { ApiError, errorMessage, formatDateTime, request } from '../../lib/api';
import { useStudentStore } from '../../stores/student';
import AppModal from '../../components/AppModal.vue';
import StudentNotifyLink from '../../components/StudentNotifyLink.vue';
import StatusTag from '../../components/StatusTag.vue';
import { useUiStore } from '../../stores/ui';

interface ResultData {
  examId: string;
  title: string;
  subject: string;
  totalScore: number;
  fullScore: number;
  passScore: number;
  passed: boolean;
  publishedAt: string;
  questionScores?: Array<{ questionId: string; no: number; type: string; score: number | null; maxScore: number }>;
  objectiveScore?: number;
  subjectiveScore?: number;
  correctAnswers?: Array<{ questionId: string; no: number; answer: unknown }>;
  analysis?: Array<{ questionId: string; no: number; analysis: string; rubrics: Array<{ id: string; description: string; score: number }> }>;
  objectionWindow: { open: boolean; deadline: string };
  objections: Array<{ questionId: string; status: string; conclusion: string | null; createdAt: string; handledAt: string | null }>;
}

const route = useRoute();
const router = useRouter();
const store = useStudentStore();
const ui = useUiStore();
const examId = route.params.examId as string;
const result = ref<ResultData | null>(null);
const loading = ref(true);
const state = ref<'ok' | 'not_published' | 'not_found' | 'purged'>('ok');
const message = ref('');
const modalQuestion = ref<{ id: string; no: number } | null>(null);
const reason = ref('');
const submitting = ref(false);
const error = ref('');

onMounted(async () => {
  store.restore();
  try {
    result.value = await request<ResultData>(`/student/exams/${examId}/result`);
  } catch (err) {
    if (err instanceof ApiError) {
      if (err.code === 'RESULT_NOT_PUBLISHED') state.value = 'not_published';
      else if (err.code === 'RESULT_PURGED') {
        state.value = 'purged';
        message.value = err.message;
      } else if (err.status === 404) state.value = 'not_found';
      else message.value = err.message;
    } else {
      message.value = errorMessage(err);
    }
  } finally {
    loading.value = false;
  }
});

const answerMap = computed(() => new Map((result.value?.correctAnswers ?? []).map((x) => [x.no, x.answer])));
const analysisMap = computed(() => new Map((result.value?.analysis ?? []).map((x) => [x.no, x])));
const objectionMap = computed(() => new Map((result.value?.objections ?? []).map((x) => [x.questionId, x])));
const questionNoById = computed(() => {
  const ids = new Map<string, number>();
  for (const q of result.value?.questionScores ?? []) ids.set(q.questionId, q.no);
  for (const q of result.value?.correctAnswers ?? []) ids.set(q.questionId, q.no);
  for (const q of result.value?.analysis ?? []) ids.set(q.questionId, q.no);
  return ids;
});

function displayAnswer(answer: unknown): string {
  if (answer === null || answer === undefined) return '—';
  if (Array.isArray(answer)) return answer.map((x) => String(x)).join(' / ');
  if (typeof answer === 'boolean') return answer ? '正确' : '错误';
  return String(answer);
}

function openObjection(no: number) {
  const found = [...questionNoById.value.entries()].find(([, n]) => n === no);
  if (!found) return;
  modalQuestion.value = { id: found[0], no };
  reason.value = '';
  error.value = '';
}

async function submitObjection() {
  if (!modalQuestion.value) return;
  if (reason.value.trim().length < 5) {
    error.value = '请至少填写 5 个字的异议理由';
    return;
  }
  submitting.value = true;
  try {
    await request(`/student/exams/${examId}/objections`, {
      method: 'POST',
      body: { questionId: modalQuestion.value.id, reason: reason.value.trim() },
    });
    ui.push('异议已提交，教师处理后会通知你', 'ok');
    modalQuestion.value = null;
    result.value = await request<ResultData>(`/student/exams/${examId}/result`);
  } catch (err) {
    error.value = errorMessage(err);
  } finally {
    submitting.value = false;
  }
}

const scorePercent = computed(() => {
  if (!result.value) return 0;
  return Math.max(0, Math.min(100, (result.value.totalScore / result.value.fullScore) * 100));
});

function objectionStatusLabel(status: string) {
  if (status === 'resolved') return '已处理';
  if (status === 'rejected') return '已驳回';
  return '已提交';
}
</script>

<template>
  <div>
    <header class="stu-top">
      <div class="wordmark"><b>考试系统</b><span>RESULT</span></div>
      <span class="exam-name"><b>{{ result?.title ?? store.exam?.title ?? '成绩' }}</b></span>
      <div class="spacer" />
      <StudentNotifyLink />
      <div class="cand"><span class="n">{{ store.candidate?.name }}</span><span class="t">{{ store.candidate?.ticketNo }}</span></div>
    </header>

    <div v-if="loading" class="score-wrap">
      <div class="skeleton" style="width: 40%; height: 28px" />
      <div class="skeleton mt-24" style="width: 70%; height: 90px" />
      <div class="skeleton mt-16" style="width: 100%; height: 160px" />
    </div>

    <div v-else-if="state === 'not_published'" class="locked">
      <div class="eyebrow">RESULT PENDING</div>
      <h2 class="h2">成绩尚未发布</h2>
      <p class="hint mt-8">教师完成阅卷、差异复核并发布成绩后，这里会自动更新。</p>
      <RouterLink :to="`/student/${examId}/submitted`" class="btn mt-16">返回交卷页</RouterLink>
    </div>

    <div v-else-if="state === 'not_found' || state === 'purged'" class="locked">
      <div class="eyebrow">RESULT UNAVAILABLE</div>
      <h2 class="h2">{{ state === 'purged' ? '成绩已过保留期' : '尚未找到你的答卷' }}</h2>
      <p class="hint mt-8">{{ message || '请确认使用正确的姓名与准考证号进入本场考试。' }}</p>
      <RouterLink :to="`/student/${examId}/entry`" class="btn mt-16">返回入口</RouterLink>
    </div>

    <div v-else-if="result" class="score-wrap">
      <div class="row between">
        <div class="eyebrow">EXAM RESULT · {{ result.subject }}</div>
        <StatusTag status="published" />
      </div>

      <section class="score-hero mt-16">
        <div>
          <div class="eyebrow">TOTAL SCORE</div>
          <div class="score-total">{{ result.totalScore }}<small> / {{ result.fullScore }}</small></div>
          <div class="row mt-8">
            <span class="tag" :class="result.passed ? 'tag--ok' : 'tag--bad'">{{ result.passed ? '及格' : '未及格' }}</span>
            <span class="hint">及格线 {{ result.passScore }}</span>
          </div>
        </div>
        <div class="grid g-3">
          <div class="stat-card"><span class="k">客观分</span><span class="v">{{ result.objectiveScore ?? '—' }}</span></div>
          <div class="stat-card"><span class="k">主观分</span><span class="v">{{ result.subjectiveScore ?? '—' }}</span></div>
          <div class="stat-card"><span class="k">发布时间</span><span class="v" style="font-size: 14px">{{ formatDateTime(result.publishedAt) }}</span></div>
        </div>
      </section>

      <div class="score-bar mt-16"><i :style="{ width: `${scorePercent}%` }" :class="{ 'is-fail': !result.passed }" /></div>

      <div v-if="!result.questionScores" class="banner mt-24">
        本场考试仅公布总分，未开放逐题得分、正确答案与解析。如需了解评分依据，可在异议期内提交申请。
      </div>

      <section v-if="result.questionScores" class="mt-24">
        <div class="row between">
          <h2 class="h2">逐题得分</h2>
          <span class="hint">共 {{ result.questionScores.length }} 题</span>
        </div>
        <div class="panel mt-16">
          <div class="table-wrap">
            <table class="table">
              <thead><tr><th>题号</th><th>题型</th><th class="num">得分</th><th class="num">满分</th><th>正确答案</th><th>异议</th></tr></thead>
              <tbody>
                <tr v-for="item in result.questionScores" :key="item.no">
                  <td class="mono">{{ item.no }}</td>
                  <td>{{ TYPE_LABEL[item.type] ?? item.type }}</td>
                  <td class="num">{{ item.score ?? '—' }}</td>
                  <td class="num">{{ item.maxScore }}</td>
                  <td class="mono">{{ result.correctAnswers ? displayAnswer(answerMap.get(item.no)) : '未开放' }}</td>
                  <td>
                    <button
                      v-if="result.objectionWindow.open"
                      class="btn btn--sm"
                      :disabled="objectionMap.has(item.questionId)"
                      @click="openObjection(item.no)"
                    >
                      {{ objectionMap.has(item.questionId) ? objectionStatusLabel(objectionMap.get(item.questionId)!.status) : '申请复核' }}
                    </button>
                    <span v-else class="hint">—</span>
                  </td>
                </tr>
              </tbody>
            </table>
          </div>
        </div>
      </section>

      <section v-if="result.analysis" class="mt-24">
        <h2 class="h2">解析与采分点</h2>
        <div class="stack mt-16">
          <details v-for="a in result.analysis" :key="a.no" class="analysis-card">
            <summary>
              <span class="mono">第 {{ a.no }} 题</span>
              <span class="hint">正确答案：{{ displayAnswer(answerMap.get(a.no)) }}</span>
            </summary>
            <div class="analysis-card__body">
              <p class="small" style="white-space: pre-wrap">{{ a.analysis || '暂无解析' }}</p>
              <div v-if="a.rubrics.length" class="rubrics">
                <div v-for="r in a.rubrics" :key="r.id" class="rubric-row">
                  <span class="mono">{{ r.score }} 分</span>
                  <span>{{ r.description }}</span>
                </div>
              </div>
            </div>
          </details>
        </div>
      </section>

      <section class="mt-24">
        <div class="row between">
          <h2 class="h2">成绩异议</h2>
          <span class="hint" v-if="result.objectionWindow.open">异议截止 {{ formatDateTime(result.objectionWindow.deadline) }}</span>
          <span class="hint" v-else>异议期已结束</span>
        </div>
        <div v-if="!result.objections.length" class="banner mt-16">
          暂无异议记录。{{ result.objectionWindow.open ? '如对某题评分有疑问，可在上方逐题提交，每题限一次。' : '' }}
        </div>
        <div v-else class="panel mt-16">
          <div class="panel__bd stack">
            <div v-for="o in result.objections" :key="o.questionId" class="objection-row">
              <div class="row between">
                <span class="mono">题目 {{ questionNoById.get(o.questionId) ?? '—' }}</span>
                <span class="tag" :class="o.status === 'resolved' ? 'tag--ok' : o.status === 'rejected' ? 'tag--muted' : 'tag--warn'">
                  {{ objectionStatusLabel(o.status) }}
                </span>
              </div>
              <div class="hint">提交于 {{ formatDateTime(o.createdAt) }}</div>
              <div v-if="o.conclusion" class="small mt-8">处理结论：{{ o.conclusion }}</div>
            </div>
          </div>
        </div>
      </section>

      <div class="banner mt-24">
        成绩以服务端记录为准。成绩发布后的调整会生成新版本并通知你，历史版本仅管理员可查。
      </div>
    </div>

    <AppModal v-if="modalQuestion" :title="`第 ${modalQuestion.no} 题 · 成绩异议`" @close="modalQuestion = null">
      <div class="stack">
        <p class="hint" style="margin: 0">请说明你认为评分存在的问题。教师会复核该题采分点与作答，并在处理后通知你。</p>
        <div class="field">
          <label class="label">异议理由</label>
          <textarea v-model="reason" class="textarea" placeholder="例如：我的作答已包含第三个采分点的关键表述，请复核。" />
        </div>
        <div v-if="error" class="banner banner--bad">{{ error }}</div>
        <div class="banner">每题仅可提交一次异议；提交后不可撤回。</div>
      </div>
      <template #footer>
        <button class="btn" @click="modalQuestion = null">取消</button>
        <button class="btn btn--primary" :disabled="submitting" @click="submitObjection">{{ submitting ? '提交中…' : '提交异议' }}</button>
      </template>
    </AppModal>
  </div>
</template>

<style scoped>
.score-bar{ height: 5px; background: var(--bg-3); overflow: hidden; }
.score-bar i{ display:block; height:100%; background: var(--navy-700); }
.score-bar i.is-fail{ background: var(--red); }
.analysis-card{ border:1px solid var(--line); background:#fff; }
.analysis-card summary{ padding:13px 16px; cursor:pointer; display:flex; gap:14px; align-items:center; list-style:none; }
.analysis-card summary::-webkit-details-marker{ display:none; }
.analysis-card__body{ border-top:1px solid var(--line); padding:16px; }
.rubrics{ margin-top:12px; border-top:1px dashed var(--line); padding-top:10px; display:flex; flex-direction:column; gap:7px; }
.rubric-row{ display:grid; grid-template-columns:52px 1fr; gap:12px; font-size:11.5px; color:var(--fg-2); }
.rubric-row .mono{ color:var(--navy-700); font-size:10.5px; }
.objection-row{ padding:10px 0; border-bottom:1px solid var(--line); }
.objection-row:last-child{ border-bottom:0; }
</style>
