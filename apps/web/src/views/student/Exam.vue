<script setup lang="ts">
import { computed, onMounted, ref, watch } from 'vue';
import { useRoute, useRouter } from 'vue-router';
import { TYPE_LABEL } from '@exam/shared';
import { useAttemptEngine } from '../../composables/useAttempt';
import { useStudentStore } from '../../stores/student';
import { formatTime, serverNow } from '../../lib/api';
import { useUiStore } from '../../stores/ui';
import AppModal from '../../components/AppModal.vue';

const route = useRoute();
const router = useRouter();
const store = useStudentStore();
const ui = useUiStore();
const examId = route.params.examId as string;

const showSubmit = ref(false);
const drawer = ref(false);
const fatalMsg = ref('');

const engine = useAttemptEngine(examId, {
  onSubmitted: (result) => {
    // 已交卷重进时同步答卷上下文，保证 S5 能恢复状态
    if (result?.attemptId) store.setAttempt(result.attemptId);
    const status = result?.status ?? 'submitted';
    router.replace({
      path: `/student/${examId}/submitted`,
      query: { status, ...(engine.phase.value === 'stay' ? { stay: '1' } : {}) },
    });
  },
  onRevoked: () => {
    /* 弹窗展示，禁止继续作答 */
  },
  onFatal: (message) => {
    fatalMsg.value = message;
  },
});

onMounted(async () => {
  if (!store.restore()) {
    router.replace(`/student/${examId}/entry`);
    return;
  }
  if (!store.candidate) {
    router.replace(`/student/${examId}/entry`);
    return;
  }
  await engine.load();
  if (engine.bundle.value) store.setAttempt(engine.bundle.value.attempt.id);
});

watch(
  () => engine.bundle.value?.attempt.id,
  (id) => {
    if (id) store.setAttempt(id);
  },
);
watch(
  () => engine.extensionNotice.value,
  (msg) => {
    if (msg) ui.push(msg, 'ok');
  },
);

const q = computed(() => engine.question.value);
const isMulti = computed(() => q.value?.type === 'multiple');
const isJudge = computed(() => q.value?.type === 'judge');
const isFill = computed(() => q.value?.type === 'fill');
const isSubjective = computed(() => q.value?.type && ['analysis', 'comprehensive', 'program'].includes(q.value.type));

const currentValue = computed(() => (q.value ? engine.answers[q.value.id]?.value : null));
const currentFlag = computed(() => (q.value ? engine.answers[q.value.id]?.flag : false));

function selectedSingle(key: string) {
  return currentValue.value === key;
}

function isMultiSelected(key: string) {
  return Array.isArray(currentValue.value) && (currentValue.value as string[]).includes(key);
}

function chooseOption(key: string) {
  if (!q.value) return;
  if (isMulti.value) {
    const current = Array.isArray(currentValue.value) ? [...(currentValue.value as string[])] : [];
    const idx = current.indexOf(key);
    if (idx >= 0) current.splice(idx, 1);
    else current.push(key);
    current.sort();
    engine.setAnswer(q.value.id, current);
  } else {
    engine.setAnswer(q.value.id, key);
  }
}

function chooseJudge(value: 'T' | 'F') {
  if (!q.value) return;
  engine.setAnswer(q.value.id, value);
}

function fillValue(index: number): string {
  const v = currentValue.value;
  return Array.isArray(v) ? String(v[index] ?? '') : '';
}

function setFill(index: number, value: string) {
  if (!q.value) return;
  const current = Array.isArray(currentValue.value) ? [...(currentValue.value as string[])] : [];
  while (current.length < Math.max(1, q.value.blanks)) current.push('');
  current[index] = value;
  engine.setAnswer(q.value.id, current);
}

function setEssay(value: string) {
  if (!q.value) return;
  engine.setAnswer(q.value.id, value);
}

function onEssayInput(ev: Event) {
  setEssay((ev.target as HTMLTextAreaElement).value);
}

function submit() {
  if (!engine.canSubmit.value) return;
  showSubmit.value = true;
}

async function confirmSubmit() {
  showSubmit.value = false;
  await engine.submitManual();
}

const saveLabel = computed(() => {
  const map: Record<string, string> = {
    saved: '已保存',
    saving: '保存中…',
    dirty: '待保存…',
    offline: '离线 · 已暂存本机',
  };
  return map[engine.saveState.value];
});

