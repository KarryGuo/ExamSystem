<script setup lang="ts">
import { computed, onMounted, onUnmounted, ref } from 'vue';
import { useRoute, useRouter } from 'vue-router';
import { errorMessage, formatDateTime, formatTime, request } from '../../lib/api';
import { useUiStore } from '../../stores/ui';
import StatusTag from '../../components/StatusTag.vue';
import AppModal from '../../components/AppModal.vue';

interface MonitorStudent {
  rosterId: string;
  attemptId: string | null;
  name: string;
  ticketNo: string;
  classId: string;
  status: string;
  rosterStatus?: string;
  lateAbsentAt?: string | null;
  makeupExamId?: string | null;
  answered: number;
  total: number;
  switchCount: number;
  lastSavedAt: string | null;
  submittedAt: string | null;
  deadlineAt: string | null;
  alertStatus: string | null;
  alertType: string | null;
}
interface Alert {
  id: string;
  attemptId: string | null;
  type: string;
  status: string;
  detail: any;
  createdAt: string;
  handledAt: string | null;
  note: string | null;
}
interface MonitorData {
  summary: { expected: number; online: number; submitted: number; alerts: number; offline: number; lateAbsent: number; absent: number; makeupAssigned: number };
  exam: { id: string; title: string; status: string; startAt: string; endAt: string; examType: string; makeupSourceExamId: string | null };
  students: MonitorStudent[];
  alerts: Alert[];
}
interface ExamDetail {
  id: string;
  title: string;
  subject: string;
  status: string;
  startAt: string;
  endAt: string;
  durationMin: number;
  lateEntryLimitEnabled: boolean;
  lateEntryLimitMin: number;
  lateEntryCutoffAt: string | null;
  examType: string;
  makeupSourceExamId: string | null;
  accessCode: string;
  rosterCount: number;
  classes: Array<{ id: string; name: string; code: string }>;
  windows: { submitLockedUntil: string; submitAllowedUntil: string; forceSubmitAt: string };
  policy: { autoSubmit: boolean; switchThreshold: number; diffThreshold: number; adminSampleRatio: number };
}

const route = useRoute();
const router = useRouter();
const ui = useUiStore();
const examId = route.params.examId as string;
const data = ref<MonitorData | null>(null);
const detail = ref<ExamDetail | null>(null);
const loading = ref(true);
const error = ref('');
const statusFilter = ref('');
const classFilter = ref('');
const sort = ref('');
const showCode = ref(false);
const action = ref<{ type: 'extend' | 'force' | 'reset' | 'void'; student: MonitorStudent } | null>(null);
const reason = ref('');
const minutes = ref(5);
const acting = ref(false);
const lastUpdated = ref('');

interface Candidate { rosterId: string; name: string; ticketNo: string; classId: string; status: string; lateAbsentAt: string | null }
const candidates = ref<Candidate[]>([]);
const candidateCounts = ref({ lateAbsent: 0, absent: 0, alreadyAssigned: 0 });
const selectedRosterIds = ref<string[]>([]);
const showMakeup = ref(false);
const creatingMakeup = ref(false);
const makeupResult = ref<{ makeupExamId: string; makeupRound: number; rosterCount: number; accessCode: string } | null>(null);
const makeupForm = ref({
  title: '',
  startAt: '',
  durationMin: 90,
  lateEntryLimitEnabled: true,
  lateEntryLimitMin: 15,
  accessCode: '',
});

let timer: number | undefined;
let es: EventSource | undefined;
let reloadTimer: number | undefined;

async function load(silent = false) {
  if (!silent) loading.value = true;
  try {
    const query: Record<string, string> = {};
    if (statusFilter.value) query.status = statusFilter.value;
    if (classFilter.value) query.classId = classFilter.value;
    if (sort.value) query.sort = sort.value;
    data.value = await request<MonitorData>(`/teacher/exams/${examId}/monitor`, { query });
    lastUpdated.value = new Date().toLocaleTimeString('zh-CN', { hour12: false });
  } catch (err) {
    error.value = errorMessage(err);
  } finally {
    loading.value = false;
  }
}

function scheduleReload() {
  if (reloadTimer) return;
  reloadTimer = window.setTimeout(() => {
    reloadTimer = undefined;
    load(true);
  }, 400);
}

