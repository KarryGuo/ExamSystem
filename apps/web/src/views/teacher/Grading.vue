<script setup lang="ts">
import { computed, onMounted, ref } from 'vue';
import { useRoute, useRouter } from 'vue-router';
import { TYPE_LABEL } from '@exam/shared';
import { errorMessage, formatDateTime, request } from '../../lib/api';
import { useUiStore } from '../../stores/ui';
import StatusTag from '../../components/StatusTag.vue';
import AppModal from '../../components/AppModal.vue';

interface Rubric { id: string; seq: number; description: string; score: number }
interface TaskItem {
  taskId: string;
  attemptId: string;
  questionId: string;
  no: number;
  type: string;
  stem: string;
  maxScore: number;
  studentName: string;
  ticketNo: string;
  answer: unknown;
  status: string;
  aiStatus: string | null;
  suspectedInjection: boolean;
  aiSuggestedScore: number | null;
  aiConfidence: number | null;
  aiHitRubricIds: string[];
  teacherScore: number | null;
  finalScore: number | null;
  diffFlag: boolean | null;
  diffRatio: number | null;
  diffReviewStatus: string | null;
  rubrics: Rubric[];
}
interface QueueData {
  summary: { total: number; pending: number; diffPending: number; injection: number; confirmed: number };
  items: TaskItem[];
}
interface AiInvocation {
  id: string;
  provider: string;
  model: string;
  modelVersion: string;
  status: string;
  parsedOutput: any;
  rawOutput: string | null;
  latencyMs: number | null;
  createdAt: string;
  payloadContainsPII: boolean;
}

const route = useRoute();
const router = useRouter();
const ui = useUiStore();
const examId = route.params.examId as string;
const queue = ref<QueueData | null>(null);
const loading = ref(true);
const error = ref('');
const filter = ref<'all' | 'pending' | 'diff' | 'ai'>('all');
const selectedId = ref('');
const score = ref<number | null>(null);
const hitRubrics = ref<string[]>([]);
const comment = ref('');
const submitting = ref(false);
const requesting = ref(false);
const invocations = ref<AiInvocation[]>([]);
const showInvocations = ref(false);
const diffDecision = ref<'accept_teacher' | 'adjust'>('accept_teacher');
const diffScore = ref<number | null>(null);
const diffReason = ref('');
const diffSubmitting = ref(false);

async function load(silent = false) {
  if (!silent) loading.value = true;
  try {
    const res = await request<QueueData>(`/teacher/exams/${examId}/grading/queue`, { query: { by: 'question' } });
    queue.value = res;
    if (!selectedId.value && res.items.length) selectedId.value = res.items[0].taskId;
    const still = res.items.find((i) => i.taskId === selectedId.value);
    if (!still && res.items.length) selectedId.value = res.items[0].taskId;
    syncSelection();
  } catch (err) {
    error.value = errorMessage(err);
  } finally {
    loading.value = false;
  }
}

onMounted(() => load());

const items = computed(() => queue.value?.items ?? []);
const filtered = computed(() => {
  if (filter.value === 'pending') return items.value.filter((i) => ['pending', 'manual_required', 'ai_suggested'].includes(i.status));
  if (filter.value === 'diff') return items.value.filter((i) => i.diffReviewStatus === 'pending');
  if (filter.value === 'ai') return items.value.filter((i) => i.aiSuggestedScore !== null);
  return items.value;
});
const current = computed(() => items.value.find((i) => i.taskId === selectedId.value) ?? null);

function syncSelection() {
  const item = current.value;
  if (!item) return;
  score.value = item.teacherScore ?? item.finalScore ?? item.aiSuggestedScore ?? null;
  hitRubrics.value = [...(item.aiHitRubricIds ?? [])];
  comment.value = '';
  diffDecision.value = 'accept_teacher';
  diffScore.value = item.teacherScore ?? item.finalScore ?? 0;
  diffReason.value = '';
}

function select(task: TaskItem) {
  selectedId.value = task.taskId;
  showInvocations.value = false;
  syncSelection();
}

function toggleRubric(id: string) {
  const set = new Set(hitRubrics.value);
  if (set.has(id)) set.delete(id);
  else set.add(id);
  hitRubrics.value = [...set];
  // 勾选采分点自动合计建议分，教师仍可手改
  score.value = Math.round(hitRubrics.value.reduce((a, id2) => a + Number(current.value?.rubrics.find((r) => r.id === id2)?.score ?? 0), 0) * 100) / 100;
}

