# 在线考试系统（首版 · 单校部署）

按《在线考试系统-需求说明-v0.7》《技术架构说明-v1.4》与 `prototype/` 原型实现的可运行首版。
覆盖学生端、教师端、管理端三条主链路，规则实现包括：开考即快照、服务端时间权威、超时强制交卷、待复核差异阻塞发布、迟到不补时、AI 调用剥离身份信息。

---

## 1. 技术栈与目录

| 层 | 选型 | 说明 |
| --- | --- | --- |
| 前端 | Vue 3 + Vite + Pinia + Vue Router | 响应式 SPA，复用原型的设计令牌与版式 |
| 后端 | Node.js 22 + Fastify 5 + TypeScript | REST API，统一 `{ data, meta.serverNow }` 信封 |
| 数据访问 | `pg` + 原生 SQL | 事务、行锁、`FOR UPDATE SKIP LOCKED` |
| 数据库 | PostgreSQL 16（生产）/ 17（本地与测试） | 约 40 张表，含不可变触发器与部分唯一索引 |
| 缓存/限流 | Redis 7（可选） | 未配置时退化为进程内计数，功能不缺失 |
| 对象存储 | MinIO（S3 兼容）/ 本地卷 | 试卷、导出文件；本地驱动用于开发 |
| 异步任务 | DB `jobs` 表 + Worker | 解析、AI 阅卷、导出、超时扫描 |
| 部署 | Docker Compose + Nginx | `db / redis / minio / api / worker / web` |

```
apps/
  api/                 Fastify API、Worker、迁移、种子数据、测试
    migrations/001_init.sql
    src/{routes,services,http,scripts}
    tests/{unit,integration}
  web/                 Vue 3 SPA（学生端 / 教师端 / 管理端）
packages/shared/       判分、时间窗、AI 载荷与输出校验等纯函数（前后端共用）
deploy/                Dockerfile、Nginx 配置、Windows 一键部署脚本
scripts/               60 人并发验证等运维脚本
docker-compose.yml     标准单校部署（含 MinIO）
docker-compose.lite.yml Windows 单机轻量部署（无 MinIO，本地命名卷）
```

---

## 2. 快速启动

### 2.1 本地开发（无需 Docker）

要求：Node.js ≥ 20、pnpm ≥ 9。首次安装依赖使用 `--no-frozen-lockfile`。

```bash
cd exam-system
pnpm install --no-frozen-lockfile

# 1) 启动内置 PostgreSQL（embedded-postgres，端口 55432，前台运行）
pnpm db:local

# 2) 另开终端：迁移 + 演示数据
pnpm db:migrate
pnpm db:seed

# 3) 启动 API（3000）、解析/阅卷 Worker 与 Web（5173）
pnpm dev
# 或分别启动：pnpm api / pnpm worker / pnpm web
```

打开 `http://localhost:5173`。API 文档入口：`GET http://localhost:3000/api/v1/health/ready`。

> Worker 负责试卷解析、AI 建议分与导出任务，必须与 API 同时运行；开发时 `pnpm dev` 已一并启动。

### 2.1.1 AI 阅卷（Mock / DeepSeek）

默认 `AI_PROVIDER=mock`，本地 Mock 适配器不发起任何网络请求；自动化测试无论本地 `.env` 如何配置都会强制使用 Mock。

接入真实 DeepSeek 时，只在本地 `apps/api/.env`（已被 `.gitignore` 忽略）或部署环境的启动脚本中设置，**不要把 key 写入源码、README、测试、日志或提交产物**：

```bash
# apps/api/.env（本地，不提交）
AI_PROVIDER=deepseek
DEEPSEEK_API_KEY=<your-deepseek-api-key>
DEEPSEEK_BASE_URL=https://api.deepseek.com
DEEPSEEK_MODEL=deepseek-chat
AI_TIMEOUT_MS=30000
AI_MAX_RETRIES=2
AI_RETRY_BASE_MS=600
```

- 使用 OpenAI 兼容的 `POST /chat/completions`，`temperature=0`，`response_format={"type":"json_object"}`。
- 建议分由服务端按命中采分点求和推导；模型不直接写最终分。模型自报分仅用于差异校验。
- 超时、429、5xx、网络错误与解析失败按指数退避重试；重试耗尽、鉴权失败或返回分数/置信度越界时自动转人工，不阻塞阅卷与成绩发布。
- 日志与错误信息会对 key 做脱敏；管理端仅展示 provider / model / modelVersion，不展示密钥。
- 如运行环境通过 HTTP 代理访问外网，请在启动 API/Worker 的进程环境中设置 `NODE_USE_ENV_PROXY=1`（Node 22+），否则 Node 原生 fetch 可能无法使用系统的 `HTTPS_PROXY`。
- 如使用其他 OpenAI 兼容供应商：`AI_PROVIDER=openai-compatible`，并配置 `AI_BASE_URL`、`AI_API_KEY`、`AI_MODEL`；`DEEPSEEK_*` 变量优先级更高。