async function loadCandidates() {
  try {
    const res = await request<{
      candidates: Candidate[];
      lateAbsent: number;
      absent: number;
      alreadyAssigned: number;
    }>(`/teacher/exams/${examId}/makeup-candidates`);
    candidates.value = res.candidates;
    candidateCounts.value = { lateAbsent: res.lateAbsent, absent: res.absent, alreadyAssigned: res.alreadyAssigned };
    selectedRosterIds.value = res.candidates.map((c) => c.rosterId);
  } catch {
    candidates.value = [];
    candidateCounts.value = { lateAbsent: 0, absent: 0, alreadyAssigned: 0 };
    selectedRosterIds.value = [];
  }
}

function defaultMakeupStart() {
  const d = new Date();
  d.setDate(d.getDate() + 1);
  d.setHours(9, 0, 0, 0);
  const pad = (n: number) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}T${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

function toggleCandidate(id: string) {
  const set = new Set(selectedRosterIds.value);
  if (set.has(id)) set.delete(id);
  else set.add(id);
  selectedRosterIds.value = [...set];
}

function openMakeup() {
  makeupResult.value = null;
  makeupForm.value = {
    title: `${detail.value?.title ?? '考试'} · 补考`,
    startAt: defaultMakeupStart(),
    durationMin: detail.value?.durationMin ?? 90,
    lateEntryLimitEnabled: true,
    lateEntryLimitMin: 15,
    accessCode: '',
  };
  showMakeup.value = true;
}

async function createMakeup() {
  if (selectedRosterIds.value.length === 0) {
    error.value = '请选择需要参加补考的考生';
    return;
  }
  creatingMakeup.value = true;
  error.value = '';
  try {
    const res = await request<{ makeupExamId: string; makeupRound: number; rosterCount: number; accessCode: string }>(
      `/teacher/exams/${examId}/makeups`,
      {
        method: 'POST',
        body: {
          title: makeupForm.value.title,
          startAt: new Date(makeupForm.value.startAt).toISOString(),
          durationMin: Number(makeupForm.value.durationMin),
          lateEntryLimitEnabled: makeupForm.value.lateEntryLimitEnabled,
          lateEntryLimitMin: Number(makeupForm.value.lateEntryLimitMin),
          accessCode: makeupForm.value.accessCode.trim() || null,
          rosterIds: selectedRosterIds.value,
          includeReasons: ['late_absent', 'absent'],
        },
      },
    );
    makeupResult.value = res;
    ui.push(`补考场次已生成，名单 ${res.rosterCount} 人`, 'ok');
    await loadCandidates();
    await load(true);
  } catch (err) {
    error.value = errorMessage(err);
  } finally {
    creatingMakeup.value = false;
  }
}

onMounted(async () => {
  try {
    detail.value = await request<ExamDetail>(`/teacher/exams/${examId}`);
  } catch (err) {
    error.value = errorMessage(err);
  }
  await load();
  if (detail.value?.status === 'ended') await loadCandidates();
  timer = window.setInterval(() => load(true), 15000);
  // 首版 SSE 事件仅用于即时刷新；断线时仍由轮询兜底
  try {
    es = new EventSource(`/api/v1/teacher/exams/${examId}/stream`);
    for (const name of ['alert.created', 'attempt.updated', 'attempt.extended']) {
      es.addEventListener(name, scheduleReload);
    }
  } catch {
    es = undefined;
  }
});

onUnmounted(() => {
  if (timer) window.clearInterval(timer);
  if (reloadTimer) window.clearTimeout(reloadTimer);
  es?.close();
});

const filtered = computed(() => data.value?.students ?? []);

async function revealCode() {
  if (!detail.value) return;
  try {
    const res = await request<{ accessCode: string }>(`/teacher/exams/${examId}/access-code`);
    detail.value.accessCode = res.accessCode;
    showCode.value = true;
  } catch (err) {
    error.value = errorMessage(err);
  }
}

async function resetCode() {
  if (!window.confirm('重置后旧口令立即失效，确认重置？')) return;
  try {
    const res = await request<{ accessCode: string }>(`/teacher/exams/${examId}/access-code/reset`, { method: 'POST' });
    if (detail.value) detail.value.accessCode = res.accessCode;
    showCode.value = true;
    ui.push('口令已重置', 'ok');
  } catch (err) {
    error.value = errorMessage(err);
  }
}

function openAction(type: 'extend' | 'force' | 'reset' | 'void', student: MonitorStudent) {
  action.value = { type, student };
  reason.value = '';
  minutes.value = 5;
  error.value = '';
}

const actionTitle = computed(() => {
  if (!action.value) return '';
  const map = { extend: '延长作答时间', force: '强制收卷', reset: '重置登录会话', void: '作废答卷' };
  return `${map[action.value.type]} · ${action.value.student.name}`;
});

async function submitAction() {
  if (!action.value) return;
  const s = action.value.student;
  if (action.value.type !== 'reset' && reason.value.trim().length < 2) {
    error.value = '请填写原因（至少 2 个字）';
    return;
  }
  acting.value = true;
  error.value = '';
  try {
    if (action.value.type === 'extend') {
      await request(`/teacher/exams/${examId}/attempts/${s.attemptId}/extend`, {
        method: 'POST',
        body: { minutes: Number(minutes.value), reason: reason.value.trim() },
      });
    } else if (action.value.type === 'force') {
      await request(`/teacher/exams/${examId}/attempts/${s.attemptId}/force-submit`, {
        method: 'POST',
        body: { reason: reason.value.trim() },
      });
    } else if (action.value.type === 'reset') {
      await request(`/teacher/exams/${examId}/attempts/${s.attemptId}/reset-session`, {
        method: 'POST',
        body: { reason: reason.value.trim() || undefined },
      });
    } else {
      await request(`/teacher/exams/${examId}/attempts/${s.attemptId}/void`, {
        method: 'POST',
        body: { reason: reason.value.trim() },
      });
    }
    ui.push('操作已记录并生效', 'ok');
    action.value = null;
    await load(true);
  } catch (err) {
    error.value = errorMessage(err);
  } finally {
    acting.value = false;
  }
}

async function ackAlert(a: Alert) {
  try {
    await request(`/teacher/exams/${examId}/alerts/${a.id}/ack`, { method: 'POST', body: { note: '监考教师已确认' } });
    ui.push('告警已确认', 'ok');
    await load(true);
  } catch (err) {
    error.value = errorMessage(err);
  }
}

const alertLabel: Record<string, string> = {
  switch_threshold: '切屏次数达到阈值',
  switch_warning: '切屏次数接近阈值',
  device_conflict: '异地设备登录',
  multi_device: '多设备登录',
  heartbeat_lost: '心跳中断',
};

function alertDetail(a: Alert): string {
  const d = (a.detail ?? {}) as Record<string, any>;
  if (a.type === 'multi_device' || a.type === 'device_conflict') {
    return `设备 ${d.label ?? '未知设备'} · ${String(d.clientId ?? '').slice(0, 8)}`;
  }
  if (typeof d.switchCount === 'number') return `累计切屏 ${d.switchCount} 次`;
  return '已记录';
}
</script>

<template>
  <div class="app-page">
    <div class="page-head">
      <div>
        <div class="eyebrow">T5 · LIVE MONITOR</div>
        <div class="row" style="gap: 10px; flex-wrap: wrap">
          <h1 class="h1">{{ detail?.title ?? '考场监控' }}</h1>
          <span v-if="detail?.examType === 'makeup'" class="tag tag--warn">补考场次</span>
        </div>
        <p class="sub">
          <template v-if="detail">
            {{ formatDateTime(detail.startAt) }} 开考 · {{ detail.durationMin }} 分钟 ·
            {{ detail.lateEntryLimitEnabled ? `开考 ${detail.lateEntryLimitMin} 分钟后禁止入场` : '不限制迟到入场（不补时）' }} ·
            强制收卷 {{ formatTime(detail.windows.forceSubmitAt) }}
          </template>
        </p>
      </div>
      <div class="actions">
        <button class="btn" @click="router.push('/teacher/exams')">← 考试列表</button>
        <button class="btn" @click="load()">刷新</button>
        <button class="btn" @click="showCode ? (showCode = false) : revealCode()">{{ showCode ? '隐藏口令' : '查看口令' }}</button>
        <button class="btn" @click="resetCode">重置口令</button>
      </div>
    </div>

    <div v-if="error" class="banner banner--bad">{{ error }}</div>
    <div v-if="showCode && detail" class="banner banner--ok">
      入场口令 <b class="mono" style="font-size: 18px; letter-spacing: .15em">{{ detail.accessCode }}</b> · 查看与重置均写入审计日志
    </div>

    <div v-if="data" class="grid g-4">
      <div class="stat-card"><span class="k">应考</span><span class="v">{{ data.summary.expected }}</span><span class="d">已生成名单快照</span></div>
      <div class="stat-card is-dark"><span class="k">作答中</span><span class="v">{{ data.summary.online }}</span><span class="d">心跳 20 秒 / 次</span></div>
      <div class="stat-card"><span class="k">已交卷</span><span class="v">{{ data.summary.submitted }}</span><span class="d">含超时与强制</span></div>
      <div class="stat-card"><span class="k">待处理告警</span><span class="v" :style="data.summary.alerts ? 'color: var(--red)' : ''">{{ data.summary.alerts }}</span><span class="d">切屏 / 设备冲突</span></div>
      <div class="stat-card"><span class="k">迟到未入场</span><span class="v">{{ data.summary.lateAbsent }}</span><span class="d">可安排补考</span></div>
      <div class="stat-card"><span class="k">缺考</span><span class="v">{{ data.summary.absent }}</span><span class="d">结束后自动归档</span></div>
      <div class="stat-card"><span class="k">已安排补考</span><span class="v">{{ data.summary.makeupAssigned }}</span><span class="d">独立场次与成绩</span></div>
    </div>

    <section v-if="data?.alerts.length" class="panel">
      <div class="panel__hd"><h3>异常告警</h3><span class="hint">仅记录页面进入后台事件，不构成违纪结论</span></div>
      <div class="panel__bd is-flush table-wrap">
        <table class="tbl">
          <thead><tr><th>时间</th><th>类型</th><th>详情</th><th>状态</th><th></th></tr></thead>
          <tbody>
            <tr v-for="a in data.alerts" :key="a.id">
              <td class="mono small">{{ formatDateTime(a.createdAt) }}</td>
              <td>{{ alertLabel[a.type] ?? a.type }}</td>
              <td class="small muted">{{ alertDetail(a) }}</td>
              <td><StatusTag :status="a.status" /></td>
              <td class="right">
                <button v-if="a.status === 'open'" class="btn btn--sm" @click="ackAlert(a)">确认</button>
                <span v-else class="hint">—</span>
              </td>
            </tr>
          </tbody>
        </table>
      </div>
    </section>

    <section class="panel">
      <div class="panel__hd">
        <h3>迟到 / 缺考名单</h3>
        <span class="hint">迟到 {{ candidateCounts.lateAbsent }} · 缺考 {{ candidateCounts.absent }} · 已安排 {{ candidateCounts.alreadyAssigned }}</span>
        <div class="right">
          <button class="btn btn--sm" @click="loadCandidates">刷新名单</button>
          <button
            class="btn btn--sm btn--primary"
            :disabled="detail?.status !== 'ended' || candidates.length === 0"
            :title="detail?.status !== 'ended' ? '考试结束后名单定型，方可生成补考' : ''"
            @click="openMakeup"
          >
            生成补考场次
          </button>
        </div>
      </div>
      <div class="panel__bd is-flush">
        <div v-if="detail?.status !== 'ended'" class="panel__bd hint">
          考试结束后名单自动定型；当前可先查看已记录的迟到未入场考生。
        </div>
        <div v-if="candidates.length === 0" class="empty">
          <div class="h3">暂无迟到或缺考考生</div>
          <p>被迟到限制拒绝的考生会自动记入；考试结束后未入场考生自动记为缺考。</p>
        </div>
        <div v-else class="table-wrap">
          <table class="tbl">
            <thead><tr><th style="width: 40px"></th><th>考生</th><th>班级</th><th>状态</th><th>记录时间</th></tr></thead>
            <tbody>
              <tr v-for="c in candidates" :key="c.rosterId">
                <td><input type="checkbox" :checked="selectedRosterIds.includes(c.rosterId)" @change="toggleCandidate(c.rosterId)" /></td>
                <td><div class="strong">{{ c.name }}</div><div class="small muted mono">{{ c.ticketNo }}</div></td>
                <td class="small">{{ detail?.classes.find((x) => x.id === c.classId)?.name ?? '—' }}</td>
                <td><StatusTag :status="c.status" /></td>
                <td class="small muted">{{ c.lateAbsentAt ? formatDateTime(c.lateAbsentAt) : '—' }}</td>
              </tr>
            </tbody>
          </table>
        </div>
      </div>
    </section>

    <section class="panel">
      <div class="panel__hd">
        <h3>考生状态</h3>
        <span class="hint">最近更新 {{ lastUpdated }}</span>
        <div class="right">
          <select v-model="statusFilter" class="input is-sm" style="width: 120px" @change="load()">
            <option value="">全部状态</option>
            <option value="not_joined">未入场</option>
            <option value="late_absent">迟到未入场</option>
            <option value="absent">缺考</option>
            <option value="makeup_assigned">已安排补考</option>
            <option value="in_progress">作答中</option>
            <option value="submitted">已交卷</option>
            <option value="auto_submitted">超时交卷</option>
            <option value="forced_submitted">强制交卷</option>
            <option value="voided">已作废</option>
          </select>
          <select v-model="classFilter" class="input is-sm" style="width: 130px" @change="load()">
            <option value="">全部班级</option>
            <option v-for="c in detail?.classes ?? []" :key="c.id" :value="c.id">{{ c.name }}</option>
          </select>
          <select v-model="sort" class="input is-sm" style="width: 130px" @change="load()">
            <option value="">按准考证号</option>
            <option value="switch_desc">切屏次数降序</option>
          </select>
        </div>
      </div>
      <div class="panel__bd is-flush">
        <div v-if="loading" class="panel__bd"><div class="skeleton" /><div class="skeleton mt-8" style="width: 80%" /></div>
        <div v-else-if="filtered.length === 0" class="empty">没有符合条件的考生</div>
        <div v-else class="table-wrap">
          <table class="tbl">
            <thead>
              <tr><th>考生</th><th>状态</th><th class="num">作答</th><th class="num">切屏</th><th>最近保存</th><th>截止</th><th></th></tr>
            </thead>
            <tbody>
              <tr v-for="s in filtered" :key="s.rosterId">
                <td>
                  <div class="strong">{{ s.name }}</div>
                  <div class="small muted mono">{{ s.ticketNo }}</div>
                </td>
                <td><StatusTag :status="s.status" /></td>
                <td class="num">{{ s.answered }} / {{ s.total }}</td>
                <td class="num" :style="s.switchCount >= (detail?.policy.switchThreshold ?? 3) ? 'color: var(--red)' : ''">{{ s.switchCount }}</td>
                <td class="small muted">{{ s.lastSavedAt ? formatTime(s.lastSavedAt) : '—' }}</td>
                <td class="small mono">{{ s.deadlineAt ? formatTime(s.deadlineAt) : '—' }}</td>
                <td class="right">
                  <div v-if="s.attemptId" class="row end" style="gap: 5px; flex-wrap: nowrap">
                    <button v-if="s.status === 'in_progress'" class="btn btn--sm" @click="openAction('extend', s)">延时</button>
                    <button v-if="s.status === 'in_progress'" class="btn btn--sm" @click="openAction('force', s)">收卷</button>
                    <button v-if="s.status === 'in_progress'" class="btn btn--sm" @click="openAction('reset', s)">重登</button>
                    <button v-if="s.status !== 'voided'" class="btn btn--sm btn--danger" @click="openAction('void', s)">作废</button>
                  </div>
                  <span v-else class="hint">未入场</span>
                </td>
              </tr>
            </tbody>
          </table>
        </div>
      </div>
    </section>

    <AppModal v-if="showMakeup" title="生成补考场次" wide @close="showMakeup = false">
      <div v-if="makeupResult" class="stack">
        <div class="banner banner--ok">补考场次已生成，名单 {{ makeupResult.rosterCount }} 人，成绩与原场独立。</div>
        <div class="code-box">
          <div class="k">补考入场口令</div>
          <div class="code">{{ makeupResult.accessCode }}</div>
          <div class="hint">请通知补考考生；可在补考场次监控页查看或重置。</div>
        </div>
        <div class="kv">
          <dt>补考轮次</dt><dd class="mono">第 {{ makeupResult.makeupRound }} 轮</dd>
          <dt>场次编号</dt><dd class="mono">{{ makeupResult.makeupExamId.slice(0, 8) }}</dd>
        </div>
      </div>
      <div v-else class="stack">
        <div class="banner">
          已选 {{ selectedRosterIds.length }} 人（迟到 {{ candidates.filter((c) => selectedRosterIds.includes(c.rosterId) && c.status === 'late_absent').length }} ·
          缺考 {{ candidates.filter((c) => selectedRosterIds.includes(c.rosterId) && c.status === 'absent').length }}）。
          补考为独立场次，独立时间、口令、名单与成绩，不计入原场。
        </div>
        <div class="form-grid">
          <div class="field span-2">
            <label>补考名称</label>
            <input v-model="makeupForm.title" class="input" />
          </div>
          <div class="field">
            <label>开考时间（本地）</label>
            <input v-model="makeupForm.startAt" type="datetime-local" class="input" />
          </div>
          <div class="field">
            <label>时长（分钟）</label>
            <input v-model.number="makeupForm.durationMin" type="number" min="1" max="600" class="input" />
          </div>
          <div class="field">
            <label>入场口令（留空自动生成）</label>
            <input v-model="makeupForm.accessCode" class="input mono" maxlength="6" placeholder="6 位，不含 O/0/I/1" />
          </div>
          <div class="field">
            <label>迟到入场限制</label>
            <label class="check" style="height: 38px; border: 1px solid var(--line-2); padding: 0 12px">
              <input v-model="makeupForm.lateEntryLimitEnabled" type="checkbox" />
              <span>{{ makeupForm.lateEntryLimitEnabled ? '开启' : '关闭（不补时）' }}</span>
            </label>
          </div>
          <div class="field">
            <label>入场截止（开考后分钟）</label>
            <input
              v-model.number="makeupForm.lateEntryLimitMin"
              type="number"
              min="1"
              max="60"
              class="input"
              :disabled="!makeupForm.lateEntryLimitEnabled"
            />
          </div>
        </div>
        <div v-if="error" class="banner banner--bad">{{ error }}</div>
      </div>
      <template #footer>
        <template v-if="makeupResult">
          <button class="btn" @click="showMakeup = false">关闭</button>
          <button class="btn btn--primary" @click="showMakeup = false; router.push(`/teacher/exams/${makeupResult.makeupExamId}/monitor`)">
            进入补考监控 →
          </button>
        </template>
        <template v-else>
          <button class="btn" @click="showMakeup = false">取消</button>
          <button class="btn btn--primary" :disabled="creatingMakeup" @click="createMakeup">
            {{ creatingMakeup ? '生成中…' : '确认生成' }}
          </button>
        </template>
      </template>
    </AppModal>

    <AppModal v-if="action" :title="actionTitle" @close="action = null">
      <div class="stack">
        <div v-if="action.type === 'extend'" class="field">
          <label>延长分钟数</label>
          <input v-model.number="minutes" type="number" min="1" max="30" class="input" />
          <span class="help">延时只顺延该考生截止时间，不改变统一结束时间与成绩发布。</span>
        </div>
        <div class="field">
          <label>原因 <span v-if="action.type !== 'reset'" class="req">*</span></label>
          <textarea v-model="reason" class="input" rows="3" placeholder="如：考场网络中断，经监考核实" />
        </div>
        <div class="banner banner--warn">所有操作会写入审计日志，并向该考生推送会话事件。</div>
        <div v-if="error" class="banner banner--bad">{{ error }}</div>
      </div>
      <template #footer>
        <button class="btn" @click="action = null">取消</button>
        <button class="btn btn--primary" :disabled="acting" @click="submitAction">{{ acting ? '处理中…' : '确认执行' }}</button>
      </template>
    </AppModal>
  </div>
</template>

<style scoped>
.code-box{ border:1px solid var(--line); background:var(--bg-2); padding:18px; text-align:center; }
.code-box .k{ font-family:var(--mono); font-size:9px; letter-spacing:.16em; color:var(--fg-3); text-transform:uppercase; }
.code-box .code{ font-family:var(--mono); font-size:38px; letter-spacing:.18em; color:var(--navy-900); margin:8px 0; }
</style>
