<script setup lang="ts">
import { computed, onMounted, ref } from 'vue';
import { useRouter } from 'vue-router';
import { errorMessage, formatDateTime, formatTime, request } from '../../lib/api';
import { useUiStore } from '../../stores/ui';
import AppModal from '../../components/AppModal.vue';
import StatusTag from '../../components/StatusTag.vue';

interface ExamItem {
  id: string;
  title: string;
  subject: string;
  status: string;
  startAt: string;
  endAt: string;
  durationMin: number;
  expected: number;
  submitted: number;
  inProgress: number;
  paperVersionId: string;
  examType?: string;
  makeupSourceExamId?: string | null;
  makeupRound?: number | null;
}
interface PaperItem { id: string; title: string; subject: string; status: string; currentVersionId: string | null; questionCount: number; fullScore: number }
interface ClassItem { id: string; name: string; gradeName: string; studentCount: number }

const router = useRouter();
const ui = useUiStore();
const exams = ref<ExamItem[]>([]);
const papers = ref<PaperItem[]>([]);
const classes = ref<ClassItem[]>([]);
const loading = ref(true);
const error = ref('');
const showPublish = ref(false);
const publishing = ref(false);
const created = ref<{ examId: string; accessCode: string; rosterCount: number; windows: any } | null>(null);

const form = ref({
  paperId: '',
  title: '',
  subject: '',
  classIds: [] as string[],
  startAt: '',
  durationMin: 90,
  lateEntryLimitEnabled: true,
  lateEntryLimitMin: 15,
  showQuestionScores: true,
  showCorrectAnswers: false,
  showAnalysis: false,
  authConfirmed: false,
  autoSubmit: true,
  switchThreshold: 3,
  diffThreshold: 0.2,
  adminSampleRatio: 0.1,
  accessCode: '',
  force: false,
});

async function load() {
  loading.value = true;
  try {
    const [e, p, c] = await Promise.all([
      request<ExamItem[]>('/teacher/exams'),
      request<PaperItem[]>('/teacher/papers'),
      request<ClassItem[]>('/teacher/classes'),
    ]);
    exams.value = e;
    papers.value = p;
    classes.value = c;
  } catch (err) {
    error.value = errorMessage(err);
  } finally {
    loading.value = false;
  }
}

onMounted(load);

const readyPapers = computed(() => papers.value.filter((p) => p.currentVersionId && p.status !== 'draft'));
const selectedPaper = computed(() => readyPapers.value.find((p) => p.id === form.value.paperId) ?? null);
/** 发布前置条件全部满足才点亮按钮：试卷版本、名称、开考时间、班级与授权确认 */
const canPublish = computed(
  () =>
    Boolean(selectedPaper.value?.currentVersionId) &&
    Boolean(form.value.title.trim()) &&
    Boolean(form.value.startAt) &&
    Number(form.value.durationMin) > 0 &&
    form.value.classIds.length > 0 &&
    form.value.authConfirmed,
);

function openPublish() {
  created.value = null;
  const paper = readyPapers.value[0];
  form.value = {
    paperId: paper?.id ?? '',
    title: paper?.title ?? '',
    subject: paper?.subject && paper.subject !== '未设置' ? paper.subject : '',
    classIds: [],
    startAt: defaultStart(),
    durationMin: 90,
    lateEntryLimitEnabled: true,
    lateEntryLimitMin: 15,
    showQuestionScores: true,
    showCorrectAnswers: false,
    showAnalysis: false,
    authConfirmed: false,
    autoSubmit: true,
    switchThreshold: 3,
    diffThreshold: 0.2,
    adminSampleRatio: 0.1,
    accessCode: '',
    force: false,
  };
  showPublish.value = true;
}