> 本地开发库配置在 `apps/api/.env`；`pnpm db:local` 需要保持运行。若已有 PostgreSQL，可把 `DATABASE_URL` 指向它并跳过 `db:local`。

### 2.2 Docker Compose

```bash
cd exam-system
cp .env.docker.example .env        # 生产环境请修改密钥与 MinIO 密码
docker compose up -d --build       # db / redis / minio / migrate / api / worker / web
docker compose --profile seed run --rm seed   # 可选：写入演示数据（虚构）
```

入口：

- Web：`http://localhost:8080`
- API：`http://localhost:3000`
- MinIO 控制台：`http://localhost:9001`（默认 `exam / exam-minio-2026`）

说明：

- 首次启动由 `migrate` 一次性任务建表，`api` 在迁移完成后启动。
- 容器内 API 通过 `http://minio:9000` 上传；预签名下载使用 `S3_PUBLIC_ENDPOINT`（默认 `http://localhost:9000`），服务器部署时改成公网地址。
- Nginx 已为 `/api/` 关闭缓冲并放宽读超时，SSE（考场监控）可直接使用。
- 镜像内置 Chromium 与 Noto CJK 字体，用于 PDF 导出。

### 2.3 演示账号（全部虚构）

| 角色 | 账号 | 说明 |
| --- | --- | --- |
| 教师 | `teacher01` / `Exam@2026` | 已授权高二(1)(3)班 |
| 管理员 | `admin` / `Exam@2026` | 学校管理员 |
| 学生（进行中） | 陈知远 / `2024103001` / 口令 `K7M2QP` | 已有作答现场，可验证断线恢复 |
| 学生（进行中） | 周砚 / `2024103006` / 口令 `K7M2QP` | 新考生 |
| 学生（已发布成绩） | 白露 / `2024105001` / 口令 `M4QX7B` | 成绩页含逐题得分与解析 |
| 补考演示 | 姜屿 / `2024105007`（迟到未入场）、黎晚 / `2024105008`（缺考） | 在教师端「线性代数」监控页勾选生成补考 |

教师端默认入口 `http://localhost:5173/teacher/exams`，管理端 `/admin`。

完整的克隆、本机 / 服务器启动、迁移、环境变量、Compose 注意事项与数据备份恢复见 [DEPLOY.md](./DEPLOY.md)。

### 2.4 Windows 单机部署（≤60 人，局域网）

适用于校内一台 Windows 电脑、零云成本的场景：

- 轻量编排：[docker-compose.lite.yml](./docker-compose.lite.yml)，仅 PostgreSQL、Redis、API、Worker、Nginx，无 MinIO；试卷与导出文件使用 Docker 命名卷本地存储。
- 一键脚本：`deploy/windows/start.bat` 自动生成随机密码与密钥、启动服务、等待健康检查并打开浏览器；另提供 `stop.bat`、`backup.bat`、`open-firewall.bat`。
- 安装 Docker Desktop/WSL2、查本机局域网 IP、学生访问地址、开机自启、AP 隔离、备份恢复与考试日检查清单见 [Windows 单机部署与考试日检查清单](./docs/Windows单机部署与考试日检查清单.md)。
- 成绩查询页：`http://<本机IP>/query`，学生在手机浏览器或微信内无需登录，凭姓名、准考证号、6 位考试口令查询已发布成绩；连续 5 次失败锁定 15 分钟，结果按教师可见范围展示（默认仅总分/满分/及格线/是否及格）。
- 60 人并发验证：`node scripts/loadtest-60.mjs --base http://<本机IP> --count 60`。

> 当前开发环境没有 Docker 与 Windows，轻量 Compose 与批处理脚本未在真实 Windows + Docker Desktop 上启动验证；正式考试前必须在目标电脑完整演练首次部署、备份恢复与 60 人并发验证。

---

## 3. 测试

```bash
pnpm test          # 先构建 shared，再跑 shared 单测 + API 单测/集成测试
```