const windowBars = computed(() => {
  const duration = (engine.bundle.value?.exam.durationMin ?? 90) * 60;
  const spec = engine.bundle.value ? { ban: Math.min(1800, Math.floor(duration / 3)), stay: Math.min(900, Math.floor(duration / 3)) } : { ban: 1800, stay: 900 };
  return {
    locked: (spec.ban / duration) * 100,
    open: ((duration - spec.ban - spec.stay) / duration) * 100,
    stay: (spec.stay / duration) * 100,
  };
});

const serverNowText = computed(() => {
  void engine.remainingSec.value;
  return formatTime(new Date(serverNow()).toISOString());
});
</script>

<template>
  <div v-if="engine.loading.value" class="exam-loading">
    <div class="skeleton" style="width: 30%" />
    <div class="skeleton mt-24" style="width: 70%; height: 24px" />
    <div class="skeleton mt-16" style="width: 100%; height: 80px" />
    <div class="skeleton mt-16" style="width: 100%; height: 80px" />
  </div>

  <div v-else-if="fatalMsg || engine.fatal.value" class="locked">
    <div class="eyebrow">EXAM UNAVAILABLE</div>
    <h2 class="h2">{{ fatalMsg || engine.fatal.value }}</h2>
    <p class="hint mt-8">请返回入口页重新校验，或联系监考教师。</p>
    <RouterLink :to="`/student/${examId}/entry`" class="btn btn--primary mt-16">返回入口</RouterLink>
  </div>

  <div v-else-if="engine.bundle.value && q">
    <header class="stu-top">
      <div class="wordmark"><b>考试系统</b><span>EXAM</span></div>
      <span class="exam-name"><b>{{ engine.bundle.value.exam.title }}</b></span>
      <div class="spacer" />
      <span class="save-state" :class="{ 'is-saving': engine.saveState.value === 'saving' }">{{ saveLabel }}</span>
      <div class="cand">
        <span class="n">{{ store.candidate?.name ?? engine.bundle.value.candidate.name }}</span>
        <span class="t">{{ store.candidate?.ticketNo ?? engine.bundle.value.candidate.ticketNo }}</span>
      </div>
    </header>

    <!-- 移动端固定计时条 -->
    <div class="exam-mobile-bar">
      <div>
        <div class="emb__label">REMAINING</div>
        <div class="timer" :class="engine.timerTone.value">{{ engine.remainingText.value }}</div>
      </div>
      <div class="emb__state">
        {{ engine.phase.value === 'locked' ? '禁止交卷段' : engine.phase.value === 'stay' ? '停留答题段' : engine.phase.value === 'overdue' ? '已结束' : '可交卷' }}
        <br />{{ saveLabel }}
      </div>
    </div>

    <div class="exam">
      <main class="exam__main">
        <div class="qhead">
          <div class="qno">{{ String(q.no).padStart(2, '0') }}<small> / {{ String(engine.questions.value.length).padStart(2, '0') }}</small></div>
          <span class="tag tag--accent">{{ TYPE_LABEL[q.type] ?? q.type }}</span>
          <span class="tag tag--muted">{{ q.score }} 分</span>
          <span v-if="engine.phase.value === 'locked'" class="tag tag--warn">禁止交卷段</span>
          <button class="btn btn--ghost btn--sm" style="margin-left: auto" @click="engine.toggleFlag(q.id)">
            {{ currentFlag ? '★ 已标记' : '☆ 标记本题' }}
          </button>
        </div>

        <div class="qbody">
          <div class="qstem" style="white-space: pre-wrap">{{ q.stem }}</div>

          <div v-if="q.type === 'single' || isMulti" class="opts">
            <div
              v-for="opt in q.options"
              :key="opt.key"
              class="opt"
              :class="{ 'is-on': isMulti ? isMultiSelected(opt.key) : selectedSingle(opt.key) }"
              role="button"
              tabindex="0"
              @click="chooseOption(opt.key)"
              @keydown.enter="chooseOption(opt.key)"
            >
              <div class="opt__k">{{ opt.key }}</div>
              <div class="opt__t">{{ opt.text }}</div>
            </div>
          </div>

          <div v-if="isJudge" class="opts" style="max-width: 420px">
            <div class="opt" :class="{ 'is-on': currentValue === 'T' }" role="button" @click="chooseJudge('T')">
              <div class="opt__k">√</div>
              <div class="opt__t">正确</div>
            </div>
            <div class="opt" :class="{ 'is-on': currentValue === 'F' }" role="button" @click="chooseJudge('F')">
              <div class="opt__k">×</div>
              <div class="opt__t">错误</div>
            </div>
          </div>

          <div v-if="isFill" class="mt-16">
            <div v-for="i in Math.max(1, q.blanks)" :key="i" class="blank-row">
              <div class="k">空 {{ i }}</div>
              <input class="input" :value="fillValue(i - 1)" @input="setFill(i - 1, ($event.target as HTMLInputElement).value)" placeholder="填写答案" />
            </div>
          </div>

          <div v-if="isSubjective" class="mt-16">
            <textarea
              class="textarea"
              :value="String(currentValue ?? '')"
              placeholder="请分点作答，写清关键步骤与结论。系统会自动保存。"
              style="min-height: 300px"
              @input="onEssayInput"
            />
            <div class="row between mt-8">
              <span class="hint">支持换行与分点；建议先写结论再写过程。</span>
              <span class="hint mono">{{ String(currentValue ?? '').length }} 字</span>
            </div>
          </div>

          <div class="qfoot">
            <button class="btn" :disabled="engine.currentIndex.value === 0" @click="engine.goQuestion(engine.currentIndex.value - 1)">← 上一题</button>
            <button
              class="btn btn--primary"
              :disabled="engine.currentIndex.value >= engine.questions.value.length - 1"
              @click="engine.goQuestion(engine.currentIndex.value + 1)"
            >
              下一题 →
            </button>
            <span class="spacer" />
            <span class="save-state">{{ saveLabel }}<template v-if="engine.lastSavedAt.value"> · {{ formatTime(engine.lastSavedAt.value) }}</template></span>
          </div>
        </div>
      </main>

      <aside class="exam__side" :class="{ 'is-open': drawer }">
        <div class="drawer-head">
          <div class="h3">答题卡</div>
          <button class="btn btn--sm" @click="drawer = false">收起</button>
        </div>
        <div class="side-block side-block--timer">
          <div class="emb__label" style="color: var(--fg-3)">REMAINING · 服务端权威</div>
          <div class="timer" :class="engine.timerTone.value">{{ engine.remainingText.value }}</div>
          <div class="timer-label">交卷截止 {{ formatTime(engine.bundle.value.attempt.deadlineAt) }} · 服务端 {{ serverNowText }}</div>
          <div class="winbar">
            <i class="w1" :style="{ width: `${windowBars.locked}%` }" />
            <i class="w2" :style="{ width: `${windowBars.open}%` }" />
            <i class="w3" :style="{ width: `${windowBars.stay}%` }" />
          </div>
          <div class="win-legend">
            <span>禁止交卷</span><span>可交卷</span><span>停留段</span>
          </div>
        </div>

        <div class="side-block">
          <div class="prog-line"><span>已作答</span><span><b>{{ engine.answeredCount.value }}</b> / {{ engine.questions.value.length }}</span></div>
          <div class="card-grid">
            <button
              v-for="(item, idx) in engine.questions.value"
              :key="item.id"
              class="qnum"
              :class="{ 'is-done': engine.isDone(item.id), 'is-cur': idx === engine.currentIndex.value, 'is-flag': engine.answers[item.id]?.flag }"
              type="button"
              @click="engine.goQuestion(idx); drawer = false"
            >
              {{ item.no }}
            </button>
          </div>
          <div class="legend">
            <span><i class="done" />已作答</span>
            <span><i class="flag" />已标记</span>
            <span><i />未作答</span>
          </div>
          <div class="mt-16 row" style="justify-content: space-between">
            <span class="hint">切屏记录</span>
            <span class="tag" :class="engine.switchCount.value >= (engine.bundle.value.policy.switchThreshold ?? 3) ? 'tag--bad' : 'tag--muted'">
              {{ engine.switchCount.value }} 次
            </span>
          </div>
        </div>

        <div class="side-foot">
          <button class="btn btn--accent btn--lg btn--block" :disabled="engine.submitting.value" @click="submit">
            {{ engine.submitting.value ? '交卷中…' : engine.phase.value === 'locked' ? '禁止交卷段' : '交卷' }}
          </button>
          <div class="submit-reason">
            <template v-if="engine.phase.value === 'locked'">开考 30 分钟内不可交卷，请继续作答。</template>
            <template v-else-if="engine.phase.value === 'stay'">已进入停留答题段，交卷后不可撤回。</template>
            <template v-else>交卷后答案锁定，不可再修改。</template>
          </div>
        </div>
      </aside>
    </div>

    <!-- 移动端底部操作 -->
    <div class="exam-mobile-actions">
      <button class="btn" id="btnCard" @click="drawer = true">答题卡 <b>{{ engine.answeredCount.value }}/{{ engine.questions.value.length }}</b></button>
      <button class="btn btn--accent" id="btnSubmitMobile" :disabled="engine.submitting.value" @click="submit">交卷</button>
    </div>
    <div class="drawer-mask" :class="{ 'is-open': drawer }" @click="drawer = false" />

    <!-- 交卷确认 -->
    <AppModal v-if="showSubmit" title="确认交卷" @close="showSubmit = false">
      <div class="stack">
        <p class="small" style="margin: 0; line-height: 1.8">
          交卷后答案将立即锁定，不可再修改。系统会自动保存并提交最后一次编辑。
        </p>
        <div class="grid g-3">
          <div class="stat-card"><span class="k">已作答</span><span class="v">{{ engine.answeredCount.value }}<small> / {{ engine.questions.value.length }}</small></span></div>
          <div class="stat-card"><span class="k">未作答</span><span class="v">{{ engine.unanswered.value.length }}</span></div>
          <div class="stat-card"><span class="k">已标记</span><span class="v">{{ engine.flaggedCount.value }}</span></div>
        </div>
        <div v-if="engine.unanswered.value.length" class="banner banner--warn">
          还有 {{ engine.unanswered.value.length }} 题未作答：
          <span class="mono">{{ engine.unanswered.value.map((x) => x.no).join(', ') }}</span>
        </div>
        <div v-if="engine.saveState.value !== 'saved'" class="banner banner--warn">当前有未同步的修改，交卷时会一并提交。</div>
      </div>
      <template #footer>
        <button class="btn" @click="showSubmit = false">继续作答</button>
        <button class="btn btn--accent" :disabled="engine.submitting.value" @click="confirmSubmit">
          {{ engine.submitting.value ? '交卷中…' : '确认交卷' }}
        </button>
      </template>
    </AppModal>

    <!-- 切屏提示 -->
    <AppModal v-if="engine.overlay.value" title="已记录切屏" @close="engine.dismissOverlay">
      <div class="stack">
        <p class="small" style="margin: 0; line-height: 1.8">
          系统记录到你切到后台约 <b class="mono">{{ (engine.lastHiddenMs.value / 1000).toFixed(1) }} 秒</b>。本次已上报监考教师，并计入本场切屏次数
          （当前 {{ engine.switchCount.value }} 次）。
        </p>
        <div class="banner" :class="engine.bundle.value.policy.autoSubmit ? 'banner--bad' : 'banner--warn'">
          {{ engine.bundle.value.policy.autoSubmit ? '本场考试达到阈值会自动交卷。' : '本场考试不会因切屏自动交卷，但教师端会收到提醒。' }}
        </div>
        <ul class="small muted" style="margin: 0; padding-left: 18px; line-height: 1.9">
          <li>站内弹窗、确认框与系统授权提示造成的失焦不计入。</li>
          <li>请在独立窗口作答，关闭无关应用与消息通知。</li>
        </ul>
      </div>
      <template #footer>
        <button class="btn btn--primary" @click="engine.dismissOverlay">继续答题</button>
      </template>
    </AppModal>

    <!-- 被踢下线 -->
    <AppModal v-if="engine.revoked.value" title="登录状态已失效" @close="() => {}">
      <div class="stack">
        <p class="small" style="margin: 0; line-height: 1.8">{{ engine.revokedReason.value }}</p>
        <div class="banner banner--bad">同一准考证号仅允许一台设备在线。本页已停止自动保存与计时，请确认后重新进入。</div>
      </div>
      <template #footer>
        <RouterLink :to="`/student/${examId}/entry`" class="btn btn--primary">重新进入</RouterLink>
      </template>
    </AppModal>

    <!-- 自动交卷 -->
    <AppModal v-if="engine.autoSubmitting.value" title="考试已结束" @close="() => {}">
      <div class="banner banner--warn">已到截止时间，系统正在自动交卷，请勿关闭页面。</div>
    </AppModal>
  </div>
</template>

<style scoped>
.exam-loading{ padding: 48px; max-width: 900px; margin: 0 auto; }
</style>
