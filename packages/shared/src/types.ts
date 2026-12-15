export interface QuestionOption {
  key: string;
  text: string;
}

export interface QuestionPublic {
  id: string;
  no: number;
  type: string;
  stem: string;
  options: QuestionOption[];
  score: number;
  blanks: number;
  files: Array<{ url: string; name?: string }>;
}

export interface AttemptState {
  id: string;
  status: string;
  startedAt: string;
  deadlineAt: string;
  revision: number;
  switchCount: number;
  extendedSeconds: number;
}

export interface ResultVisibility {
  showQuestionScores: boolean;
  showCorrectAnswers: boolean;
  showAnalysis: boolean;
}

export interface ExamWindows {
  submitLockedUntil: string;
  submitAllowedUntil: string;
  stayRequiredFrom: string;
  forceSubmitAt: string;
  scaled: boolean;
}

export interface ApiMeta {
  requestId: string;
  serverNow: string;
  nextCursor?: string | null;
}

export interface ApiEnvelope<T> {
  data: T;
  meta: ApiMeta;
}

export interface ApiErrorBody {
  error: {
    code: string;
    message: string;
    requestId: string;
    details?: Record<string, unknown>;
  };
}

/** 学生答题页一次加载所需的完整现场 */
export interface AttemptBundle {
  attempt: AttemptState;
  exam: {
    id: string;
    title: string;
    subject: string;
    durationMin: number;
    fullScore: number;
    startAt: string;
    endAt: string;
    status: string;
  };
  candidate: { rosterId: string; name: string; ticketNo: string };
  policy: {
    autoSubmit: boolean;
    switchThreshold: number;
    resultVisibility: ResultVisibility;
  };
  windows: ExamWindows;
  questions: QuestionPublic[];
  answers: Array<{
    questionId: string;
    value: unknown;
    flag: boolean;
    clientSeq: number;
    clientUpdatedAt: string | null;
    revision: number;
  }>;
}
