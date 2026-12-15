import { computed, onUnmounted, reactive, ref } from 'vue';
import {
  computeWindowSpec,
  computeWindowState,
  formatDuration,
  type AttemptBundle,
  type WindowPhase,
} from '@exam/shared';
import { ApiError, errorMessage, request, serverNow } from '../lib/api';
import { idbDelete, idbGet, idbPut } from '../lib/idb';
import { useUiStore } from '../stores/ui';

interface Mutation {
  questionId: string;
  value: unknown;
  clientSeq: number;
  clientUpdatedAt: string;
  clientMutationId: string;
  flagged: boolean;
}

interface LocalDraft {
  at: string;
  answers: Record<string, { value: unknown; flag: boolean; clientSeq: number }>;
  pending: Mutation[];
}

export type SaveState = 'saved' | 'saving' | 'dirty' | 'offline';

export interface AttemptOptions {
  onSubmitted: (result: any) => void;
  onRevoked: (reason: string) => void;
  onFatal: (message: string) => void;
}

function defaultAnswer(type: string, blanks: number): unknown {
  if (type === 'multiple') return [];
  if (type === 'fill') return Array.from({ length: Math.max(1, blanks) }, () => '');
  return '';
}

function isAnswered(value: unknown): boolean {
  if (value === null || value === undefined) return false;
  if (typeof value === 'string') return value.trim().length > 0;
  if (Array.isArray(value)) return value.some((v) => String(v ?? '').trim().length > 0);
  return true;
}

/** 本机设备标识（与入场页共用同一 localStorage key） */
function clientDeviceId(): string {
  const key = 'exam.device.id';
  let id = localStorage.getItem(key);
  if (!id) {
    id = crypto.randomUUID();
    localStorage.setItem(key, id);
  }
  return id;
}

