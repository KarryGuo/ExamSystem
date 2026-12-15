<script setup lang="ts">
import { computed, onMounted, ref } from 'vue';
import { useRoute, useRouter } from 'vue-router';
import { ApiError, errorMessage, formatDay, formatTime, request } from '../../lib/api';
import { useStudentStore } from '../../stores/student';
import StatusTag from '../../components/StatusTag.vue';

interface PublicExam {
  id: string;
  title: string;
  subject: string;
  durationMin: number;
  fullScore: number;
  questionCount: number;
  startAt: string;
  endAt: string;
  lateEntryLimitEnabled: boolean;
  lateEntryLimitMin: number;
  lateEntryCutoffAt: string | null;
  lateEntryDeadline: string | null;
  examType: string;
  status: string;
  entryOpen: boolean;
  windows: {
    submitLockedUntil: string;
    submitAllowedUntil: string;
    stayRequiredFrom: string;
    forceSubmitAt: string;
    scaled: boolean;
  };
}

const route = useRoute();
const router = useRouter();
const store = useStudentStore();
const examId = route.params.examId as string;

const exam = ref<PublicExam | null>(null);
const loading = ref(true);
const loadError = ref('');
const name = ref('');
const ticketNo = ref('');
const accessCode = ref('');
const error = ref('');
const makeupHint = ref(false);
const submitting = ref(false);
const lockedUntil = ref(0);
const lockedLeft = ref(0);
let lockTimer: number | undefined;
let clockTimer: number | undefined;
const now = ref(Date.now());

function deviceId(): string {
  const key = 'exam.device.id';
  let id = localStorage.getItem(key);
  if (!id) {
    id = crypto.randomUUID();
    localStorage.setItem(key, id);
  }
  return id;
}

function deviceLabel(): string {
  const ua = navigator.userAgent;
  const os = /iPhone|iPad/.test(ua) ? 'iOS' : /Android/.test(ua) ? 'Android' : /Mac/.test(ua) ? 'macOS' : /Windows/.test(ua) ? 'Windows' : '未知系统';
  const browser = /Edg\//.test(ua) ? 'Edge' : /Chrome\//.test(ua) ? 'Chrome' : /Safari\//.test(ua) ? 'Safari' : /Firefox\//.test(ua) ? 'Firefox' : '浏览器';
  return `${browser} · ${os}`;
}

const isEnded = computed(() => exam.value?.status === 'ended');
const isUpcoming = computed(() => exam.value?.status === 'published');
/** 三项凭证填全后才允许提交，空表单直接置灰，不再等提交后拦截 */
const formReady = computed(
  () => Boolean(name.value.trim() && ticketNo.value.trim() && accessCode.value.trim()),
);
const remainText = computed(() => {
  if (!exam.value) return '';
  const target = new Date(exam.value.startAt).getTime();
  if (now.value >= target) return '';
  const s = Math.round((target - now.value) / 1000);
  const m = Math.floor(s / 60);
  return `${String(Math.floor(m / 60)).padStart(2, '0')}:${String(m % 60).padStart(2, '0')}:${String(s % 60).padStart(2, '0')}`;
});

onMounted(async () => {
  try {
    exam.value = await request<PublicExam>(`/public/exams/${examId}`);
  } catch (err) {
    loadError.value = errorMessage(err);
  } finally {
    loading.value = false;
  }
  clockTimer = window.setInterval(() => {
    now.value = Date.now();
    if (lockedUntil.value > 0) lockedLeft.value = Math.max(0, Math.ceil((lockedUntil.value - Date.now()) / 1000));
  }, 1000);
  window.addEventListener('beforeunload', cleanup);
});

function cleanup() {
  if (clockTimer) window.clearInterval(clockTimer);
  if (lockTimer) window.clearInterval(lockTimer);
}

