import type { QuestionType } from './scoring.js';

export const ROLES = ['student', 'teacher', 'school_admin', 'super_admin'] as const;
export type Role = (typeof ROLES)[number];

export const QUESTION_TYPES: Array<{ value: QuestionType; label: string }> = [
  { value: 'single', label: '单选题' },
  { value: 'multiple', label: '多选题' },
  { value: 'judge', label: '判断题' },
  { value: 'fill', label: '填空题' },
  { value: 'analysis', label: '分析题' },
  { value: 'comprehensive', label: '综合题' },
  { value: 'program', label: '程序设计题' },
];

export const TYPE_LABEL: Record<string, string> = Object.fromEntries(
  QUESTION_TYPES.map((t) => [t.value, t.label]),
);

export const DEFAULT_RESULT_VISIBILITY = {
  showQuestionScores: false,
  showCorrectAnswers: false,
  showAnalysis: false,
};

export const NOTICE_VERSION = 'v0.6';
export const AI_NOTICE_VERSION = 'ai-notice-v0.6';

export const DEFAULT_POLICY = {
  autoSubmit: false,
  switchThreshold: 3,
  diffThreshold: 0.2,
  adminSampleRatio: 0.1,
  lateEntryLimitEnabled: true,
  lateEntryLimitMin: 15,
  autosaveIntervalSec: 20,
  fullscreenRequired: false,
  allowMobile: true,
  lateEntryTimePolicy: 'common_end' as const,
};

/** 文档默认值：迟到入场截止 15 分钟（逐场可开关）、审计日志保留 3 年 */
export const DEFAULT_LATE_ENTRY_MIN = 15;
export const DEFAULT_AUDIT_RETENTION_YEARS = 3;

export const BEHAVIOR_EVENT_TYPES = ['page_hidden'] as const;

export function passScoreOf(fullScore: number): number {
  return Math.round(fullScore * 0.6 * 100) / 100;
}

/** 及格线：总分 ≥ 满分 × 60% */
export function isPassed(total: number, fullScore: number): boolean {
  return total >= passScoreOf(fullScore);
}

export const SUBMIT_TYPE_LABEL: Record<string, string> = {
  manual: '手动交卷',
  auto: '超时强制交卷',
  forced: '教师强制收卷',
};

export const ATTEMPT_STATUS_LABEL: Record<string, string> = {
  in_progress: '作答中',
  submitted: '已交卷',
  auto_submitted: '超时交卷',
  forced_submitted: '教师强制',
  voided: '已作废',
};

/** 交卷后状态集合 */
export const SUBMITTED_STATUSES = ['submitted', 'auto_submitted', 'forced_submitted'] as const;

export function isSubmittedStatus(status: string): boolean {
  return (SUBMITTED_STATUSES as readonly string[]).includes(status);
}

export const ERROR_CODES = {
  ADMISSION_MISMATCH: 'ADMISSION_MISMATCH',
  ADMISSION_LOCKED: 'ADMISSION_LOCKED',
  EXAM_NOT_STARTED: 'EXAM_NOT_STARTED',
  EXAM_ENDED: 'EXAM_ENDED',
  LATE_ENTRY_CLOSED: 'LATE_ENTRY_CLOSED',
  SOURCE_EXAM_NOT_ENDED: 'SOURCE_EXAM_NOT_ENDED',
  NO_MAKEUP_CANDIDATES: 'NO_MAKEUP_CANDIDATES',
  MAKEUP_ALREADY_EXISTS: 'MAKEUP_ALREADY_EXISTS',
  ALREADY_SUBMITTED: 'ALREADY_SUBMITTED',
  SESSION_REVOKED: 'SESSION_REVOKED',
  ATTEMPT_LOCKED: 'ATTEMPT_LOCKED',
  DEADLINE_PASSED: 'DEADLINE_PASSED',
  SUBMIT_WINDOW_LOCKED: 'SUBMIT_WINDOW_LOCKED',
  IDEMPOTENCY_CONFLICT: 'IDEMPOTENCY_CONFLICT',
  VERSION_CONFLICT: 'VERSION_CONFLICT',
  PAPER_INVALID: 'PAPER_INVALID',
  EXAM_TIME_CONFLICT: 'EXAM_TIME_CONFLICT',
  ATTEMPT_VOIDED: 'ATTEMPT_VOIDED',
  AUTH_NOT_CONFIRMED: 'AUTH_NOT_CONFIRMED',
  DIFF_REVIEW_PENDING: 'DIFF_REVIEW_PENDING',
  RESULT_NOT_PUBLISHED: 'RESULT_NOT_PUBLISHED',
  RESULT_PURGED: 'RESULT_PURGED',
  RETENTION_PENDING: 'RETENTION_PENDING',
  SAMPLE_ALREADY_COMPLETED: 'SAMPLE_ALREADY_COMPLETED',
  FORBIDDEN: 'FORBIDDEN',
  UNAUTHORIZED: 'UNAUTHORIZED',
  RATE_LIMITED: 'RATE_LIMITED',
  AI_OUTPUT_INVALID: 'AI_OUTPUT_INVALID',
  EXPORT_FAILED: 'EXPORT_FAILED',
  NOT_FOUND: 'NOT_FOUND',
  VALIDATION_FAILED: 'VALIDATION_FAILED',
  INTERNAL_ERROR: 'INTERNAL_ERROR',
} as const;

export const PERFORMANCE_TARGETS = {
  answerSheetLoadMs: 2000,
  saveP95Ms: 300,
  submitP95Ms: 800,
  questionSwitchMs: 300,
  monitorRefreshMs: 10000,
};