function displayAnswer(value: unknown): string {
  if (value === null || value === undefined) return '（空答）';
  if (Array.isArray(value)) return value.map((x) => String(x)).join(' / ');
  if (typeof value === 'object') return JSON.stringify(value);
  return String(value);
}

async function confirmScore() {
  if (!current.value) return;
  if (score.value === null || score.value < 0 || score.value > current.value.maxScore) {
    error.value = `分数需在 0 ~ ${current.value.maxScore} 之间`;
    return;
  }
  submitting.value = true;
  error.value = '';
  try {
    await request(`/teacher/grading/tasks/${current.value.taskId}/confirm`, {
      method: 'POST',
      body: { score: Number(score.value), hitRubricIds: hitRubrics.value, comment: comment.value.trim() || undefined },
    });
    ui.push('分数已确认', 'ok');
    await load(true);
  } catch (err) {
    error.value = errorMessage(err);
  } finally {
    submitting.value = false;
  }
}

async function requestAi() {
  if (!current.value) return;
  requesting.value = true;
  error.value = '';
  try {
    await request(`/teacher/grading/tasks/${current.value.taskId}/ai-suggest`, { method: 'POST' });
    ui.push('AI 建议分已排队，失败会自动转人工', 'ok');
    window.setTimeout(() => load(true), 1600);
  } catch (err) {
    error.value = errorMessage(err);
  } finally {
    requesting.value = false;
  }
}

async function openInvocations() {
  if (!current.value) return;
  try {
    invocations.value = await request<AiInvocation[]>(`/teacher/grading/tasks/${current.value.taskId}/ai-invocations`);
    showInvocations.value = true;
  } catch (err) {
    error.value = errorMessage(err);
  }
}

async function submitDiff() {
  if (!current.value) return;
  if (diffReason.value.trim().length < 2) {
    error.value = '请填写复核结论';
    return;
  }
  if (diffDecision.value === 'adjust' && (diffScore.value === null || diffScore.value < 0 || diffScore.value > current.value.maxScore)) {
    error.value = `调整分数需在 0 ~ ${current.value.maxScore} 之间`;
    return;
  }
  diffSubmitting.value = true;
  error.value = '';
  try {
    await request(`/teacher/grading/tasks/${current.value.taskId}/diff-review`, {
      method: 'POST',
      body: {
        decision: diffDecision.value,
        finalScore: diffDecision.value === 'adjust' ? Number(diffScore.value) : undefined,
        reason: diffReason.value.trim(),
      },
    });
    ui.push('差异复核已完成', 'ok');
    await load(true);
  } catch (err) {
    error.value = errorMessage(err);
  } finally {
    diffSubmitting.value = false;
  }
}

const aiHint = computed(() => {
  const s = current.value?.aiStatus;
  if (s === 'queued' || s === 'running') return 'AI 任务排队中，可先人工评分';
  if (s === 'failed' || s === 'invalid') return 'AI 调用失败，已转人工，不影响阅卷';
  if (s === 'skipped_injection') return '检测到疑似提示注入，已强制人工评分';
  return '';
});
</script>