export function useAttemptEngine(examId: string, opts: AttemptOptions) {
  const ui = useUiStore();
  const bundle = ref<AttemptBundle | null>(null);
  const loading = ref(true);
  const fatal = ref('');
  const answers = reactive<Record<string, { value: unknown; flag: boolean; clientSeq: number; clientUpdatedAt: string | null }>>({});
  const pending = reactive(new Map<string, Mutation>());
  const currentIndex = ref(0);
  const saveState = ref<SaveState>('saved');
  const lastSavedAt = ref<string | null>(null);
  const phase = ref<WindowPhase>('locked');
  const remainingSec = ref(0);
  const elapsedSec = ref(0);
  const switchCount = ref(0);
  const revoked = ref(false);
  const revokedReason = ref('');
  const submitting = ref(false);
  const submitted = ref(false);
  const autoSubmitting = ref(false);
  const online = ref(navigator.onLine);
  const overlay = ref(false);
  const lastHiddenMs = ref(0);
  const serverAlerts = ref<string[]>([]);
  const extensionNotice = ref('');

  let maxSeq = 0;
  let hiddenAt: number | null = null;
  let saveTimer: number | undefined;
  let tickTimer: number | undefined;
  let heartbeatTimer: number | undefined;
  let retryTimer: number | undefined;
  let sse: EventSource | null = null;
  let flushing = false;
  let autoFired = false;
  let revision = 0;

  const spec = computed(() => computeWindowSpec(bundle.value?.exam.durationMin ?? 90));
  const question = computed(() => bundle.value?.questions[currentIndex.value] ?? null);
  const questions = computed(() => bundle.value?.questions ?? []);
  const answeredCount = computed(() => questions.value.filter((q) => isAnswered(answers[q.id]?.value)).length);
  const flaggedCount = computed(() => questions.value.filter((q) => answers[q.id]?.flag).length);
  const progressPct = computed(() => (questions.value.length ? Math.round((answeredCount.value / questions.value.length) * 100) : 0));
  const canSubmit = computed(() => (phase.value === 'open' || phase.value === 'stay') && !submitting.value);
  const remainingText = computed(() => formatDuration(remainingSec.value));
  const timerTone = computed(() => (remainingSec.value <= 300 ? 'is-danger' : remainingSec.value <= 900 ? 'is-warn' : ''));
  const unanswered = computed(() => questions.value.filter((q) => !isAnswered(answers[q.id]?.value)));

  function applyAnswersFromBundle(b: AttemptBundle) {
    for (const q of b.questions) {
      const a = b.answers.find((x) => x.questionId === q.id);
      answers[q.id] = {
        value: a?.value ?? defaultAnswer(q.type, q.blanks),
        flag: a?.flag ?? false,
        clientSeq: Number(a?.clientSeq ?? 0),
        clientUpdatedAt: a?.clientUpdatedAt ?? null,
      };
      maxSeq = Math.max(maxSeq, Number(a?.clientSeq ?? 0));
    }
  }

  async function load() {
    loading.value = true;
    fatal.value = '';
    try {
      let b: AttemptBundle;
      const attemptId = sessionStorage.getItem('exam.student.context')
        ? (JSON.parse(sessionStorage.getItem('exam.student.context')!)?.attemptId as string | null)
        : null;
      if (attemptId) {
        b = await request<AttemptBundle>(`/student/attempts/${attemptId}`);
      } else {
        // 首次开考：提交完整设备信息，避免空请求体
        b = await request<AttemptBundle>(`/student/exams/${examId}/attempt`, {
          method: 'POST',
          body: {
            clientId: clientDeviceId(),
            timezone: Intl.DateTimeFormat().resolvedOptions().timeZone,
            clientStartedAt: new Date().toISOString(),
          },
        });
      }
      if (b.attempt.status !== 'in_progress') {
        submitted.value = true;
        opts.onSubmitted({ attemptId: b.attempt.id, status: b.attempt.status });
        return;
      }
      applyBundle(b);
      await restoreLocal(b.attempt.id);
      startClocks();
      connectSse(b.attempt.id);
      if (pending.size > 0) scheduleSave(400);
    } catch (err) {
      if (err instanceof ApiError) {
        if (err.code === 'ALREADY_SUBMITTED') {
          submitted.value = true;
          opts.onSubmitted({ attemptId: err.details?.attemptId, status: err.details?.status ?? 'submitted' });
        } else if (err.code === 'SESSION_REVOKED') {
          handleRevoked('你的账号已在其他设备登录');
        } else if (err.code === 'ATTEMPT_VOIDED') {
          fatal.value = err.message;
          opts.onFatal(err.message);
        } else if (err.code === 'EXAM_ENDED' || err.code === 'EXAM_NOT_STARTED' || err.code === 'DEADLINE_PASSED') {
          fatal.value = err.message;
          opts.onFatal(err.message);
        } else if (err.status === 403) {
          opts.onFatal('请先阅读并同意考前须知');
        } else {
          fatal.value = err.message;
        }
      } else {
        fatal.value = errorMessage(err);
      }
    } finally {
      loading.value = false;
    }
  }

  function applyBundle(b: AttemptBundle) {
    bundle.value = b;
    revision = b.attempt.revision;
    switchCount.value = b.attempt.switchCount;
    applyAnswersFromBundle(b);
    updateClock();
  }

  async function restoreLocal(attemptId: string) {
    const draft = await idbGet<LocalDraft>(`draft:${attemptId}`);
    if (!draft) return;
    for (const m of draft.pending ?? []) {
      const server = answers[m.questionId];
      if (!server) continue;
      const sameValue = JSON.stringify(server.value) === JSON.stringify(m.value);
      if (m.clientSeq > server.clientSeq || (m.clientSeq === server.clientSeq && !sameValue)) {
        const next: Mutation = {
          ...m,
          clientSeq: Math.max(m.clientSeq, maxSeq + 1, server.clientSeq + 1),
          flagged: m.flagged ?? server.flag,
        };
        answers[m.questionId].value = next.value;
        answers[m.questionId].flag = next.flagged;
        pending.set(m.questionId, next);
        maxSeq = Math.max(maxSeq, next.clientSeq);
        saveState.value = 'dirty';
      }
    }
  }

  function startClocks() {
    stopClocks();
    tickTimer = window.setInterval(updateClock, 500);
    heartbeatTimer = window.setInterval(sendHeartbeat, 20_000);
    window.addEventListener('online', onOnline);
    window.addEventListener('offline', onOffline);
    document.addEventListener('visibilitychange', onVisibility);
    window.addEventListener('pagehide', onPageHide);
  }

  function stopClocks() {
    if (tickTimer) window.clearInterval(tickTimer);
    if (heartbeatTimer) window.clearInterval(heartbeatTimer);
    if (saveTimer) window.clearTimeout(saveTimer);
    if (retryTimer) window.clearTimeout(retryTimer);
    window.removeEventListener('online', onOnline);
    window.removeEventListener('offline', onOffline);
    document.removeEventListener('visibilitychange', onVisibility);
    window.removeEventListener('pagehide', onPageHide);
    if (sse) {
      sse.close();
      sse = null;
    }
  }

  function updateClock() {
    if (!bundle.value) return;
    const remaining = (Date.parse(bundle.value.attempt.deadlineAt) - serverNow()) / 1000;
    // 交卷窗口始终按场次开考时间计算，迟到入场不补时
    const elapsed = (serverNow() - Date.parse(bundle.value.exam.startAt)) / 1000;
    remainingSec.value = Math.max(0, Math.floor(remaining));
    elapsedSec.value = Math.max(0, Math.floor(elapsed));
    const state = computeWindowState(elapsedSec.value, remaining, spec.value);
    phase.value = state.phase;
    if (remaining <= 0 && !autoFired && !submitted.value) {
      autoFired = true;
      void doSubmit('auto');
    }
  }

  function enqueue(questionId: string, opts2: { valueChanged?: boolean } = {}) {
    const a = answers[questionId];
    if (!a) return;
    maxSeq += 1;
    const mutation: Mutation = {
      questionId,
      value: JSON.parse(JSON.stringify(a.value ?? null)),
      clientSeq: maxSeq,
      clientUpdatedAt: new Date().toISOString(),
      clientMutationId: crypto.randomUUID(),
      flagged: Boolean(a.flag),
    };
    pending.set(questionId, mutation);
    a.clientSeq = mutation.clientSeq;
    a.clientUpdatedAt = mutation.clientUpdatedAt;
    saveState.value = online.value ? 'dirty' : 'offline';
    scheduleSave(opts2.valueChanged === false ? 300 : 900);
    void persistLocal();
  }

  function setAnswer(questionId: string, value: unknown) {
    const a = answers[questionId];
    if (!a) return;
    a.value = value;
    enqueue(questionId, { valueChanged: true });
  }

  function toggleFlag(questionId: string) {
    const a = answers[questionId];
    if (!a) return;
    a.flag = !a.flag;
    enqueue(questionId, { valueChanged: false });
  }

  function scheduleSave(delay = 1200) {
    if (saveTimer) window.clearTimeout(saveTimer);
    saveTimer = window.setTimeout(() => void flush(), delay);
  }

  async function persistLocal() {
    if (!bundle.value) return;
    const draft: LocalDraft = {
      at: new Date().toISOString(),
      answers: Object.fromEntries(
        questions.value.map((q) => [q.id, { value: answers[q.id]?.value ?? null, flag: Boolean(answers[q.id]?.flag), clientSeq: answers[q.id]?.clientSeq ?? 0 }]),
      ),
      pending: Array.from(pending.values()),
    };
    await idbPut(`draft:${bundle.value.attempt.id}`, draft);
  }

  async function flush(force = false): Promise<void> {
    if (!bundle.value || submitted.value || revoked.value) return;
    if (flushing) return;
    if (pending.size === 0) {
      if (saveState.value !== 'saved' && online.value) saveState.value = 'saved';
      return;
    }
    if (!online.value) {
      saveState.value = 'offline';
      scheduleRetry();
      return;
    }
    flushing = true;
    saveState.value = 'saving';
    const batch = Array.from(pending.values());
    try {
      const res = await request<{
        revision: number;
        savedAt: string;
        accepted: string[];
        stale: string[];
        rejected: string[];
        switchCount: number;
        deadlineAt: string;
      }>(`/student/attempts/${bundle.value.attempt.id}/answers`, {
        method: 'PUT',
        body: { baseRevision: revision, mutations: batch },
      });
      revision = res.revision;
      for (const m of batch) {
        if (pending.get(m.questionId)?.clientMutationId === m.clientMutationId) pending.delete(m.questionId);
        else if (res.accepted.includes(m.questionId)) pending.delete(m.questionId);
      }
      lastSavedAt.value = res.savedAt;
      if (res.deadlineAt) bundle.value.attempt.deadlineAt = res.deadlineAt;
      saveState.value = pending.size > 0 ? 'dirty' : 'saved';
      if (res.stale.length > 0) {
        for (const qid of res.stale) pending.delete(qid);
        const fresh = await request<AttemptBundle>(`/student/attempts/${bundle.value.attempt.id}`);
        applyAnswersFromBundle(fresh);
      }
      if (pending.size > 0) scheduleRetry();
      await persistLocal();
    } catch (err) {
      if (err instanceof ApiError) {
        if (err.code === 'SESSION_REVOKED') return handleRevoked('你的账号已在其他设备登录');
        if (err.code === 'DEADLINE_PASSED') {
          updateClock();
          void doSubmit('auto');
          return;
        }
        if (err.code === 'ATTEMPT_LOCKED' || err.code === 'ATTEMPT_VOIDED') {
          submitted.value = true;
          opts.onSubmitted({ status: 'submitted' });
          return;
        }
      }
      saveState.value = navigator.onLine ? 'dirty' : 'offline';
      if (force) ui.push('自动保存失败，答案已暂存在本机，恢复网络后会重试', 'warn');
      scheduleRetry();
    } finally {
      flushing = false;
    }
  }

  function scheduleRetry() {
    if (retryTimer) window.clearTimeout(retryTimer);
    retryTimer = window.setTimeout(() => void flush(), 3000);
  }

  async function sendHeartbeat() {
    if (!bundle.value || submitted.value || revoked.value) return;
    try {
      const res = await request<{
        status: string;
        deadlineAt: string;
        switchCount: number;
        extendedSeconds: number;
      }>(`/student/attempts/${bundle.value.attempt.id}/heartbeat`, { method: 'POST' });
      switchCount.value = res.switchCount;
      if (res.deadlineAt !== bundle.value.attempt.deadlineAt) bundle.value.attempt.deadlineAt = res.deadlineAt;
      if (res.status !== 'in_progress') {
        submitted.value = true;
        opts.onSubmitted({ status: res.status });
        return;
      }
      if (pending.size > 0) void flush();
    } catch (err) {
      if (err instanceof ApiError && err.code === 'SESSION_REVOKED') handleRevoked('你的账号已在其他设备登录，请重新进入考试');
    }
  }

  function handleRevoked(reason: string) {
    if (revoked.value) return;
    revoked.value = true;
    revokedReason.value = reason;
    stopClocks();
    opts.onRevoked(reason);
  }

  async function sendHidden(startedAt: number, endedAt: number) {
    if (!bundle.value) return;
    try {
      const res = await request<{ switchCount: number; alertTriggered: boolean; autoSubmitted: boolean }>(
        `/student/attempts/${bundle.value.attempt.id}/behavior-events`,
        {
          method: 'POST',
          body: {
            events: [
              {
                clientEventId: crypto.randomUUID(),
                type: 'page_hidden',
                startedAt: new Date(startedAt).toISOString(),
                endedAt: new Date(endedAt).toISOString(),
                durationMs: Math.max(0, endedAt - startedAt),
              },
            ],
          },
        },
      );
      switchCount.value = res.switchCount;
      lastHiddenMs.value = Math.max(0, endedAt - startedAt);
      if (res.autoSubmitted) {
        submitted.value = true;
        opts.onSubmitted({ status: 'forced_submitted' });
        return;
      }
      if (res.alertTriggered) {
        serverAlerts.value.push('已记录一次切屏并提醒监考教师');
        overlay.value = true;
      }
    } catch (err) {
      if (err instanceof ApiError && err.code === 'SESSION_REVOKED') handleRevoked('你的账号已在其他设备登录');
    }
  }

  function onVisibility() {
    if (document.hidden) {
      hiddenAt = Date.now();
      void persistLocal();
    } else if (hiddenAt) {
      const start = hiddenAt;
      hiddenAt = null;
      const end = Date.now();
      // 每次从后台返回都弹提醒层并上报计数；站内弹窗不触发 visibilitychange，故不计次
      if (!submitted.value && !revoked.value) {
        lastHiddenMs.value = Math.max(0, end - start);
        overlay.value = true;
      }
      void sendHidden(start, end);
    }
  }

  function onPageHide() {
    if (!hiddenAt || !bundle.value) return;
    const start = hiddenAt;
    hiddenAt = null;
    const csrf = document.cookie.match(/(?:^|; )exam_csrf=([^;]*)/)?.[1] ?? '';
    void fetch(`/api/v1/student/attempts/${bundle.value.attempt.id}/behavior-events`, {
      method: 'POST',
      keepalive: true,
      credentials: 'include',
      headers: { 'Content-Type': 'application/json', 'X-CSRF-Token': decodeURIComponent(csrf) },
      body: JSON.stringify({
        events: [
          {
            clientEventId: crypto.randomUUID(),
            type: 'page_hidden',
            startedAt: new Date(start).toISOString(),
            endedAt: new Date().toISOString(),
            durationMs: Date.now() - start,
          },
        ],
      }),
    }).catch(() => undefined);
    void persistLocal();
  }

  function onOnline() {
    online.value = true;
    ui.push('网络已恢复，正在同步答案', 'ok');
    void flush();
  }

  function onOffline() {
    online.value = false;
    saveState.value = 'offline';
  }

  function connectSse(attemptId: string) {
    try {
      sse = new EventSource(`/api/v1/student/attempts/${attemptId}/stream`, { withCredentials: true });
      sse.addEventListener('session.revoked', (ev) => {
        const data = JSON.parse((ev as MessageEvent).data);
        handleRevoked(data.message ?? '登录状态已失效');
      });
      sse.addEventListener('attempt.extended', (ev) => {
        const data = JSON.parse((ev as MessageEvent).data);
        if (bundle.value && data.deadlineAt) {
          bundle.value.attempt.deadlineAt = data.deadlineAt;
          extensionNotice.value = '监考教师已为你延长作答时间';
          updateClock();
        }
      });
      sse.addEventListener('alert.threshold', (ev) => {
        const data = JSON.parse((ev as MessageEvent).data);
        serverAlerts.value.push(data.message);
        overlay.value = true;
      });
      sse.addEventListener('attempt.submitted', (ev) => {
        const data = JSON.parse((ev as MessageEvent).data);
        if (!submitted.value) {
          submitted.value = true;
          opts.onSubmitted(data);
        }
      });
    } catch {
      /* SSE 不可用时依赖心跳兜底 */
    }
  }

  async function doSubmit(type: 'manual' | 'auto') {
    if (!bundle.value || submitting.value || submitted.value) return;
    if (type === 'manual' && (phase.value === 'locked' || phase.value === 'overdue')) {
      ui.push('当前不在可交卷窗口内', 'warn');
      return;
    }
    submitting.value = true;
    autoSubmitting.value = type === 'auto';
    try {
      await flush(true);
      const finalMutations = Array.from(pending.values());
      const submissionId = crypto.randomUUID();
      const res = await request<any>(`/student/attempts/${bundle.value.attempt.id}/submit`, {
        method: 'POST',
        headers: { 'Idempotency-Key': submissionId },
        body: { submissionId, submitType: type, finalMutations },
      });
      submitted.value = true;
      stopClocks();
      await idbDelete(`draft:${bundle.value.attempt.id}`);
      opts.onSubmitted(res);
    } catch (err) {
      if (err instanceof ApiError) {
        if (err.code === 'SUBMIT_WINDOW_LOCKED') ui.push(err.message, 'warn');
        else if (err.code === 'ATTEMPT_LOCKED') {
          submitted.value = true;
          opts.onSubmitted({ status: 'submitted' });
        } else if (err.code === 'SESSION_REVOKED') handleRevoked('你的账号已在其他设备登录');
        else ui.push(err.message, 'bad');
      } else {
        ui.push(errorMessage(err), 'bad');
      }
    } finally {
      submitting.value = false;
      autoSubmitting.value = false;
    }
  }

  function submitManual() {
    return doSubmit('manual');
  }

  function goQuestion(index: number) {
    currentIndex.value = Math.max(0, Math.min(questions.value.length - 1, index));
    if (pending.size > 0) void flush();
  }

  function isDone(questionId: string) {
    return isAnswered(answers[questionId]?.value);
  }

  onUnmounted(() => {
    stopClocks();
  });

  return {
    bundle,
    loading,
    fatal,
    answers,
    questions,
    question,
    currentIndex,
    saveState,
    lastSavedAt,
    phase,
    remainingSec,
    remainingText,
    timerTone,
    switchCount,
    revoked,
    revokedReason,
    submitting,
    submitted,
    autoSubmitting,
    online,
    overlay,
    lastHiddenMs,
    serverAlerts,
    extensionNotice,
    answeredCount,
    flaggedCount,
    progressPct,
    canSubmit,
    unanswered,
    revision,
    load,
    setAnswer,
    toggleFlag,
    submitManual,
    flush,
    goQuestion,
    isDone,
    dismissOverlay: () => {
      overlay.value = false;
    },
  };
}