async function submit() {
  error.value = '';
  if (lockedLeft.value > 0) return;
  if (!name.value.trim() || !ticketNo.value.trim() || !accessCode.value.trim()) {
    error.value = '请完整填写姓名、准考证号与考试口令';
    return;
  }
  submitting.value = true;
  try {
    const res = await request<any>(`/student/exams/${examId}/admission`, {
      method: 'POST',
      body: {
        name: name.value.trim(),
        ticketNo: ticketNo.value.trim(),
        accessCode: accessCode.value.trim().toUpperCase(),
        device: { clientId: deviceId(), label: deviceLabel(), timezone: Intl.DateTimeFormat().resolvedOptions().timeZone },
      },
    });
    store.setContext({
      examId,
      candidate: res.candidate,
      exam: {
        id: res.exam.id,
        title: res.exam.title,
        subject: res.exam.subject,
        durationMin: res.exam.durationMin,
        fullScore: res.exam.fullScore,
        startAt: res.exam.startAt,
        endAt: res.exam.endAt,
        lateEntryLimitEnabled: res.exam.lateEntryLimitEnabled,
        lateEntryLimitMin: res.exam.lateEntryLimitMin,
      },
      attemptId: res.attempt?.id ?? null,
      policy: res.policy,
    });
    if (res.attempt) {
      router.replace(`/student/${examId}/exam`);
    } else {
      router.replace(`/student/${examId}/notice`);
    }
  } catch (err) {
    if (err instanceof ApiError) {
      if (err.code === 'ADMISSION_LOCKED') {
        const sec = Number(err.details?.retryAfterSeconds ?? 600);
        lockedUntil.value = Date.now() + sec * 1000;
        lockedLeft.value = sec;
        error.value = err.message;
      } else if (err.code === 'LATE_ENTRY_CLOSED') {
        error.value = err.message;
        makeupHint.value = true;
      } else if (err.code === 'ALREADY_SUBMITTED') {
        // 已交卷：先恢复答题上下文，再进入 S5，避免被已交卷页重新踢回入口
        const detail = err.details ?? {};
        const candidate = detail.candidate ?? { rosterId: '', name: name.value.trim(), ticketNo: ticketNo.value.trim() };
        const info = exam.value;
        store.setContext({
          examId,
          candidate,
          exam: info
            ? {
                id: info.id,
                title: info.title,
                subject: info.subject,
                durationMin: info.durationMin,
                fullScore: info.fullScore,
                startAt: info.startAt,
                endAt: info.endAt,
                lateEntryLimitEnabled: info.lateEntryLimitEnabled,
                lateEntryLimitMin: info.lateEntryLimitMin,
              }
            : {
                id: examId,
                title: '考试',
                subject: '',
                durationMin: 0,
                fullScore: 0,
                startAt: new Date().toISOString(),
                endAt: new Date().toISOString(),
              },
          attemptId: detail.attemptId ?? null,
        });
        router.replace({ path: `/student/${examId}/submitted`, query: { status: String(detail.status ?? 'submitted') } });
        return;
      } else if (err.code === 'EXAM_ENDED' && err.details?.canViewResult) {
        router.replace(`/student/${examId}/result`);
        return;
      } else {
        error.value = err.message;
      }
    } else {
      error.value = errorMessage(err);
    }
  } finally {
    submitting.value = false;
  }
}
</script>

