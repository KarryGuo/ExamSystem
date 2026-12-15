<script setup lang="ts">
import { computed, onMounted, ref } from 'vue';
import { errorMessage, formatDateTime, request } from '../../lib/api';
import { useUiStore } from '../../stores/ui';
import AppModal from '../../components/AppModal.vue';
import StatusTag from '../../components/StatusTag.vue';

interface ExamItem { id: string; title: string; subject: string; status: string; startAt: string }
interface Batch { id: string; ratio: number; sampleSize: number; drawnAt: string; total: number; completed: number; adjusted: number; note: string | null }
interface Sample {
  id: string;
  attemptId: string;
  no: number;
  studentName: string;
  ticketNo: string;
  status: string;
  originalScore: number | null;
  reviewedScore: number | null;
  diffRatio: number | null;
  conclusion: string | null;
  createdAt: string;
  completedAt: string | null;
}
interface RevealData {
  attemptId: string;
  answers: Array<{ no: number; type: string; stem: string; maxScore: number; value: unknown; finalScore: number | null }>;
}

const ui = useUiStore();
const exams = ref<ExamItem[]>([]);
const examId = ref('');
const batches = ref<Batch[]>([]);
const samples = ref<Sample[]>([]);
const loading = ref(true);
const error = ref('');
const showDraw = ref(false);
const drawRatio = ref(0.1);
const drawScope = ref<'confirmed' | 'diff_samples'>('confirmed');
const drawing = ref(false);
const reviewing = ref<Sample | null>(null);
const reviewStatus = ref<'passed' | 'adjusted' | 'voided'>('passed');
const reviewedScore = ref<number | null>(null);
const conclusion = ref('');
const submitting = ref(false);
const revealTarget = ref('');
const revealReason = ref('');
const revealData = ref<RevealData | null>(null);

async function loadExams() {
  loading.value = true;
  try {
    const res = await request<{ items: ExamItem[] }>('/admin/exams');
    exams.value = res.items;
    if (!examId.value && res.items.length) examId.value = res.items[0].id;
    if (examId.value) await loadSamples();
  } catch (err) {
    error.value = errorMessage(err);
  } finally {
    loading.value = false;
  }
}

async function loadSamples() {
  if (!examId.value) return;
  try {
    const res = await request<{ batches: Batch[]; samples: Sample[] }>(`/admin/exams/${examId.value}/review-samples`);
    batches.value = res.batches;
    samples.value = res.samples;
  } catch (err) {
    error.value = errorMessage(err);
  }
}

onMounted(loadExams);

const stats = computed(() => ({
  total: samples.value.length,
  completed: samples.value.filter((s) => s.status !== 'pending').length,
  adjusted: samples.value.filter((s) => s.status === 'adjusted').length,
}));

async function draw() {
  drawing.value = true;
  error.value = '';
  try {
    const res = await request<{ batchId: string; sampleSize: number }>(`/admin/exams/${examId.value}/review-samples/draw`, {
      method: 'POST',
      body: { ratio: Number(drawRatio.value), scope: drawScope.value },
    });
    ui.push(`已抽取 ${res.sampleSize} 份样本`, 'ok');
    showDraw.value = false;
    await loadSamples();
  } catch (err) {
    error.value = errorMessage(err);
  } finally {
    drawing.value = false;
  }
}

function openReview(s: Sample) {
  reviewing.value = s;
  reviewStatus.value = 'passed';
  reviewedScore.value = s.originalScore;
  conclusion.value = '';
}

async function submitReview() {
  if (!reviewing.value) return;
  if (conclusion.value.trim().length < 2) {
    error.value = '请填写复核结论';
    return;
  }
  submitting.value = true;
  error.value = '';
  try {
    await request(`/admin/review-samples/${reviewing.value.id}/submit`, {
      method: 'POST',
      body: {
        status: reviewStatus.value,
        reviewedScore: reviewStatus.value === 'adjusted' ? Number(reviewedScore.value ?? 0) : undefined,
        conclusion: conclusion.value.trim(),
      },
    });
    ui.push('抽查结果已提交', 'ok');
    reviewing.value = null;
    await loadSamples();
  } catch (err) {
    error.value = errorMessage(err);
  } finally {
    submitting.value = false;
  }
}

async function reveal(attemptId: string) {
  revealTarget.value = attemptId;
  revealReason.value = '';
  revealData.value = null;
}