- 测试使用 `embedded-postgres` 独立实例（端口 55433、临时数据目录），不依赖 Docker。
- 覆盖：shared 27 项（判分、时间窗、AI 载荷/注入、合并）+ API 54 项（36 项集成 + 9 项 AI 适配器 + 9 项解析），含迟到限制开关、`late_absent`、独立补考场次、准入/单设备/自动保存/提交窗口/幂等交卷/差异阻塞/成绩可见性/公开成绩查询与撞库锁定/异议/抽查/审计/导出/IDOR，以及首次登录强制改密、站内通知、管理员发布前改分。
- PDF 集成测试需要本机 Chromium（自动探测 `/usr/bin/chromium`、`/opt/google/chrome/chrome` 等，或设置 `CHROMIUM_PATH`），找不到时会跳过 PDF 断言。

前端构建：

```bash
pnpm --filter @exam/web build
```

### 3.1 浏览器 E2E（Playwright）

E2E 通过 `playwright-core` 驱动本机 Chrome，覆盖三条主流程：学生准入 → 答题 → 交卷 → 成绩；教师发布 → 阅卷 → 发布成绩；管理员账号、审计与发布后改分（含改分通知）。

前置：API（3000）、Worker、Web（5173）已启动，且 AI 使用 mock（不发起真实模型请求）。

```bash
pnpm e2e:setup     # 创建独立班级、1 名虚构考生与 2 题试卷（不发布考试）
pnpm test:e2e      # Playwright 跑三条主流程，截图与结果写入 /tmp/exam-e2e
```

- 默认访问 `http://127.0.0.1:5173`，可用 `E2E_BASE_URL` 覆盖；Chrome 路径可通过 `CHROMIUM_PATH` 指定。
- `e2e:setup` 只准备夹具，考试发布、答题、阅卷与改分全部通过浏览器界面完成。
- 每次执行 `e2e:setup` 会新建一套独立夹具，不影响已有演示数据。

---

## 4. 已实现范围

### 4.1 学生端

- 姓名 + 准考证号 + 入场口令准入；连续失败锁定（按准考证号与 IP 双维度）。
- 单设备会话：同一考生新设备登录会撤销旧会话并记录事件；同设备重连不踢出。
- 考前须知（含行为记录与 AI 阅卷告知）与勾选确认，须知版本入库。
- 答题页：PC 左右分栏、移动端上下布局与抽屉题卡；单选/多选/判断/填空/主观题。
- 自动保存：切题/输入停顿 + 20 秒定时；IndexedDB 本地草稿；断线/刷新恢复；服务端按 revision 合并。
- 服务端时间权威：倒计时由 `meta.serverNow` 校准；心跳 20 秒。
- 交卷窗口：前 30 分钟禁交（`min(30, 时长/3)`）、可交段、最后停留段；短场次按 1/3 折算并标记。
- 幂等提交：`Idempotency-Key` + `submissions.attempt_id` 唯一 + 答卷行锁；重复提交返回同一结果。
- 切屏只记录 `page_hidden`（含去重与时间校验），达到阈值提示监考，是否自动交卷按场次策略。
- 超时由服务端扫描强制交卷；迟到入场默认截止为开考后 15 分钟（逐场可开关）：
  - 开启：超时拒绝进入，返回 `LATE_ENTRY_CLOSED`，考生记入 `late_absent` 迟到名单，可安排补考；
  - 关闭：允许迟到入场，但不补时，deadline 仍取场次结束时间，统一收卷。
- 成绩页按可见范围裁剪：逐题得分 / 正确答案 / 解析与采分点开关关闭时，字段不会出现在接口响应中。
- 站内通知中心：考前提醒、成绩发布与更正通知；支持未读计数、单条已读与一键全部已读；仅站内信，不接短信/邮件。
- 公开成绩查询（H5 / 微信）：`/query` 无需登录，凭姓名、准考证号与考试口令查询已发布成绩；默认仅总分/满分/及格线/是否及格，按教师可见范围返回分项、答案与解析；姓名、准考证号、口令任一错误统一提示，按准考证号 + IP 连续失败 5 次锁定 15 分钟，查询审计仅保存 IP 哈希。
- 成绩异议：按题提交、每题限一次、教师处理后展示结论。

### 4.2 教师端

