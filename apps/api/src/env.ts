import 'dotenv/config';

function str(key: string, fallback = ''): string {
  const v = process.env[key];
  return v === undefined || v === '' ? fallback : v;
}

function int(key: string, fallback: number): number {
  const v = Number(process.env[key]);
  return Number.isFinite(v) ? v : fallback;
}

function bool(key: string, fallback = false): boolean {
  const v = process.env[key];
  if (v === undefined) return fallback;
  return v === '1' || v.toLowerCase() === 'true' || v.toLowerCase() === 'yes';
}

/** 未配置时返回 undefined，用于区分“未设置”与“显式 false” */
function optionalBool(key: string): boolean | undefined {
  const v = process.env[key];
  if (v === undefined || v === '') return undefined;
  return v === '1' || v.toLowerCase() === 'true' || v.toLowerCase() === 'yes';
}

const nodeEnv = str('NODE_ENV', 'development');
const requestedAiProvider = str('AI_PROVIDER', 'mock');
const deepseekKey = str('DEEPSEEK_API_KEY', '');
// 测试环境强制 mock，避免任何自动化测试误连真实供应商
const aiProvider =
  nodeEnv === 'test'
    ? ('mock' as const)
    : requestedAiProvider === 'deepseek' || requestedAiProvider === 'openai-compatible'
      ? (requestedAiProvider as 'deepseek' | 'openai-compatible')
      : deepseekKey
        ? ('deepseek' as const)
        : ('mock' as const);
const aiIsMock = aiProvider === 'mock';
const aiModel = aiIsMock
  ? str('AI_MODEL', 'exam-grader-mock')
  : aiProvider === 'deepseek'
    ? str('DEEPSEEK_MODEL', str('AI_MODEL', 'deepseek-chat'))
    : str('AI_MODEL', '');
const aiBaseUrl = aiIsMock
  ? ''
  : aiProvider === 'deepseek'
    ? str('DEEPSEEK_BASE_URL', str('AI_BASE_URL', 'https://api.deepseek.com'))
    : str('AI_BASE_URL', '');
const aiApiKey = aiIsMock ? '' : deepseekKey || str('AI_API_KEY', '');

export const env = {
  nodeEnv,
  port: int('PORT', 3000),
  host: str('HOST', '0.0.0.0'),
  databaseUrl: str('DATABASE_URL', 'postgres://exam:exam@localhost:5432/exam'),
  redisUrl: str('REDIS_URL', ''),
  sessionSecret: str('SESSION_SECRET', 'dev-session-secret-change-me'),
  /** CSRF Cookie 签名密钥；未单独配置时复用 SESSION_SECRET */
  csrfSecret: str('CSRF_SECRET', str('SESSION_SECRET', 'dev-session-secret-change-me')),
  /** 显式覆盖 Cookie Secure 标记；局域网 HTTP 部署需设为 false */
  cookieSecure: optionalBool('COOKIE_SECURE'),
  appEncryptionKey: str('APP_ENCRYPTION_KEY', 'dev-app-encryption-key-32-bytes!!'),
  publicBaseUrl: str('PUBLIC_BASE_URL', 'http://localhost:3000'),
  trustProxy: bool('TRUST_PROXY', false),
  /** 存储：local 仅开发/演示；s3 用于云对象存储 / MinIO */
  storageDriver: str('STORAGE_DRIVER', 'local') as 'local' | 's3',
  storageLocalDir: str('STORAGE_LOCAL_DIR', './storage'),
  s3: {
    endpoint: str('S3_ENDPOINT', ''),
    /** 浏览器可访问的端点（MinIO 部署在容器内时用于生成预签名下载链接） */
    publicEndpoint: str('S3_PUBLIC_ENDPOINT', ''),
    bucket: str('S3_BUCKET', ''),
    region: str('S3_REGION', ''),
    accessKeyId: str('S3_ACCESS_KEY_ID', ''),
    secretAccessKey: str('S3_SECRET_ACCESS_KEY', ''),
  },
  ai: {
    provider: aiProvider as 'mock' | 'deepseek' | 'openai-compatible',
    baseUrl: aiBaseUrl,
    apiKey: aiApiKey,
    model: aiModel,
    modelVersion: aiIsMock
      ? str('AI_MODEL_VERSION', 'mock-2026-12')
      : str('AI_MODEL_VERSION', 'deepseek-chat'),
    dataPolicyVersion: str('AI_DATA_POLICY_VERSION', 'ai-notice-v0.6'),
    concurrency: int('AI_CONCURRENCY', 4),
    timeoutMs: int('AI_TIMEOUT_MS', 30000),
    maxRetries: int('AI_MAX_RETRIES', 2),
    retryBaseMs: int('AI_RETRY_BASE_MS', 600),
  },
  examTimezone: str('EXAM_TIMEZONE', 'Asia/Shanghai'),
  /** 启动时自动执行迁移（开发/演示便利；生产建议由独立迁移任务执行） */
  autoMigrate: bool('AUTO_MIGRATE', true),
  /** 超时提交宽限期（秒），仅用于最后一束答案，不作为可编辑窗口 */
  submitGraceSeconds: int('SUBMIT_GRACE_SECONDS', 20),
  /** 本机无 Worker 进程时可让 API 内联执行任务（演示用） */
  workerInline: bool('WORKER_INLINE', false),
  chromiumPath: str('CHROMIUM_PATH', ''),
  exportDir: str('EXPORT_DIR', './storage/exports'),
  /** 限流参数（应用层按准考证号/会话精细限流） */
  rateLimit: {
    admissionPerMinute: int('ADMISSION_RATE_LIMIT_PER_TICKET', 10),
    savePerMinute: int('SAVE_RATE_LIMIT_PER_ATTEMPT', 240),
    exportPerHour: int('EXPORT_RATE_LIMIT_PER_USER', 30),
  },
  /** 演示与测试可关闭截止扫描，避免与手工断言互相干扰 */
  deadlineScan: bool('DEADLINE_SCAN', true),
  deadlineScanIntervalMs: int('DEADLINE_SCAN_INTERVAL_MS', 5000),
  seedDemo: bool('SEED_DEMO', true),
};

export const isProd = env.nodeEnv === 'production';