async function doReveal() {
  if (revealReason.value.trim().length < 4) {
    error.value = '请填写查看原因（至少 4 个字）';
    return;
  }
  try {
    revealData.value = await request<RevealData>(`/admin/attempts/${revealTarget.value}/reveal`, {
      method: 'POST',
      body: { reason: revealReason.value.trim(), confirm: true },
    });
    ui.push('已记录查看行为并写入审计', 'warn');
  } catch (err) {
    error.value = errorMessage(err);
  }
}

function displayAnswer(value: unknown): string {
  if (value === null || value === undefined) return '（空答）';
  if (Array.isArray(value)) return value.map((x) => String(x)).join(' / ');
  return String(value);
}
</script>

<template>
  <div class="app-page">
    <div class="page-head">
      <div>
        <div class="eyebrow">A5 · SAMPLING</div>
        <h1 class="h1">抽查复核</h1>
        <p class="sub">
          按比例随机抽取已确认的主观题评分进行复核；发现偏差时可调整并留下结论。抽查不阻塞成绩发布，结果进入审计与看板。
        </p>
      </div>
      <div class="actions">
        <select v-model="examId" class="input is-sm" style="width: 260px" @change="loadSamples">
          <option value="">选择考试</option>
          <option v-for="e in exams" :key="e.id" :value="e.id">{{ e.title }}</option>
        </select>
        <button class="btn" :disabled="!examId" @click="loadSamples">刷新</button>
        <button class="btn btn--primary" :disabled="!examId" @click="showDraw = true">随机抽查</button>
      </div>
    </div>

    <div v-if="error" class="banner banner--bad">{{ error }}</div>

    <div class="grid g-3">
      <div class="stat-card"><span class="k">样本总数</span><span class="v">{{ stats.total }}</span></div>
      <div class="stat-card is-dark"><span class="k">已完成</span><span class="v">{{ stats.completed }}</span><span class="d">批次 {{ batches.length }}</span></div>
      <div class="stat-card"><span class="k">抽查调整</span><span class="v">{{ stats.adjusted }}</span><span class="d">需在审计中说明原因</span></div>
    </div>

    <section class="panel">
      <div class="panel__hd"><h3>抽查批次</h3></div>
      <div class="panel__bd is-flush">
        <div v-if="batches.length === 0" class="empty">尚未抽取样本</div>
        <div v-else class="table-wrap">
          <table class="tbl">
            <thead><tr><th>抽取时间</th><th class="num">比例</th><th class="num">样本</th><th class="num">完成</th><th class="num">调整</th><th>状态</th></tr></thead>
            <tbody>
              <tr v-for="b in batches" :key="b.id">
                <td class="small muted">{{ formatDateTime(b.drawnAt) }}</td>
                <td class="num">{{ (b.ratio * 100).toFixed(0) }}%</td>
                <td class="num">{{ b.total }}</td>
                <td class="num">{{ b.completed }}</td>
                <td class="num">{{ b.adjusted }}</td>
                <td><span class="tag" :class="b.completed >= b.total ? 'tag--ok' : 'tag--warn'">{{ b.completed >= b.total ? '已完成' : '进行中' }}</span></td>
              </tr>
            </tbody>
          </table>
        </div>
      </div>
    </section>

    <section class="panel">
      <div class="panel__hd"><h3>样本明细</h3><span class="hint">{{ samples.length }} 份</span></div>
      <div class="panel__bd is-flush">
        <div v-if="loading" class="panel__bd"><div class="skeleton" /></div>
        <div v-else-if="samples.length === 0" class="empty">暂无样本</div>
        <div v-else class="table-wrap">
          <table class="tbl">
            <thead><tr><th>考生</th><th class="num">题号</th><th class="num">原分</th><th class="num">复核分</th><th class="num">差异</th><th>状态</th><th></th></tr></thead>
            <tbody>
              <tr v-for="s in samples" :key="s.id">
                <td><div class="strong">{{ s.studentName }}</div><div class="small muted mono">{{ s.ticketNo }}</div></td>
                <td class="num">{{ s.no }}</td>
                <td class="num">{{ s.originalScore ?? '—' }}</td>
                <td class="num">{{ s.reviewedScore ?? '—' }}</td>
                <td class="num">{{ s.diffRatio === null ? '—' : `${(s.diffRatio * 100).toFixed(1)}%` }}</td>
                <td><StatusTag :status="s.status === 'pending' ? 'pending' : s.status" /></td>
                <td class="right">
                  <div class="row end" style="gap: 6px; flex-wrap: nowrap">
                    <button class="btn btn--sm btn--ghost" @click="reveal(s.attemptId)">查看答卷</button>
                    <button v-if="s.status === 'pending'" class="btn btn--sm" @click="openReview(s)">复核</button>
                    <span v-else class="hint">{{ s.conclusion ?? '—' }}</span>
                  </div>
                </td>
              </tr>
            </tbody>
          </table>
        </div>
      </div>
    </section>

    <AppModal v-if="showDraw" title="随机抽查" @close="showDraw = false">
      <div class="stack">
        <div class="field">
          <label>抽查比例</label>
          <input v-model.number="drawRatio" type="number" min="0.05" max="0.5" step="0.05" class="input" />
          <span class="help">范围 5% ~ 50%，考试策略默认 10%。</span>
        </div>
        <div class="field">
          <label>抽样范围</label>
          <select v-model="drawScope" class="input">
            <option value="confirmed">全部已确认评分</option>
            <option value="diff_samples">仅差异样本</option>
          </select>
        </div>
        <div class="banner">抽取后生成新批次，样本进入待复核状态；不影响成绩发布。</div>
      </div>
      <template #footer>
        <button class="btn" @click="showDraw = false">取消</button>
        <button class="btn btn--primary" :disabled="drawing" @click="draw">{{ drawing ? '抽取中…' : '开始抽查' }}</button>
      </template>
    </AppModal>

    <AppModal v-if="reviewing" :title="`抽查复核 · ${reviewing.studentName} 第 ${reviewing.no} 题`" @close="reviewing = null">
      <div class="stack">
        <div class="kv">
          <dt>原分</dt><dd class="mono">{{ reviewing.originalScore ?? '—' }}</dd>
          <dt>AI 差异</dt><dd class="mono">{{ reviewing.diffRatio === null ? '—' : `${(reviewing.diffRatio * 100).toFixed(1)}%` }}</dd>
        </div>
        <div class="field">
          <label>复核结果</label>
          <select v-model="reviewStatus" class="input">
            <option value="passed">维持原分</option>
            <option value="adjusted">调整分数</option>
            <option value="voided">作废该题评分</option>
          </select>
        </div>
        <div v-if="reviewStatus === 'adjusted'" class="field">
          <label>复核分数</label>
          <input v-model.number="reviewedScore" type="number" min="0" class="input" />
        </div>
        <div class="field">
          <label>复核结论</label>
          <textarea v-model="conclusion" class="input" rows="3" placeholder="说明复核依据" />
        </div>
      </div>
      <template #footer>
        <button class="btn" @click="reviewing = null">取消</button>
        <button class="btn btn--primary" :disabled="submitting" @click="submitReview">提交复核</button>
      </template>
    </AppModal>

    <AppModal v-if="revealTarget" title="查看答卷正文" wide @close="revealTarget = ''; revealData = null">
      <div v-if="!revealData" class="stack">
        <div class="banner banner--warn">查看学生答卷正文属于敏感操作，需填写原因并二次确认，操作会写入审计日志。</div>
        <div class="field">
          <label>查看原因</label>
          <textarea v-model="revealReason" class="input" rows="3" placeholder="如：抽查发现评分异常，需核对原始作答" />
        </div>
        <div class="row end">
          <button class="btn" @click="revealTarget = ''">取消</button>
          <button class="btn btn--primary" @click="doReveal">确认查看</button>
        </div>
      </div>
      <div v-else class="stack">
        <div v-for="a in revealData.answers" :key="a.no" class="reveal-row">
          <div class="row between">
            <span class="mono">第 {{ a.no }} 题</span>
            <span class="small muted">{{ a.finalScore ?? '—' }} / {{ a.maxScore }} 分</span>
          </div>
          <p class="small">{{ a.stem }}</p>
          <div class="answer">{{ displayAnswer(a.value) }}</div>
        </div>
      </div>
    </AppModal>
  </div>
</template>

<style scoped>
.reveal-row{ border-bottom:1px solid var(--line); padding-bottom:12px; }
.reveal-row p{ margin:6px 0; }
.answer{ background:var(--bg-2); border:1px solid var(--line); padding:10px 12px; font-size:12px; white-space:pre-wrap; }
</style>