<template>
  <div>
    <header class="stu-top">
      <div class="wordmark"><b>考试系统</b><span>STUDENT</span></div>
      <span class="exam-name"><b>{{ exam?.title ?? '考试入口' }}</b></span>
      <div class="spacer" />
      <RouterLink to="/query" class="btn btn--ghost btn--sm">成绩查询</RouterLink>
      <RouterLink to="/student" class="btn btn--ghost btn--sm">更换场次</RouterLink>
    </header>

    <div v-if="loading" class="entry-wrap"><div class="entry-left" /><div class="entry-right"><div class="skeleton" style="width: 70%" /><div class="skeleton mt-16" /><div class="skeleton mt-8" style="width: 60%" /></div></div>
    <div v-else-if="loadError" class="empty" style="padding: 100px 20px">{{ loadError }}</div>
    <div v-else-if="exam" class="entry-wrap">
      <section class="entry-left">
        <div class="entry-code">EXAM ENTRY · {{ exam.subject }}</div>
        <h1 class="entry-title">{{ exam.title }}</h1>
        <p class="entry-sub">
          本场考试共 {{ exam.questionCount }} 题，满分 {{ exam.fullScore }} 分，时长 {{ exam.durationMin }} 分钟。
          请核对场次信息后，使用教师下发的口令进入。
        </p>
        <div class="entry-meta">
          <div><div class="k">DATE</div><div class="v">{{ formatDay(exam.startAt) }}</div></div>
          <div><div class="k">START</div><div class="v">{{ formatTime(exam.startAt) }}</div></div>
          <div><div class="k">DURATION</div><div class="v">{{ exam.durationMin }}′</div></div>
          <div><div class="k">FULL SCORE</div><div class="v">{{ exam.fullScore }}</div></div>
        </div>
        <div class="entry-note">
          <div><b>交卷窗口</b>{{ formatTime(exam.windows.submitLockedUntil) }} 后可交卷</div>
          <div><b>建议停留</b>{{ formatTime(exam.windows.stayRequiredFrom) }} 后为停留答题段</div>
          <div><b>强制收卷</b>{{ formatTime(exam.windows.forceSubmitAt) }}（迟到不补时）</div>
        </div>
      </section>

      <section class="entry-right">
        <div class="login-card">
          <div class="row between">
            <div class="eyebrow">VERIFY IDENTITY</div>
            <StatusTag :status="exam.status" />
          </div>
          <h2 class="h2">{{ isEnded ? '查询成绩' : '进入考试' }}</h2>
          <p class="hint">
            {{ isEnded ? '本场考试已结束。已交卷且成绩已发布时，可登录查看成绩。' : '姓名与准考证号需与名单完全一致；口令区分大小写。' }}
          </p>

          <div v-if="isUpcoming" class="banner banner--warn mt-16">
            考试尚未开始，距开考 <b class="mono">{{ remainText }}</b>。可提前核对信息，开考后刷新页面进入。
          </div>
          <div v-if="!exam.entryOpen && !isEnded && !isUpcoming" class="banner banner--warn mt-16">
            已过入场截止时间（开考后 {{ exam.lateEntryLimitMin }} 分钟），无法再进入本场考试；请联系监考教师安排补考。
          </div>
          <div v-else-if="exam.lateEntryLimitEnabled === false" class="banner mt-16">
            本场不限制迟到入场；迟到进入后不补时，统一按场次结束时间收卷。
          </div>

          <form class="login-fields" @submit.prevent="submit">
            <div class="field">
              <label class="label">姓名</label>
              <input v-model="name" class="input" autocomplete="name" placeholder="请输入姓名" :disabled="submitting" />
            </div>
            <div class="field">
              <label class="label">准考证号</label>
              <input v-model="ticketNo" class="input input--mono" inputmode="numeric" autocomplete="off" placeholder="请输入准考证号" :disabled="submitting" />
            </div>
            <div class="field">
              <label class="label">考试口令</label>
              <input v-model="accessCode" class="input input--mono" maxlength="6" autocomplete="one-time-code" placeholder="6 位口令" style="letter-spacing: .28em; text-transform: uppercase" :disabled="submitting" />
            </div>
            <div v-if="error" class="banner banner--bad">
              {{ error }}
              <div v-if="makeupHint" class="small mt-8">已记入本场迟到/缺考名单，请联系监考教师安排补考场次。</div>
              <div v-if="lockedLeft > 0" class="mono small mt-8">剩余 {{ Math.ceil(lockedLeft / 60) }} 分钟</div>
            </div>
            <button class="btn btn--primary btn--lg btn--block" type="submit" :disabled="submitting || lockedLeft > 0 || !formReady">
              {{ submitting ? '校验中…' : isEnded ? '登录查看成绩' : '进入考试' }}
            </button>
          </form>

          <div class="entry-rules">
            <div><span class="mono">01</span> 同一账号仅允许一台设备在线，新设备登录会使旧设备立即失效。</div>
            <div><span class="mono">02</span> 开考 30 分钟内不可交卷；{{ exam.lateEntryLimitEnabled ? `开考 ${exam.lateEntryLimitMin} 分钟后禁止入场，只能参加补考` : '不限制迟到入场，但不补时' }}。</div>
            <div><span class="mono">03</span> 切到后台会被记录并提醒监考教师，是否影响成绩以本场须知为准。</div>
          </div>
        </div>
      </section>
    </div>
  </div>
</template>

<style scoped>
.entry-rules{ margin-top:24px; border-top:1px solid var(--line); padding-top:16px; display:flex; flex-direction:column; gap:8px; font-size:10.5px; color:var(--fg-3); line-height:1.65; }
.entry-rules .mono{ color:var(--fg-2); margin-right:7px; }
@media (max-width:900px){
  .entry-rules{ display:none; }
}
</style>