- 试卷上传（docx / 文字型 PDF）、后台解析切题、进度展示；解析失败给出原因。
- 校对页：题干、选项、答案、解析、题分、主观题采分点（合计校验）；草稿保存带版本冲突检测。
- 校验与启用：生成不可变版本与内容哈希；启用后禁止改题；被考试引用后锁定；支持「新建版本」复制草稿。
- 班级与名单：年级/班级、学生列表、xlsx/csv 导入（逐行结果与失败原因）、导入模板下载。
- 考试发布：选择已启用版本、班级、时间、时长、迟到限制开关与截止分钟（默认 15）、口令（自动生成/自定义）、成绩可见范围、风控策略、授权确认；时间冲突需强制确认。
- 考场监控：应考/作答中/已交卷/迟到未入场/缺考/已安排补考概览，考生状态、作答进度、切屏次数、最近保存、截止时间；SSE 实时刷新 + 15 秒轮询兜底。
- 补考（`exam_type=makeup`）：源场次结束后，从迟到/缺考名单勾选生成独立场次；独立时间、口令、名单与成绩，复制源试卷版本快照，不复制答卷；源名单标记「已安排补考」，补考答卷 `entry_type=makeup`。
- 监考操作：延时、强制收卷、重置登录会话、作废答卷；告警确认；口令查看/重置（均写审计）。
- 阅卷：按题队列、采分点勾选、AI 建议分（可配置适配器，默认 mock，失败/注入/非法输出自动转人工）、教师确认、差异复核（维持/调整）。
- 成绩：发布前阻塞检查（待确认、待复核差异、未评分）、整场发布、可见范围调整、分数段/逐题/班级对比分析、XLSX 与 PDF 导出、异议处理。
- 账号安全：新建教职工账号默认标记 `must_change_password`，首次登录只能进入改密页；管理员重置密码后同样强制改密，改密完成前业务接口返回 `PASSWORD_CHANGE_REQUIRED`。

### 4.3 管理端

- 全局看板：考试数、参考人次、缺考率、平均分趋势、行为记录构成、告警、AI 差异率、复核完成度、抽查与容量。
- 组织与班级：年级、班级、学生名单查看、教师班级授权与撤销。
- 账号与角色：教职工创建、密码重置、启用/停用（停用即撤销会话）；学生账号查看。新建账号与重置密码后强制首次改密。
- 成绩改分：选择场次查看答卷与成绩；发布前可直接修改最终分，发布后改分生成新成绩版本（v2、v3…）、通知学生并写入审计，所有改分必须填写原因。
- 审计日志：多条件筛选、前后值展开、哈希链字段（`hashPrev/hashSelf`）；追加写由数据库触发器保证。
- 抽查复核：按比例随机抽样（全部已确认 / 仅差异样本）、样本复核与调整；查看答卷正文需填写原因并二次确认。
- 系统与保留：系统配置 JSON 编辑、口令策略与 AI 参数展示、保留策略（答卷/成绩/行为/审计）、到期数量预览、执行清理（原因 + 二次确认）、清理记录。

### 4.4 规则与数据

- 开考快照：发布时固定 `paper_version_id`、内容哈希、班级与考生名单、策略与可见范围。
- 服务端时间：关键判断使用数据库 `now()`；所有响应携带 `meta.serverNow`。
- 迟到限制：默认开启、截止开考后 15 分钟；关闭时允许迟到但不补时；被拒考生 `late_absent`，可进入补考。
- 补考：独立场次（`exam_type=makeup`），从迟到/缺考名单生成，独立时间、口令、名单、成绩与发布流程。
- 超时收卷：API 与 Worker 双通道扫描，幂等。
- 差异阻塞：任一答卷存在待复核差异或未确认评分时，发布接口返回 `DIFF_REVIEW_PENDING` 与阻塞明细。
- AI 身份剥离：载荷字段白名单 + 运行期身份字段自检 + 提示注入检测；调用记录保留提示词哈希、模型版本、耗时与费用。
- 审计保留：默认 36 个月（3 年），可在管理端调整；审计表受不可变触发器保护，清理需事务内显式放行。
- 成绩调整：发布前直接修改总分；发布后生成新版本（旧版本 `superseded_by`）+ 学生通知 + 审计。

---

## 5. 未完成项与已知差异

### 5.1 与架构文档的实现差异

| 架构建议 | 实际实现 | 原因 |
| --- | --- | --- |
| NestJS | Fastify 5 | 更轻的运行时与更直接的路由/SSE 控制；接口契约与分层保持 |
| Drizzle ORM | 原生 SQL + `pg` | 便于表达行锁、部分索引、触发器与复杂聚合 |
| BullMQ | 数据库 `jobs` 表 + Worker | 减少首版运行依赖；Redis 缺失时任务仍可执行 |
| Element Plus | 自建组件 + 原型设计令牌 | 还原原型的「官方文书」视觉，避免组件库样式覆盖 |

