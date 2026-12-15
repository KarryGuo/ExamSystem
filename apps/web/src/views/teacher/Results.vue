<script setup lang="ts">
import { computed, onMounted, ref } from 'vue';
import { useRoute, useRouter } from 'vue-router';
import { errorMessage, formatDateTime, request } from '../../lib/api';
import { useUiStore } from '../../stores/ui';
import StatusTag from '../../components/StatusTag.vue';
import AppModal from '../../components/AppModal.vue';

interface ExamDetail {
  id: string;
  title: string;
  subject: string;
  startAt: string;
  durationMin: number;
  contentHash: string;
  resultVisibility: { showQuestionScores: boolean; showCorrectAnswers: boolean; showAnalysis: boolean };
  windows: { forceSubmitAt: string };
}
interface ResultRow {
  attemptId: string;
  name: string;
  ticketNo: string;
  className: string | null;
  status: string;
  submitType: string | null;
  totalScore: number | null;
  objectiveScore: number | null;
  subjectiveScore: number | null;
  gradeStatus: string;
  switchCount: number;
  submittedAt: string | null;
  publishedAt: string | null;
  resultVersion: number | null;
  published: boolean;
}
interface Analytics {
  participants: number;
  average: number;
  max: number;
  min: number;
  passRate: number;
  passScore: number;
  aiDiffRate: number;
  pendingReview: number;
  pendingDiff: number;
  distribution: Array<{ label: string; count: number }>;
  perQuestion: Array<{ questionId: string; no: number; type: string; maxScore: number; answered: number; average: number | null; correctRate: number }>;
  classComparison: Array<{ className: string; count: number; average: number; passRate: number }>;
}
interface ExportRow { id: string; type: string; status: string; createdAt: string; completedAt: string | null }
interface Objection {
  id: string;
  studentName: string;
  ticketNo: string;
  no: number;
  reason: string;
  status: string;
  conclusion: string | null;
  createdAt: string;
  handledAt: string | null;
}

const route = useRoute();
const router = useRouter();
const ui = useUiStore();
const examId = route.params.examId as string;
const exam = ref<ExamDetail | null>(null);
const rows = ref<ResultRow[]>([]);
const analytics = ref<Analytics | null>(null);
const exportsList = ref<ExportRow[]>([]);
const objections = ref<Objection[]>([]);
const loading = ref(true);
const error = ref('');
const publishing = ref(false);
const note = ref('');
const visibility = ref({ showQuestionScores: false, showCorrectAnswers: false, showAnalysis: false });
const visibilityDirty = ref(false);
const exporting = ref<string>('');
const downloadUrls = ref<Record<string, string>>({});
const handling = ref<Objection | null>(null);
const handleStatus = ref<'resolved' | 'rejected'>('resolved');
const handleConclusion = ref('');

async function load() {
  loading.value = true;
  error.value = '';
  try {
    const [detail, res, ana, exp, obj] = await Promise.all([
      request<ExamDetail>(`/teacher/exams/${examId}`),
      request<{ items: ResultRow[] }>(`/teacher/exams/${examId}/results`),
      request<Analytics>(`/teacher/exams/${examId}/analytics`),
      request<{ items: ExportRow[] }>(`/teacher/exams/${examId}/exports`),
      request<{ items: Objection[] }>(`/teacher/exams/${examId}/objections`),
    ]);
    exam.value = detail;
    visibility.value = { ...detail.resultVisibility };
    rows.value = res.items;
    analytics.value = ana;
    exportsList.value = exp.items;
    objections.value = obj.items;
  } catch (err) {
    error.value = errorMessage(err);
  } finally {
    loading.value = false;
  }
}

onMounted(load);

const stats = computed(() => rows.value.filter((r) => r.status !== 'voided'));
const publishedCount = computed(() => rows.value.filter((r) => r.published).length);
const blocked = computed(() => Boolean(analytics.value && (analytics.value.pendingDiff > 0 || analytics.value.pendingReview > 0)));

async function saveVisibility() {
  try {
    await request(`/teacher/exams/${examId}/result-visibility`, {
      method: 'PUT',
      body: visibility.value,
    });
    visibilityDirty.value = false;
    ui.push('成绩可见范围已更新', 'ok');
  } catch (err) {
    error.value = errorMessage(err);
  }
}

async function publish() {
  publishing.value = true;
  error.value = '';
  try {
    const res = await request<{ published: number; blocked?: number }>(`/teacher/exams/${examId}/results/publish`, {
      method: 'POST',
      body: { attemptIds: null, note: note.value.trim() || undefined },
    });
    ui.push(`已发布 ${res.published ?? publishedCount.value} 份成绩`, 'ok');
    await load();
  } catch (err) {
    error.value = errorMessage(err);
  } finally {
    publishing.value = false;
  }
}

