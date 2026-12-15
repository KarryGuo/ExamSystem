<script setup lang="ts">
import { computed, onMounted, ref } from 'vue';
import { useRoute, useRouter } from 'vue-router';
import { errorMessage, formatTime, request } from '../../lib/api';
import { useStudentStore } from '../../stores/student';
import StudentNotifyLink from '../../components/StudentNotifyLink.vue';

const route = useRoute();
const router = useRouter();
const store = useStudentStore();
const examId = route.params.examId as string;

const agreed = ref(false);
const loading = ref(false);
const error = ref('');
const exam = ref<any>(null);

onMounted(async () => {
  if (!store.candidate || store.examId !== examId) store.restore();
  if (!store.candidate || store.examId !== examId) {
    router.replace(`/student/${examId}/entry`);
    return;
  }
  try {
    exam.value = await request(`/public/exams/${examId}`);
  } catch {
    exam.value = store.exam;
  }
});

const windows = computed(() => exam.value?.windows ?? null);
const isResume = computed(() => Boolean(store.attemptId));
const isMobile = computed(() => /Mobile|Android|iPhone|iPad/i.test(navigator.userAgent));
const lateRule = computed(() => {
  const e = exam.value;
  if (e?.lateEntryLimitEnabled === false) return '本场不限制迟到入场，迟到进入后不补时，统一按结束时间收卷。';
  return `开考 ${e?.lateEntryLimitMin ?? 15} 分钟后禁止入场，被拒考生进入迟到/缺考名单，只能参加补考，且不补时。`;
});

async function begin() {
  error.value = '';
  if (!agreed.value) {
    error.value = '请先阅读并勾选同意考前须知';
    return;
  }
  loading.value = true;
  try {
    await request(`/student/exams/${examId}/consent`, {
      method: 'POST',
      body: { accepted: true, noticeVersion: exam.value?.noticeVersion, aiNoticeVersion: exam.value?.aiNoticeVersion },
    });
    router.push(`/student/${examId}/exam`);
  } catch (err) {
    error.value = errorMessage(err);
  } finally {
    loading.value = false;
  }
}
</script>