function defaultStart() {
  const d = new Date(Math.ceil(Date.now() / 60000) * 60000 + 30 * 60000);
  const pad = (n: number) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}T${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

function toggleClass(id: string) {
  const set = new Set(form.value.classIds);
  if (set.has(id)) set.delete(id);
  else set.add(id);
  form.value.classIds = [...set];
}

async function publish() {
  if (!selectedPaper.value?.currentVersionId) {
    error.value = '请选择已启用的试卷版本';
    return;
  }
  if (!form.value.classIds.length) {
    error.value = '请选择参考班级';
    return;
  }
  if (!form.value.authConfirmed) {
    error.value = '需勾选已获得学校授权进行行为数据采集';
    return;
  }
  publishing.value = true;
  error.value = '';
  try {
    const res = await request<{ examId: string; accessCode: string; rosterCount: number; windows: any }>('/teacher/exams', {
      method: 'POST',
      body: {
        paperVersionId: selectedPaper.value.currentVersionId,
        title: form.value.title,
        subject: form.value.subject || selectedPaper.value.subject,
        classIds: form.value.classIds,
        startAt: new Date(form.value.startAt).toISOString(),
        durationMin: Number(form.value.durationMin),
        lateEntryLimitEnabled: form.value.lateEntryLimitEnabled,
        lateEntryLimitMin: Number(form.value.lateEntryLimitMin),
        resultVisibility: {
          showQuestionScores: form.value.showQuestionScores,
          showCorrectAnswers: form.value.showCorrectAnswers,
          showAnalysis: form.value.showAnalysis,
        },
        authConfirmed: form.value.authConfirmed,
        policy: {
          autoSubmit: form.value.autoSubmit,
          switchThreshold: Number(form.value.switchThreshold),
          diffThreshold: Number(form.value.diffThreshold),
          adminSampleRatio: Number(form.value.adminSampleRatio),
        },
        accessCode: form.value.accessCode.trim() || null,
        force: form.value.force,
      },
    });
    created.value = res;
    ui.push('考试已发布，口令已生成', 'ok');
    await load();
  } catch (err: any) {
    error.value = errorMessage(err);
    if (err?.code === 'EXAM_TIME_CONFLICT') form.value.force = true;
  } finally {
    publishing.value = false;
  }
}
</script>

<template>
  <div class="app-page">
    <div class="page-head">
      <div>
        <div class="eyebrow">T4 · EXAM PUBLISH</div>
        <h1 class="h1">考试与监控</h1>
        <p class="sub">发布考试时将锁定试卷版本、生成参考名单快照与入场口令。开考以服务端时间为准；迟到限制按场次开关，超时被拒者进入迟到/缺考名单并只能参加补考。</p>
      </div>
      <div class="actions">
        <button class="btn" @click="load">刷新</button>
        <button class="btn btn--primary" @click="openPublish">发布考试</button>
      </div>
    </div>

    <div v-if="error" class="banner banner--bad">{{ error }}</div>

    <section class="panel">
      <div class="panel__hd"><h3>考试列表</h3><span class="hint">{{ exams.length }} 场</span></div>
      <div class="panel__bd is-flush">
        <div v-if="loading" class="panel__bd"><div class="skeleton" /><div class="skeleton mt-8" style="width: 60%" /></div>
        <div v-else-if="exams.length === 0" class="empty">
          <div class="h3">还没有考试</div>
          <p>先在「试卷管理」启用试卷版本，再发布考试。</p>
        </div>
        <div v-else class="table-wrap">
          <table class="tbl">
            <thead><tr><th>考试</th><th>开考</th><th>时长</th><th class="num">应考</th><th class="num">作答中</th><th class="num">已交卷</th><th>状态</th><th></th></tr></thead>
            <tbody>
              <tr v-for="e in exams" :key="e.id">
                <td>
                  <div class="strong">
                    {{ e.title }}
                    <span v-if="e.examType === 'makeup'" class="tag tag--warn" style="margin-left: 6px">补考 · 第 {{ e.makeupRound }} 轮</span>
                  </div>
                  <div class="small muted">{{ e.subject }}</div>
                </td>
                <td class="mono small">{{ formatDateTime(e.startAt) }}</td>
                <td class="small">{{ e.durationMin }} 分钟</td>
                <td class="num">{{ e.expected }}</td>
                <td class="num">{{ e.inProgress }}</td>
                <td class="num">{{ e.submitted }}</td>
                <td><StatusTag :status="e.status" /></td>
                <td class="right">
                  <div class="row end" style="gap: 6px; flex-wrap: nowrap">
                    <button class="btn btn--sm" @click="router.push(`/teacher/exams/${e.id}/monitor`)">监控</button>
                    <button class="btn btn--sm" @click="router.push(`/teacher/exams/${e.id}/grading`)">阅卷</button>
                    <button class="btn btn--sm" @click="router.push(`/teacher/exams/${e.id}/results`)">成绩</button>
                  </div>
                </td>
              </tr>
            </tbody>
          </table>
        </div>
      </div>
    </section>

    <AppModal v-if="showPublish" title="发布考试" wide @close="showPublish = false">
      <div v-if="created" class="stack">
        <div class="banner banner--ok">考试已发布，应考 {{ created.rosterCount }} 人。</div>
        <div class="code-box">
          <div class="k">入场口令</div>
          <div class="code">{{ created.accessCode }}</div>
          <div class="hint">请通过班级渠道告知学生；教师可随时在考场监控页查看或重置。</div>
        </div>
        <div class="kv">
          <dt>禁交至</dt><dd class="mono">{{ formatTime(created.windows.submitLockedUntil) }}</dd>
          <dt>可交至</dt><dd class="mono">{{ formatTime(created.windows.submitAllowedUntil) }}</dd>
          <dt>强制收卷</dt><dd class="mono">{{ formatTime(created.windows.forceSubmitAt) }}</dd>
        </div>
      </div>
      <div v-else class="stack">
        <div class="form-grid">
          <div class="field span-2">
            <label>试卷版本</label>
            <select v-model="form.paperId" class="input">
              <option value="">请选择已启用试卷</option>
              <option v-for="p in readyPapers" :key="p.id" :value="p.id">{{ p.title }}（{{ p.questionCount }} 题 / {{ p.fullScore }} 分）</option>
            </select>
            <span v-if="readyPapers.length === 0" class="help" style="color: var(--red)">没有可用试卷，请先在试卷管理启用版本。</span>
          </div>
          <div class="field">
            <label>考试名称</label>
            <input v-model="form.title" class="input" placeholder="如：高二数据结构期中考试" />
          </div>
          <div class="field">
            <label>学科</label>
            <input v-model="form.subject" class="input" placeholder="如：信息技术" />
          </div>
          <div class="field">
            <label>开考时间（本地）</label>
            <input v-model="form.startAt" type="datetime-local" class="input" />
          </div>
          <div class="field">
            <label>考试时长（分钟）</label>
            <input v-model.number="form.durationMin" type="number" min="1" max="600" class="input" />
          </div>
          <div class="field">
            <label>迟到入场限制</label>
            <label class="check" style="height: 38px; border: 1px solid var(--line-2); padding: 0 12px">
              <input v-model="form.lateEntryLimitEnabled" type="checkbox" />
              <span>{{ form.lateEntryLimitEnabled ? '开启（超时禁止入场）' : '关闭（允许迟到，不补时）' }}</span>
            </label>
          </div>
          <div class="field">
            <label>入场截止（开考后分钟）</label>
            <input v-model.number="form.lateEntryLimitMin" type="number" min="1" max="60" class="input" :disabled="!form.lateEntryLimitEnabled" />
            <span class="help">
              {{ form.lateEntryLimitEnabled
                ? `开考 ${form.lateEntryLimitMin} 分钟后禁止入场，被拒考生进入迟到/缺考名单，只能安排补考。`
                : '不限制迟到入场；迟到进入后不补时，所有考生统一按结束时间收卷。' }}
            </span>
          </div>
          <div class="field">
            <label>入场口令（留空自动生成）</label>
            <input v-model="form.accessCode" class="input mono" maxlength="6" placeholder="6 位，不含 O/0/I/1" />
          </div>
        </div>

        <div class="field">
          <label>参考班级</label>
          <div class="class-grid">
            <label v-for="c in classes" :key="c.id" class="check">
              <input type="checkbox" :checked="form.classIds.includes(c.id)" @change="toggleClass(c.id)" />
              <span>{{ c.name }} <span class="hint">（{{ c.studentCount }} 人）</span></span>
            </label>
          </div>
          <span v-if="classes.length === 0" class="help" style="color: var(--red)">尚未创建班级或未授权班级。</span>
        </div>

        <div class="panel">
          <div class="panel__hd"><h3>成绩可见范围</h3><span class="hint">发布后仍可调整</span></div>
          <div class="panel__bd stack">
            <label class="check"><input v-model="form.showQuestionScores" type="checkbox" /><span>公布逐题得分</span></label>
            <label class="check"><input v-model="form.showCorrectAnswers" type="checkbox" /><span>公布正确答案</span></label>
            <label class="check"><input v-model="form.showAnalysis" type="checkbox" /><span>公布解析与采分点</span></label>
          </div>
        </div>

        <div class="panel">
          <div class="panel__hd"><h3>风控策略</h3><span class="hint">默认值可在「风控默认值」中统一设置</span></div>
          <div class="panel__bd">
            <div class="form-grid">
              <div class="field">
                <label>切屏告警阈值（次）</label>
                <input v-model.number="form.switchThreshold" type="number" min="2" max="5" class="input" />
              </div>
              <div class="field">
                <label>AI 差异阈值</label>
                <input v-model.number="form.diffThreshold" type="number" min="0.1" max="0.3" step="0.01" class="input" />
              </div>
              <div class="field">
                <label>管理员抽查比例</label>
                <input v-model.number="form.adminSampleRatio" type="number" min="0" max="0.5" step="0.01" class="input" />
              </div>
              <div class="field" style="justify-content: flex-end">
                <label class="check"><input v-model="form.autoSubmit" type="checkbox" /><span>达到切屏阈值自动交卷</span></label>
              </div>
            </div>
          </div>
        </div>

        <div class="consent">
          <label class="check">
            <input v-model="form.authConfirmed" type="checkbox" />
            <span>已获得学校授权进行行为数据采集，并已向考生告知记录范围与用途。</span>
          </label>
        </div>
        <label v-if="form.force" class="check"><input v-model="form.force" type="checkbox" /><span>已知晓时间冲突，强制发布</span></label>
        <div v-if="error" class="banner banner--bad">{{ error }}</div>
      </div>
      <template #footer>
        <button class="btn" @click="showPublish = false">{{ created ? '关闭' : '取消' }}</button>
        <button v-if="!created" class="btn btn--primary" :disabled="publishing || !canPublish" @click="publish">{{ publishing ? '发布中…' : '确认发布' }}</button>
        <button v-else class="btn btn--primary" @click="router.push(`/teacher/exams/${created.examId}/monitor`); showPublish = false">进入考场监控 →</button>
      </template>
    </AppModal>
  </div>
</template>

<style scoped>
.class-grid{ display:grid; grid-template-columns:repeat(2,minmax(0,1fr)); gap:8px 16px; border:1px solid var(--line); padding:12px 14px; }
.consent{ border:1px solid var(--line-2); border-left:3px solid var(--navy-700); padding:14px 16px; background:#fff; }
.code-box{ border:1px solid var(--line); background:var(--bg-2); padding:18px; text-align:center; }
.code-box .k{ font-family:var(--mono); font-size:9px; letter-spacing:.16em; color:var(--fg-3); text-transform:uppercase; }
.code-box .code{ font-family:var(--mono); font-size:38px; letter-spacing:.18em; color:var(--navy-900); margin:8px 0; }
@media (max-width:900px){ .class-grid{ grid-template-columns:1fr; } }
</style>