### 5.2 尚未实现 / 未验证

- Docker Compose（含 Windows 单机轻量编排）、MinIO（S3 驱动）与 Nginx 未在本沙箱验证（无 Docker / Windows 环境）；本地开发与测试使用本地存储驱动。
- 真实大模型未联调：`openai-compatible` 适配器已实现，默认 mock；真实 key 下的限流、重试与费用统计未验证。
- 前端未接入 `vue-tsc`，构建仅做 Vite 编译；E2E 覆盖三条主流程，但未做多浏览器与真实移动设备矩阵。
- 题库未做跨试卷沉淀与组卷策略：当前以「试卷 → 不可变版本」为边界，同一道题不跨试卷复用。
- 扫描件/图片型 PDF 不支持；doc 格式不支持；复杂公式与表格解析为纯文本。
- 补考场次在生成时直接发布（文档示例为先建草稿再发布）；时间、口令与迟到策略在生成时一次确认。
- 移动端已做响应式与抽屉题卡，但未在真实手机/平板上做兼容性测试。
- 单实例 SSE：多实例部署需在 `sse.ts` 接入 Redis pub/sub（接口已预留）。
- 短信/邮件通知、身份核验、摄像头监考、离线考试不在首版范围。

---

## 6. 关键接口（节选）

| 方法 | 路径 | 说明 |
| --- | --- | --- |
| GET | `/api/v1/public/exams` | 学生可进入的考试列表 |
| POST | `/api/v1/public/score-query` | 公开成绩查询（姓名 + 准考证号 + 口令，无需登录） |
| POST | `/api/v1/public/exams/:id/admission` | 姓名 + 准考证号 + 口令准入 |
| GET | `/api/v1/student/attempts/:id` | 答卷 bundle（题目、答案、窗口、服务端时间） |
| PATCH | `/api/v1/student/attempts/:id/answers` | 增量保存（revision 合并） |
| POST | `/api/v1/student/attempts/:id/submit` | 幂等交卷 |
| GET | `/api/v1/student/notifications` | 站内通知列表与未读数 |
| POST | `/api/v1/student/notifications/read-all` | 全部标记已读 |
| POST | `/api/v1/staff/auth/change-password` | 首次登录 / 重置后强制改密 |
| POST | `/api/v1/teacher/papers` | 上传并解析试卷 |
| POST | `/api/v1/teacher/papers/:id/enable` | 生成不可变版本 |
| POST | `/api/v1/teacher/exams` | 发布考试（快照 + 口令） |
| GET | `/api/v1/teacher/exams/:id/monitor` | 考场监控（含迟到/缺考名单计数） |
| GET | `/api/v1/teacher/exams/:id/makeup-candidates` | 补考候选名单（源场次结束后） |
| POST | `/api/v1/teacher/exams/:id/makeups` | 生成独立补考场次 |
| POST | `/api/v1/teacher/grading/tasks/:id/confirm` | 确认题目分数 |
| POST | `/api/v1/teacher/exams/:id/results/publish` | 发布成绩（差异阻塞） |
| POST | `/api/v1/admin/exams/:id/results/:attemptId/adjust` | 管理员改分（发布前改总分 / 发布后生成新版本） |
| GET | `/api/v1/admin/audit-logs` | 审计日志 |
| PUT | `/api/v1/admin/retention-policies/:dataType` | 保留策略 |

所有接口统一返回：

```json
{ "data": {}, "meta": { "requestId": "...", "serverNow": "2026-12-15T04:00:00.000Z" } }
```

错误返回：

```json
{ "error": { "code": "DIFF_REVIEW_PENDING", "message": "...", "details": {}, "requestId": "..." } }
```

---

## 7. 安全与运维要点

- 会话：HttpOnly Cookie `exam_sid` + 双提交 CSRF Cookie `exam_csrf`；学生与教职工会话分表。
- 口令：仅存 HMAC 哈希；加密存储用于教师查看，查看与重置均写审计。
- 审计：append-only 触发器 + 每校哈希链；清理时事务内 `set_config('exam.allow_purge','on',true)` 放行。
- 响应头：`nosniff`、`no-referrer`、`DENY`、API `no-store`。
- 限流：准入、保存、导出分别限流；Redis 可选。
- 备份建议：PostgreSQL 每日全量 + WAL；MinIO 版本化；审计日志单独归档（保留策略默认 3 年）。