<template>
  <div class="app-page">
    <div class="page-head">
      <div>
        <div class="eyebrow">T6 · GRADING</div>
        <h1 class="h1">主观题阅卷</h1>
        <p class="sub">
          AI 只给出采分点命中建议，最终分数由教师确认。教师分与 AI 建议分差异超过阈值时进入待复核队列，未复核完成不得发布成绩。
        </p>
      </div>
      <div class="actions">
        <button class="btn" @click="router.push('/teacher/exams')">← 考试列表</button>
        <button class="btn" @click="router.push(`/teacher/exams/${examId}/results`)">成绩与发布</button>
        <button class="btn" @click="load()">刷新</button>
      </div>
    </div>

    <div v-if="error" class="banner banner--bad">{{ error }}</div>

    <div v-if="queue" class="grid g-4">
      <div class="stat-card"><span class="k">评分任务</span><span class="v">{{ queue.summary.total }}</span></div>
      <div class="stat-card is-dark"><span class="k">待处理</span><span class="v">{{ queue.summary.pending }}</span><span class="d">含 AI 已建议</span></div>
      <div class="stat-card"><span class="k">待差异复核</span><span class="v" :style="queue.summary.diffPending ? 'color: var(--red)' : ''">{{ queue.summary.diffPending }}</span><span class="d">阻塞成绩发布</span></div>
      <div class="stat-card"><span class="k">疑似注入</span><span class="v">{{ queue.summary.injection }}</span><span class="d">强制人工</span></div>
    </div>

    <div class="split">
      <section class="panel">
        <div class="panel__hd">
          <h3>任务队列</h3>
          <div class="right">
            <div class="seg">
              <button :class="{ 'is-on': filter === 'all' }" @click="filter = 'all'">全部</button>
              <button :class="{ 'is-on': filter === 'pending' }" @click="filter = 'pending'">待阅</button>
              <button :class="{ 'is-on': filter === 'diff' }" @click="filter = 'diff'">待复核</button>
              <button :class="{ 'is-on': filter === 'ai' }" @click="filter = 'ai'">AI 建议</button>
            </div>
          </div>
        </div>
        <div class="panel__bd is-flush scroll-y">
          <div v-if="loading" class="panel__bd"><div class="skeleton" /></div>
          <div v-else-if="filtered.length === 0" class="empty">
            <div class="h3">没有对应任务</div>
            <p>客观题已自动判分，主观题在交卷后进入此队列。</p>
          </div>
          <button
            v-for="t in filtered"
            :key="t.taskId"
            type="button"
            class="task-item"
            :class="{ 'is-on': t.taskId === selectedId }"
            @click="select(t)"
          >
            <div class="row between" style="gap: 8px">
              <span class="strong">{{ t.studentName }}</span>
              <StatusTag :status="t.diffReviewStatus === 'pending' ? 'diff_pending' : t.status" />
            </div>
            <div class="small muted">第 {{ t.no }} 题 · {{ TYPE_LABEL[t.type] ?? t.type }} · {{ t.maxScore }} 分</div>
            <div class="task-item__stem">{{ t.stem }}</div>
            <div class="small mono muted">
              教师 {{ t.teacherScore ?? '—' }} / AI {{ t.aiSuggestedScore ?? '—' }} / 最终 {{ t.finalScore ?? '—' }}
            </div>
          </button>
        </div>
      </section>

      <section v-if="current" class="panel">
        <div class="panel__hd">
          <h3>{{ current.studentName }} · 第 {{ current.no }} 题</h3>
          <div class="right"><button class="btn btn--sm btn--ghost" @click="openInvocations">AI 调用记录</button></div>
        </div>
        <div class="panel__bd stack">
          <div class="stem-box">
            <div class="eyebrow">题干</div>
            <p class="small">{{ current.stem }}</p>
          </div>
          <div class="answer-box">
            <div class="eyebrow">学生作答</div>
            <p class="answer-text">{{ displayAnswer(current.answer) }}</p>
            <div v-if="current.suspectedInjection" class="banner banner--bad mt-8">疑似提示注入，系统已忽略 AI 建议，请人工评分。</div>
          </div>

          <div v-if="current.rubrics.length" class="field">
            <label>采分点命中</label>
            <div class="stack">
              <label v-for="r in current.rubrics" :key="r.id" class="check rubric-check">
                <input type="checkbox" :checked="hitRubrics.includes(r.id)" @change="toggleRubric(r.id)" />
                <span class="rubric-desc">{{ r.description }}</span>
                <span class="mono small">{{ r.score }} 分</span>
              </label>
            </div>
          </div>

          <div class="form-grid">
            <div class="field">
              <label>本题得分（满分 {{ current.maxScore }}）</label>
              <input v-model.number="score" type="number" min="0" :max="current.maxScore" step="0.5" class="input" />
            </div>
            <div class="field">
              <label>AI 建议</label>
              <div class="input" style="display: flex; align-items: center; justify-content: space-between">
                <span class="mono">{{ current.aiSuggestedScore ?? '—' }}</span>
                <span class="hint">{{ current.aiConfidence !== null ? `置信度 ${(current.aiConfidence * 100).toFixed(0)}%` : '暂无' }}</span>
              </div>
            </div>
          </div>

          <div v-if="current.diffFlag" class="banner banner--warn">
            教师分与 AI 建议分差异 {{ ((current.diffRatio ?? 0) * 100).toFixed(1) }}%，已进入差异复核队列。
          </div>
          <div v-if="aiHint" class="banner">{{ aiHint }}</div>

          <div class="field">
            <label>教师评语（可选）</label>
            <textarea v-model="comment" class="input" rows="2" placeholder="记录给分依据，学生成绩页按可见范围展示" />
          </div>

          <div class="row end">
            <button class="btn" :disabled="requesting" @click="requestAi">{{ requesting ? '排队中…' : '请求 AI 建议分' }}</button>
            <button class="btn btn--primary" :disabled="submitting" @click="confirmScore">{{ submitting ? '提交中…' : '确认本题分数' }}</button>
          </div>

          <div v-if="current.diffReviewStatus === 'pending'" class="diff-block">
            <div class="panel__hd" style="padding: 0 0 10px"><h3>差异复核</h3><span class="hint">复核完成前成绩不可发布</span></div>
            <div class="stack">
              <label class="check"><input v-model="diffDecision" type="radio" value="accept_teacher" /><span>维持教师评分（{{ current.teacherScore ?? current.finalScore }} 分）</span></label>
              <label class="check"><input v-model="diffDecision" type="radio" value="adjust" /><span>调整为</span></label>
              <input v-if="diffDecision === 'adjust'" v-model.number="diffScore" type="number" min="0" :max="current.maxScore" step="0.5" class="input" style="max-width: 160px" />
              <div class="field">
                <label>复核结论</label>
                <textarea v-model="diffReason" class="input" rows="2" placeholder="说明采纳或调整的依据" />
              </div>
              <div class="row end">
                <button class="btn btn--primary" :disabled="diffSubmitting" @click="submitDiff">{{ diffSubmitting ? '提交中…' : '提交复核' }}</button>
              </div>
            </div>
          </div>
        </div>
      </section>
      <section v-else class="panel"><div class="empty"><div class="h3">请选择左侧任务</div></div></section>
    </div>

    <AppModal v-if="showInvocations" title="AI 调用记录" wide @close="showInvocations = false">
      <div v-if="invocations.length === 0" class="empty">暂无调用记录</div>
      <div v-else class="stack">
        <div v-for="inv in invocations" :key="inv.id" class="panel">
          <div class="panel__hd">
            <h3>{{ inv.provider }} / {{ inv.model }}</h3>
            <StatusTag :status="inv.status" />
            <span class="hint">{{ formatDateTime(inv.createdAt) }}</span>
          </div>
          <div class="panel__bd">
            <div class="kv">
              <dt>模型版本</dt><dd class="mono">{{ inv.modelVersion }}</dd>
              <dt>耗时</dt><dd class="mono">{{ inv.latencyMs ?? '—' }} ms</dd>
              <dt>身份剥离</dt><dd>{{ inv.payloadContainsPII ? '异常：包含身份字段' : '是（无姓名/准考证/IP）' }}</dd>
            </div>
            <pre class="raw">{{ JSON.stringify(inv.parsedOutput ?? inv.rawOutput, null, 2) }}</pre>
          </div>
        </div>
      </div>
    </AppModal>
  </div>