const exportTypes = [
  { type: 'score_xlsx', label: '成绩单 XLSX' },
  { type: 'analysis_xlsx', label: '分析 XLSX' },
  { type: 'answer_sheet_pdf', label: '答题卡 PDF' },
  { type: 'analysis_pdf', label: '分析报告 PDF' },
];

async function createExport(type: string) {
  exporting.value = type;
  error.value = '';
  try {
    const res = await request<{ exportId: string }>(`/teacher/exams/${examId}/exports`, { method: 'POST', body: { type } });
    for (let i = 0; i < 20; i += 1) {
      await new Promise((r) => window.setTimeout(r, 1200));
      const st = await request<{ status: string; downloadUrl: string | null; errorCode: string | null }>(`/teacher/exports/${res.exportId}`);
      // 导出任务完成后端状态为 completed（兼容 succeeded 旧值），两者都应结束轮询
      if ((st.status === 'succeeded' || st.status === 'completed') && st.downloadUrl) {
        downloadUrls.value[res.exportId] = st.downloadUrl;
        window.open(st.downloadUrl, '_blank');
        ui.push('导出完成，已开始下载', 'ok');
        break;
      }
      if (st.status === 'failed') {
        error.value = `导出失败：${st.errorCode ?? '未知错误'}`;
        break;
      }
    }
    exportsList.value = (await request<{ items: ExportRow[] }>(`/teacher/exams/${examId}/exports`)).items;
  } catch (err) {
    error.value = errorMessage(err);
  } finally {
    exporting.value = '';
  }
}

async function getDownload(id: string) {
  try {
    const st = await request<{ downloadUrl: string | null }>(`/teacher/exports/${id}`);
    if (st.downloadUrl) window.open(st.downloadUrl, '_blank');
    else ui.push('文件尚未生成完成', 'warn');
  } catch (err) {
    error.value = errorMessage(err);
  }
}

function openHandling(o: Objection) {
  handling.value = o;
  handleStatus.value = 'resolved';
  handleConclusion.value = '';
}

async function submitHandle() {
  if (!handling.value) return;
  if (handleConclusion.value.trim().length < 2) {
    error.value = '请填写处理结论';
    return;
  }
  try {
    await request(`/teacher/objections/${handling.value.id}/handle`, {
      method: 'POST',
      body: { status: handleStatus.value, conclusion: handleConclusion.value.trim() },
    });
    ui.push('异议已处理', 'ok');
    handling.value = null;
    await load();
  } catch (err) {
    error.value = errorMessage(err);
  }
}

const maxBucket = computed(() => Math.max(1, ...(analytics.value?.distribution ?? []).map((b) => b.count)));
</script>