<template>
  <div>
    <header class="stu-top">
      <div class="wordmark"><b>考试系统</b><span>STUDENT</span></div>
      <span class="exam-name"><b>{{ store.exam?.title }}</b></span>
      <div class="spacer" />
      <StudentNotifyLink />
      <div class="cand"><span class="n">{{ store.candidate?.name }}</span><span class="t">{{ store.candidate?.ticketNo }}</span></div>
    </header>

    <div class="stepper">
      <button class="is-done"><span class="n">S1</span>入场校验<span class="dot" /></button>
      <button class="is-on"><span class="n">S2</span>考前须知<span class="dot" /></button>
      <button class="is-locked"><span class="n">S3</span>在线答题</button>
      <button class="is-locked"><span class="n">S4</span>交卷确认</button>
      <button class="is-locked"><span class="n">S5</span>已交卷</button>
    </div>

    <main class="notice">
      <div class="notice-head">
        <div>
          <div class="eyebrow">EXAM NOTICE · {{ exam?.noticeVersion ?? 'v0.6' }}</div>
          <h1 class="h1" style="font-size: 32px; margin-top: 10px">{{ store.exam?.title }}</h1>
          <p class="hint mt-8">
            {{ store.exam?.subject }} · {{ store.exam?.durationMin }} 分钟 · 满分 {{ store.exam?.fullScore }} 分
          </p>
        </div>
        <div class="notice-head__meta">
          <div class="k">开考</div>
          <div class="mono">{{ formatTime(store.exam?.startAt) }}</div>
          <div class="k mt-8">强制收卷</div>
          <div class="mono">{{ formatTime(exam?.windows?.forceSubmitAt) }}</div>
        </div>
      </div>

      <div class="notice-grid">
        <section>
          <div class="clause">
            <h3 class="h3">一、时间与交卷规则</h3>
            <p>
              本场考试采用服务端时间。开考后前 30 分钟为禁止交卷段，之后至结束前 15 分钟可自主交卷，最后 15 分钟为停留答题段（可交卷）。
              所有考生按统一结束时间收卷，迟到入场不补时。{{ lateRule }}
            </p>
          </div>
          <div class="clause">
            <h3 class="h3">二、单设备与断线</h3>
            <p>
              同一准考证号在同一场考试仅允许一台设备在线。新设备登录会使旧设备立即失效并记录异常；同一设备断线重连不会触发踢出。
              作答过程中答案自动保存，断网或刷新后可恢复最近一次成功保存的内容。
            </p>
          </div>
          <div class="clause">
            <h3 class="h3">三、行为记录与隐私</h3>
            <p>
              系统仅记录页面真正进入后台的事件（切换标签页、最小化窗口）。站内弹窗、确认框与系统授权提示造成的失焦不计入。
              本系统不进行身份识别，不承诺检测所有切屏；是否构成违纪由学校依据现场证据认定。行为数据单独设定保留期限。
            </p>
          </div>
          <div class="clause">
            <h3 class="h3">四、AI 辅助阅卷告知</h3>
            <p>
              主观题评分可能由国内云厂商大模型 API 辅助。调用前会剥离姓名、准考证号、班级、IP 与设备标识，仅传输题目与作答文本；
              模型只给出采分点命中建议，最终分数由教师确认，差异超过阈值时必须复核。
            </p>
          </div>
          <div class="clause">
            <h3 class="h3">五、诚信应考</h3>
            <p>
              请独立完成作答。切屏次数会实时提示监考教师；是否自动交卷以本场考试策略为准。考试结束后不得以设备或网络问题要求补时。
            </p>
          </div>
        </section>

        <aside>
          <div class="panel">
            <div class="panel__hd"><h3>交卷窗口</h3><span class="hint" :class="{ 'is-scaled': exam?.windows?.scaled }">{{ exam?.windows?.scaled ? '已折算' : '标准场次' }}</span></div>
            <div class="panel__bd">
              <div class="window-line">
                <div>
                  <div class="t">禁止交卷</div>
                  <div class="d">开考 →</div>
                </div>
                <div class="d mono">{{ formatTime(store.exam?.startAt) }} — {{ formatTime(exam?.windows?.submitLockedUntil) }}</div>
              </div>
              <div class="window-line">
                <div>
                  <div class="t">可交卷</div>
                  <div class="d">自主交卷</div>
                </div>
                <div class="d mono">{{ formatTime(exam?.windows?.submitLockedUntil) }} — {{ formatTime(exam?.windows?.submitAllowedUntil) }}</div>
              </div>
              <div class="window-line">
                <div>
                  <div class="t">停留段</div>
                  <div class="d">可交卷</div>
                </div>
                <div class="d mono">{{ formatTime(exam?.windows?.stayRequiredFrom) }} — {{ formatTime(exam?.windows?.forceSubmitAt) }}</div>
              </div>
              <div class="window-line" style="border-bottom: 0">
                <div>
                  <div class="t">强制收卷</div>
                  <div class="d">服务端</div>
                </div>
                <div class="d mono">{{ formatTime(exam?.windows?.forceSubmitAt) }}</div>
              </div>
            </div>
          </div>

          <div class="panel mt-16">
            <div class="panel__hd"><h3>本机信息</h3></div>
            <div class="panel__bd">
              <div class="device"><span class="muted">考生</span><span>{{ store.candidate?.name }}</span></div>
              <div class="device"><span class="muted">准考证号</span><span class="mono">{{ store.candidate?.ticketNo }}</span></div>
              <div class="device"><span class="muted">设备</span><span>{{ isMobile ? '移动端' : '桌面端' }}</span></div>
              <div class="device"><span class="muted">自动保存</span><span>约每 20 秒 / 切题时</span></div>
              <div class="device"><span class="muted">切屏阈值</span><span class="mono">{{ exam?.policy?.switchThreshold ?? 3 }} 次</span></div>
            </div>
          </div>

          <div class="consent">
            <label class="check">
              <input v-model="agreed" type="checkbox" />
              <span>
                我已完整阅读并同意《考前须知》《行为数据记录说明》与《AI 辅助阅卷告知》，知悉迟到不补时、超时强制交卷及切屏记录规则。
              </span>
            </label>
          </div>
          <div v-if="error" class="banner banner--bad mt-16">{{ error }}</div>
          <button class="btn btn--primary btn--lg btn--block mt-16" :disabled="loading || !agreed" @click="begin">
            {{ loading ? '正在进入…' : isResume ? '继续答题 →' : '开始答题 →' }}
          </button>
          <p class="hint mt-8" style="text-align: center">点击即表示同意上述规则，并进入答题页面。</p>
        </aside>
      </div>
    </main>
  </div>
</template>

<style scoped>
.notice-head__meta{ text-align:right; font-size:11.5px; color:var(--fg-2); }
.is-scaled{ color:var(--navy-700); font-weight:600; }
.notice-head__meta .k{ font-family:var(--mono); font-size:8.5px; letter-spacing:.14em; color:var(--fg-3); text-transform:uppercase; }
@media (max-width:900px){
  .notice-head__meta{ text-align:left; }
}
</style>
