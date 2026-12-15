import { defineStore } from 'pinia';
import { ref } from 'vue';

export interface StudentCandidate {
  rosterId: string;
  name: string;
  ticketNo: string;
}

export interface StudentExamInfo {
  id: string;
  title: string;
  subject: string;
  durationMin: number;
  fullScore: number;
  startAt: string;
  endAt: string;
  lateEntryLimitEnabled?: boolean;
  lateEntryLimitMin?: number;
}

const STORAGE_KEY = 'exam.student.context';

interface StoredContext {
  examId: string;
  candidate: StudentCandidate;
  exam: StudentExamInfo;
  attemptId: string | null;
  policy?: { autoSubmit: boolean; switchThreshold: number };
}

export const useStudentStore = defineStore('student', () => {
  const candidate = ref<StudentCandidate | null>(null);
  const exam = ref<StudentExamInfo | null>(null);
  const examId = ref('');
  const attemptId = ref<string | null>(null);
  const policy = ref<{ autoSubmit: boolean; switchThreshold: number } | null>(null);

  function persist() {
    if (!examId.value || !candidate.value || !exam.value) return;
    const ctx: StoredContext = {
      examId: examId.value,
      candidate: candidate.value,
      exam: exam.value,
      attemptId: attemptId.value,
      policy: policy.value ?? undefined,
    };
    sessionStorage.setItem(STORAGE_KEY, JSON.stringify(ctx));
  }

  function restore(): boolean {
    try {
      const raw = sessionStorage.getItem(STORAGE_KEY);
      if (!raw) return false;
      const ctx = JSON.parse(raw) as StoredContext;
      examId.value = ctx.examId;
      candidate.value = ctx.candidate;
      exam.value = ctx.exam;
      attemptId.value = ctx.attemptId;
      policy.value = ctx.policy ?? null;
      return true;
    } catch {
      return false;
    }
  }

  function setContext(opts: {
    examId: string;
    candidate: StudentCandidate;
    exam: StudentExamInfo;
    attemptId?: string | null;
    policy?: { autoSubmit: boolean; switchThreshold: number };
  }) {
    examId.value = opts.examId;
    candidate.value = opts.candidate;
    exam.value = opts.exam;
    attemptId.value = opts.attemptId ?? null;
    policy.value = opts.policy ?? null;
    persist();
  }

  function setAttempt(id: string | null) {
    attemptId.value = id;
    persist();
  }

  function clear() {
    candidate.value = null;
    exam.value = null;
    examId.value = '';
    attemptId.value = null;
    policy.value = null;
    sessionStorage.removeItem(STORAGE_KEY);
  }

  return { candidate, exam, examId, attemptId, policy, setContext, setAttempt, restore, clear };
});
