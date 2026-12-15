<script setup lang="ts">
import { computed, onMounted, ref } from 'vue';
import { useRoute, useRouter } from 'vue-router';
import { ApiError, formatTime, request } from '../../lib/api';
import { useStudentStore } from '../../stores/student';
import StatusTag from '../../components/StatusTag.vue';
import StudentNotifyLink from '../../components/StudentNotifyLink.vue';

const route = useRoute();
const router = useRouter();
const store = useStudentStore();
const examId = route.params.examId as string;
const status = ref(String(route.query.status ?? 'submitted'));
const submittedAt = ref<string | null>(null);
const resultAvailable = ref(false);
const staySubmit = ref(route.query.stay === '1');
const checking = ref(true);

onMounted(async () => {
  if (!store.restore()) {
    router.replace(`/student/${examId}/entry`);
    return;
  }
  try {
    if (store.attemptId) {
      const s = await request<{ status: string; submittedAt: string | null; staySubmit?: boolean }>(
        `/student/attempts/${store.attemptId}/status`,
      );
      status.value = s.status;
      submittedAt.value = s.submittedAt;
      staySubmit.value = staySubmit.value || Boolean(s.staySubmit);
    }
    try {
      await request(`/student/exams/${examId}/result`);
      resultAvailable.value = true;
    } catch (err) {
      if (!(err instanceof ApiError)) throw err;
    }
  } finally {
    checking.value = false;
  }
});

const tone = computed(() => {
  if (status.value === 'auto_submitted') return { label: '考试时间结束，系统已自动交卷', mark: 'AUTO SUBMITTED' };
  if (status.value === 'forced_submitted') return { label: '监考教师已强制收卷', mark: 'FORCED SUBMITTED' };
  return { label: '答案已提交并锁定，不可再修改', mark: 'SUBMITTED' };
});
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
      <button class="is-done"><span class="n">S2</span>考前须知<span class="dot" /></button>
      <button class="is-done"><span class="n">S3</span>在线答题<span class="dot" /></button>
      <button class="is-done"><span class="n">S4</span>交卷确认<span class="dot" /></button>
      <button class="is-on"><span class="n">S5</span>已交卷<span class="dot" /></button>
    </div>

    <main class="done-wrap">
      <div class="done-mark">{{ tone.mark }}</div>
      <h1 class="done-title">{{ staySubmit ? '本场考试已交卷 · 留场等待' : '本场考试已交卷' }}</h1>
      <p class="hint mt-8">{{ tone.label }}。系统已生成提交快照，重复请求不会产生新记录。</p>

      <div v-if="staySubmit" class="stay-banner">
        <b>已进入停留答题段并完成交卷。</b>
        请留在座位等待监考教师确认后方可离场；服务端将在场次结束后统一收卷，迟到入场不补时。
      </div>

      <div class="done-grid">
        <div>
          <div class="k">EXAM</div>
          <div class="v">{{ store.exam?.title ?? '—' }}</div>
        </div>
        <div>
          <div class="k">CANDIDATE</div>
          <div class="v">{{ store.candidate?.name ?? '—' }}</div>
        </div>
        <div>
          <div class="k">SUBMITTED AT</div>
          <div class="v">{{ submittedAt ? formatTime(submittedAt) : '已记录' }}</div>
        </div>
      </div>

      <div class="row mt-24" style="gap: 8px">
        <StatusTag :status="status" />
        <span class="hint">成绩由教师完成阅卷与复核后发布，请耐心等待。</span>
      </div>

      <div class="done-actions">
        <RouterLink v-if="resultAvailable" :to="`/student/${examId}/result`" class="btn btn--primary btn--lg">查看成绩 →</RouterLink>
        <button v-else class="btn btn--lg" disabled>成绩尚未发布</button>
        <RouterLink to="/student" class="btn btn--lg">返回考试列表</RouterLink>
      </div>

      <div class="banner mt-24">
        如对成绩有异议，可在成绩发布后 3 个工作日内，在成绩页按题提交异议申请；每题限一次。
      </div>
    </main>
  </div>
</template>

<style scoped>
.done-actions{ display:flex; gap:10px; margin-top:28px; flex-wrap:wrap; }
.stay-banner{ margin-top:20px; padding:14px 16px; border:1px solid var(--navy-700); border-left:4px solid var(--navy-700); background:#F1F5F9; font-size:12.5px; line-height:1.7; color:var(--fg-2); }
@media (max-width:900px){
  .done-actions .btn{ width:100%; }
}
</style>