</template>

<style scoped>
.scroll-y{ max-height:68vh; }
.task-item{ display:flex; flex-direction:column; gap:5px; width:100%; text-align:left; padding:13px 16px; border:0; border-bottom:1px solid var(--line); background:#fff; cursor:pointer; }
.task-item:hover{ background:var(--bg-2); }
.task-item.is-on{ background:#F1F5F9; box-shadow:inset 2px 0 0 var(--navy-700); }
.task-item__stem{ font-size:11.5px; color:var(--fg-2); overflow:hidden; text-overflow:ellipsis; white-space:nowrap; }
.stem-box,.answer-box{ border:1px solid var(--line); background:var(--bg-2); padding:14px 16px; }
.stem-box p,.answer-box p{ margin:8px 0 0; white-space:pre-wrap; line-height:1.8; }
.answer-box{ border-left:3px solid var(--navy-700); background:#fff; }
.rubric-check{ align-items:center; justify-content:space-between; border:1px solid var(--line); padding:9px 12px; }
.rubric-desc{ flex:1; }
.diff-block{ border-top:1px solid var(--line); padding-top:16px; }
.raw{ margin:12px 0 0; padding:12px; background:var(--bg-2); border:1px solid var(--line); font-family:var(--mono); font-size:10.5px; max-height:220px; overflow:auto; white-space:pre-wrap; }
</style>