<template>
  <div class="app-page">
    <div class="page-head">
      <div>
        <div class="eyebrow">T7 · RESULTS</div>
        <h1 class="h1">{{ exam?.title ?? '成绩与发布' }}</h1>
        <p class="sub">
          待复核差异会阻塞发布。发布按整场进行，成绩页按「可见范围」裁剪逐题得分、答案与解析；发布后调整会生成新版本并通知学生。
        </p>
      </div>
      <div class="actions">
        <button class="btn" @click="router.push('/teacher/exams')">← 考试列表</button>
        <button class="btn" @click="router.push(`/teacher/exams/${examId}/grading`)">返回阅卷</button>
        <button class="btn" @click="load">刷新</button>
      </div>
    </div>

    <div v-if="error" class="banner banner--bad">{{ error }}</div>
    <div v-if="blocked" class="banner banner--warn">
      仍有 {{ analytics?.pendingDiff }} 项差异待复核、{{ analytics?.pendingReview }} 项评阅未完成，成绩发布被阻塞。
    </div>

    <div v-if="analytics" class="grid g-4">
      <div class="stat-card is-dark"><span class="k">参考人数</span><span class="v">{{ analytics.participants }}</span><span class="d">及格线 {{ analytics.passScore }}</span></div>
      <div class="stat-card"><span class="k">平均分</span><span class="v">{{ analytics.average }}</span><span class="d">最高 {{ analytics.max }} / 最低 {{ analytics.min }}</span></div>
      <div class="stat-card"><span class="k">及格率</span><span class="v">{{ analytics.passRate }}<small>%</small></span></div>
      <div class="stat-card"><span class="k">AI 差异率</span><span class="v">{{ analytics.aiDiffRate }}<small>%</small></span><span class="d">待复核 {{ analytics.pendingDiff }}</span></div>
    </div>

    <div class="split">
      <section class="panel">
        <div class="panel__hd">
          <h3>发布成绩</h3>
          <span class="hint">已发布 {{ publishedCount }} / {{ stats.length }}</span>
        </div>
        <div class="panel__bd stack">
          <div class="field">
            <label>发布说明（可选）</label>
            <input v-model="note" class="input" placeholder="如：本次成绩已完成复核，异议期 3 个工作日" />
          </div>
          <div class="row">
            <button class="btn btn--primary" :disabled="publishing || blocked" @click="publish">
              {{ publishing ? '发布中…' : '发布全部成绩' }}
            </button>
            <span v-if="blocked" class="hint">需先完成差异复核</span>
          </div>
        </div>
      </section>

      <section class="panel">
        <div class="panel__hd">
          <h3>成绩可见范围</h3>
          <div class="right">
            <button class="btn btn--sm" :disabled="!visibilityDirty" @click="saveVisibility">保存</button>
          </div>
        </div>
        <div class="panel__bd stack">
          <label class="check"><input v-model="visibility.showQuestionScores" type="checkbox" @change="visibilityDirty = true" /><span>公布逐题得分</span></label>
          <label class="check"><input v-model="visibility.showCorrectAnswers" type="checkbox" @change="visibilityDirty = true" /><span>公布正确答案</span></label>
          <label class="check"><input v-model="visibility.showAnalysis" type="checkbox" @change="visibilityDirty = true" /><span>公布解析与采分点</span></label>
          <div class="hint">范围关闭时，成绩页仅显示总分；异议入口不受影响。</div>
        </div>
      </section>
    </div>

    <section class="panel">
      <div class="panel__hd"><h3>分数段分布</h3><span class="hint">按满分百分比十档</span></div>
      <div class="panel__bd">
        <div class="dist">
          <div v-for="b in analytics?.distribution ?? []" :key="b.label" class="dist-col">
            <span class="dist-count mono">{{ b.count }}</span>
            <div class="dist-bar"><i :style="{ height: `${(b.count / maxBucket) * 100}%` }" /></div>
            <span class="dist-label">{{ b.label }}</span>
          </div>
        </div>
      </div>
    </section>

    <section class="panel">
      <div class="panel__hd"><h3>成绩明细</h3><span class="hint">{{ rows.length }} 份答卷</span></div>
      <div class="panel__bd is-flush">
        <div v-if="loading" class="panel__bd"><div class="skeleton" /></div>
        <div v-else-if="rows.length === 0" class="empty">暂无答卷</div>
        <div v-else class="table-wrap">
          <table class="tbl">
            <thead><tr><th>考生</th><th>班级</th><th>状态</th><th class="num">总分</th><th class="num">客观</th><th class="num">主观</th><th class="num">切屏</th><th>成绩</th><th>交卷时间</th></tr></thead>
            <tbody>
              <tr v-for="r in rows" :key="r.attemptId">
                <td><div class="strong">{{ r.name }}</div><div class="small muted mono">{{ r.ticketNo }}</div></td>
                <td class="small">{{ r.className ?? '—' }}</td>
                <td><StatusTag :status="r.status" /></td>
                <td class="num strong">{{ r.totalScore ?? '—' }}</td>
                <td class="num">{{ r.objectiveScore ?? '—' }}</td>
                <td class="num">{{ r.subjectiveScore ?? '—' }}</td>
                <td class="num" :style="r.switchCount >= 3 ? 'color: var(--red)' : ''">{{ r.switchCount }}</td>
                <td>
                  <span v-if="r.published" class="tag tag--ok">已发布 v{{ r.resultVersion }}</span>
                  <span v-else class="tag tag--muted">未发布</span>
                </td>
                <td class="small muted">{{ formatDateTime(r.submittedAt) }}</td>
              </tr>
            </tbody>
          </table>
        </div>
      </div>
    </section>

    <div class="split">
      <section class="panel">
        <div class="panel__hd"><h3>逐题统计</h3><span class="hint">正确率按满分命中计算</span></div>
        <div class="panel__bd is-flush table-wrap">
          <table class="tbl">
            <thead><tr><th class="num">题号</th><th>题型</th><th class="num">满分</th><th class="num">平均</th><th class="num">正确率</th></tr></thead>
            <tbody>
              <tr v-for="q in analytics?.perQuestion ?? []" :key="q.questionId">
                <td class="num">{{ q.no }}</td>
                <td class="small">{{ q.type }}</td>
                <td class="num">{{ q.maxScore }}</td>
                <td class="num">{{ q.average ?? '—' }}</td>
                <td class="num">{{ q.correctRate }}%</td>
              </tr>
            </tbody>
          </table>
        </div>
      </section>

      <section class="panel">
        <div class="panel__hd"><h3>班级对比</h3></div>
        <div class="panel__bd is-flush table-wrap">
          <table class="tbl">
            <thead><tr><th>班级</th><th class="num">人数</th><th class="num">平均分</th><th class="num">及格率</th></tr></thead>
            <tbody>
              <tr v-for="c in analytics?.classComparison ?? []" :key="c.className">
                <td>{{ c.className }}</td>
                <td class="num">{{ c.count }}</td>
                <td class="num">{{ c.average }}</td>
                <td class="num">{{ c.passRate }}%</td>
              </tr>
              <tr v-if="!analytics?.classComparison.length"><td colspan="4" class="empty">暂无已发布成绩</td></tr>
            </tbody>
          </table>
        </div>
      </section>
    </div>

    <section class="panel">
      <div class="panel__hd">
        <h3>导出</h3>
        <span class="hint">表格含水印信息；PDF 需服务端 Chromium</span>
        <div class="right">
          <button v-for="t in exportTypes" :key="t.type" class="btn btn--sm" :disabled="Boolean(exporting)" @click="createExport(t.type)">
            {{ exporting === t.type ? '生成中…' : t.label }}
          </button>
        </div>
      </div>
      <div class="panel__bd is-flush">
        <div v-if="exportsList.length === 0" class="empty">还没有导出记录</div>
        <div v-else class="table-wrap">
          <table class="tbl">
            <thead><tr><th>类型</th><th>状态</th><th>创建时间</th><th>完成时间</th><th></th></tr></thead>
            <tbody>
              <tr v-for="e in exportsList" :key="e.id">
                <td class="mono small">{{ e.type }}</td>
                <td><StatusTag :status="e.status" /></td>
                <td class="small muted">{{ formatDateTime(e.createdAt) }}</td>
                <td class="small muted">{{ formatDateTime(e.completedAt) }}</td>
                <td class="right">
                  <button v-if="e.status === 'succeeded'" class="btn btn--sm" @click="getDownload(e.id)">下载</button>
                  <span v-else class="hint">—</span>
                </td>
              </tr>
            </tbody>
          </table>
        </div>
      </div>
    </section>

    <section class="panel">
      <div class="panel__hd"><h3>成绩异议</h3><span class="hint">{{ objections.length }} 条</span></div>
      <div class="panel__bd is-flush">
        <div v-if="objections.length === 0" class="empty">暂无异议</div>
        <div v-else class="table-wrap">
          <table class="tbl">
            <thead><tr><th>考生</th><th class="num">题号</th><th>理由</th><th>状态</th><th>提交时间</th><th></th></tr></thead>
            <tbody>
              <tr v-for="o in objections" :key="o.id">
                <td><div class="strong">{{ o.studentName }}</div><div class="small muted mono">{{ o.ticketNo }}</div></td>
                <td class="num">{{ o.no }}</td>
                <td class="small" style="max-width: 320px">{{ o.reason }}</td>
                <td><StatusTag :status="o.status" /></td>
                <td class="small muted">{{ formatDateTime(o.createdAt) }}</td>
                <td class="right">
                  <button v-if="o.status === 'open'" class="btn btn--sm" @click="openHandling(o)">处理</button>
                  <span v-else class="hint">{{ o.conclusion ?? '—' }}</span>
                </td>
              </tr>
            </tbody>
          </table>
        </div>
      </div>
    </section>

    <AppModal v-if="handling" :title="`处理异议 · ${handling.studentName} 第 ${handling.no} 题`" @close="handling = null">
      <div class="stack">
        <div class="banner">{{ handling.reason }}</div>
        <div class="field">
          <label>处理结果</label>
          <select v-model="handleStatus" class="input">
            <option value="resolved">成立，需调整/说明</option>
            <option value="rejected">不成立，维持原分</option>
          </select>
        </div>
        <div class="field">
          <label>处理结论</label>
          <textarea v-model="handleConclusion" class="input" rows="3" placeholder="向学生说明复核结论与依据" />
        </div>
        <div class="banner banner--warn">如涉及改分，请在管理员端生成新成绩版本并通知学生。</div>
      </div>
      <template #footer>
        <button class="btn" @click="handling = null">取消</button>
        <button class="btn btn--primary" @click="submitHandle">提交</button>
      </template>
    </AppModal>
  </div>
</template>

<style scoped>
.dist{ display:flex; align-items:flex-end; gap:10px; height:170px; padding-top:10px; }
.dist-col{ flex:1; display:flex; flex-direction:column; align-items:center; gap:6px; height:100%; justify-content:flex-end; }
.dist-bar{ width:100%; max-width:64px; height:120px; background:var(--bg-3); display:flex; align-items:flex-end; }
.dist-bar i{ display:block; width:100%; background:var(--navy-700); }
.dist-label{ font-family:var(--mono); font-size:9px; color:var(--fg-3); white-space:nowrap; }
.dist-count{ font-size:10.5px; color:var(--fg-2); }
</style>
