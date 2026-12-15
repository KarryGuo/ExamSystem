# 部署指南（DEPLOY）

本文件覆盖从克隆仓库到本机 / 服务器启动、数据库迁移、环境变量、Docker Compose 注意事项，以及数据备份与恢复。
需求与架构约束见 `docs/`，功能范围与已知差异见 `README.md` 第 4、5 节。

---

## 1. 环境要求

| 组件 | 版本 / 说明 |
| --- | --- |
| Node.js | ≥ 20（推荐 22，与镜像一致） |
| pnpm | ≥ 9（`corepack enable` 后使用） |
| PostgreSQL | 本机 Docker / 外部实例用 16+；本地嵌入式实例为 17 |
| Redis | 可选。未配置时限流退化为进程内计数；单实例 SSE 不依赖 Redis |
| Chromium | 可选，仅 PDF 导出需要（答题卡 / 分析报告）；未安装时 PDF 导出报错，其余功能不受影响 |
| Docker | 仅 Compose 部署需要（需支持 compose v2） |
| 系统时区 | 建议 `Asia/Shanghai`，考试时间与展示均按服务端时间 |

---

## 2. 获取代码

```bash
git clone git@github.com:KarryGuo/ExamSystem.git
cd ExamSystem
```

> 仓库默认分支为 `main`。部署密钥仅用于推送，服务器拉取代码请使用只读部署密钥或 HTTPS + PAT。

---

## 3. 本机启动（开发 / 演示）

### 3.1 安装依赖

```bash
corepack enable
pnpm install --no-frozen-lockfile
```

### 3.2 配置环境变量

```bash
cp apps/api/.env.example apps/api/.env
```

开发默认值即可启动（`DATABASE_URL=postgres://exam:exam@localhost:55432/exam`、`AI_PROVIDER=mock`、`STORAGE_DRIVER=local`）。
API 使用 `dotenv` 读取**启动进程工作目录**下的 `.env`，因此用 `pnpm --filter @exam/api ...` 启动时会读取 `apps/api/.env`。

### 3.3 启动数据库（二选一）

**A. 内置 PostgreSQL（无需 Docker）**

```bash
pnpm db:local
# 前台运行，监听 127.0.0.1:55432；Ctrl+C 停止
```

**B. 外部 / Docker PostgreSQL**

```bash
docker run -d --name exam-pg \
  -e POSTGRES_USER=exam -e POSTGRES_PASSWORD=exam -e POSTGRES_DB=exam \
  -p 55432:5432 postgres:16-alpine
```

并把 `apps/api/.env` 的 `DATABASE_URL` 指向该实例。

### 3.4 迁移与演示数据

```bash
pnpm db:migrate   # 按序执行 apps/api/migrations/*.sql，已应用的记录在 schema_migrations
pnpm db:seed      # 写入演示学校、账号、试卷、场次与答卷（全部虚构）
```

`db:seed` 会先执行一次迁移，可重复执行；重复执行会重置演示数据。**不要在生产库执行 `db:seed`。**

演示账号见 `README.md` 2.3 节。

### 3.5 启动服务

```bash
pnpm dev
# 等价于并行启动：API(3000)、Worker、Web(5173)
```

也可分开启动：

```bash
pnpm api      # Fastify API  http://localhost:3000
pnpm worker   # 解析 / AI 建议分 / 导出 / 超时扫描任务
pnpm web      # Vite 开发服务器 http://localhost:5173
```

Worker 必须与 API 同时运行，否则试卷解析、AI 建议分、导出与超时收卷不会推进。

### 3.6 验证

```bash
curl http://localhost:3000/api/v1/health/live    # 存活
curl http://localhost:3000/api/v1/health/ready   # 数据库就绪
```

浏览器打开 `http://localhost:5173`；教师端 `/teacher/exams`，管理端 `/admin`。

---

## 4. 服务器部署（不使用 Docker）

以下以 `/opt/exam-system`、`exam` 系统用户、Nginx 为例。

### 4.1 构建

```bash
cd /opt/exam-system
corepack enable
pnpm install --no-frozen-lockfile
pnpm build
# 产物：apps/api/dist（API/Worker/迁移/种子）、apps/web/dist（静态站点）
```

### 4.2 生产环境变量

在 `apps/api/.env.production` 中配置（示例，所有密钥替换为随机值）：

```bash
NODE_ENV=production
PORT=3000
HOST=127.0.0.1
PUBLIC_BASE_URL=https://exam.example.edu.cn
TRUST_PROXY=true
AUTO_MIGRATE=false
DEADLINE_SCAN=true
DATABASE_URL=postgres://exam:<password>@127.0.0.1:5432/exam
REDIS_URL=redis://127.0.0.1:6379
SESSION_SECRET=<至少 32 字符随机串>
APP_ENCRYPTION_KEY=<32 字节随机串>
STORAGE_DRIVER=s3
S3_ENDPOINT=http://127.0.0.1:9000
S3_PUBLIC_ENDPOINT=https://files.example.edu.cn
S3_BUCKET=exam-files
S3_REGION=us-east-1
S3_ACCESS_KEY_ID=<minio 或云存储 ak>
S3_SECRET_ACCESS_KEY=<minio 或云存储 sk>
AI_PROVIDER=mock
CHROMIUM_PATH=/usr/bin/chromium
```

- `AI_PROVIDER=deepseek` / `openai-compatible` 时补充对应 key 与模型，**密钥只放环境变量或受控 env 文件，不提交仓库**。
- `SESSION_SECRET` 变更会使所有登录会话失效；`APP_ENCRYPTION_KEY` 用于敏感字段加密，**上线后不可随意更换**，否则历史数据无法解密。
- `PUBLIC_BASE_URL` 与 `TRUST_PROXY` 影响 Cookie、跨域与回调地址，反向代理后必须设置。
- `AUTO_MIGRATE=false` 时需显式执行迁移（见第 6 节）；开发可设 `true`。

### 4.3 迁移（每次发布前）

```bash
cd /opt/exam-system/apps/api
node --env-file=.env.production dist/scripts/migrate.js
```

迁移幂等：已执行的版本记录在 `schema_migrations`，重复执行输出「数据库已是最新」。

### 4.4 systemd 单元示例

`/etc/systemd/system/exam-api.service`：

```ini
[Unit]
Description=Exam System API
After=network.target postgresql.service

[Service]
Type=simple
User=exam
WorkingDirectory=/opt/exam-system/apps/api
EnvironmentFile=/opt/exam-system/apps/api/.env.production
ExecStart=/usr/bin/node dist/index.js
Restart=always
RestartSec=3

[Install]
WantedBy=multi-user.target
```

`/etc/systemd/system/exam-worker.service`：

```ini
[Unit]
Description=Exam System Worker
After=network.target postgresql.service

[Service]
Type=simple
User=exam
WorkingDirectory=/opt/exam-system/apps/api
EnvironmentFile=/opt/exam-system/apps/api/.env.production
ExecStart=/usr/bin/node dist/worker.js
Restart=always
RestartSec=3

[Install]
WantedBy=multi-user.target
```

```bash
systemctl daemon-reload
systemctl enable --now exam-api exam-worker
```

### 4.5 Nginx

以仓库内 `deploy/nginx.conf` 为基础，去掉容器内的 `proxy_pass http://api:3000`，改为本机 API：

```nginx
server {
  listen 80;
  server_name exam.example.edu.cn;
  root /opt/exam-system/apps/web/dist;
  index index.html;
  client_max_body_size 25m;

  location /api/ {
    proxy_pass http://127.0.0.1:3000;
    proxy_http_version 1.1;
    proxy_set_header Host $host;
    proxy_set_header X-Real-IP $remote_addr;
    proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;
    proxy_set_header X-Forwarded-Proto $scheme;
    # 考场监控 SSE 必须关闭缓冲
    proxy_buffering off;
    proxy_cache off;
    proxy_read_timeout 3600s;
    proxy_send_timeout 3600s;
  }

  location /assets/ {
    expires 30d;
    add_header Cache-Control "public, immutable";
    try_files $uri =404;
  }

  location / {
    try_files $uri $uri/ /index.html;
    add_header Cache-Control "no-cache";
  }
}
```

HTTPS 在 Nginx 或上层负载均衡终止；启用后把 `PUBLIC_BASE_URL` 改为 `https://` 地址。

---

## 5. Docker Compose 部署

### 5.1 首次启动

```bash
cp .env.docker.example .env
# 修改 .env：SESSION_SECRET、APP_ENCRYPTION_KEY、POSTGRES_PASSWORD、
#           MINIO_ROOT_PASSWORD、PUBLIC_BASE_URL、S3_PUBLIC_ENDPOINT、AI_* 等
docker compose up -d --build

# 首次需要演示数据时执行（会执行迁移 + 种子）
docker compose --profile seed run --rm seed
```

入口：

- Web（Nginx）：`http://<host>:8080`
- API：`http://<host>:3000`（Compose 内已由 Nginx 代理 `/api/`）
- MinIO S3：`http://<host>:9000`，控制台 `http://<host>:9001`

### 5.2 Compose 注意事项

1. **迁移是一次性服务**：`migrate` 容器以 `restart: "no"` 运行，`api` 通过 `service_completed_successfully` 等待迁移完成；升级镜像后 `docker compose up -d` 会自动重跑迁移。
2. **种子只在 `seed` profile**：`docker compose --profile seed run --rm seed`，不要在正式库执行。
3. **Worker 必须常驻**：`worker` 服务依赖 API 健康后启动；只启 `api` 会导致解析、AI、导出、超时收卷停摆。
4. **SSE 代理**：`deploy/nginx.conf` 已对 `/api/` 关闭 `proxy_buffering`；若在外部再加一层 Nginx / 网关，同样需要关闭缓冲并放宽读超时，否则考场监控不会实时刷新。
5. **对象存储地址**：容器内 `S3_ENDPOINT=http://minio:9000` 用于 API 读写；浏览器下载预签名 URL 使用 `S3_PUBLIC_ENDPOINT`，服务器部署必须改成浏览器可达的公网 / 内网地址，不能留 `localhost`。
6. **PDF 导出**：API 镜像内置 Chromium 与中文字体，`CHROMIUM_PATH=/usr/bin/chromium`；若换成精简镜像需自行安装，否则答题卡 / 分析报告 PDF 导出失败。
7. **时区**：数据库容器设置 `TZ=Asia/Shanghai`；宿主与容器时间需同步（NTP），考试时间以数据库 `now()` 为准。
8. **资源**：`db`、`minio`、`api`、`worker`、`web` 共 5 个常驻容器；并发考试前按 `README.md` 容量数据预留 CPU / 内存 / 磁盘。
9. **多实例扩展**：当前 SSE 为单实例。若横向扩展 API，需要先在 `sse.ts` 接入 Redis pub/sub，并保证会话与限流走 Redis。
10. **升级**：`git pull && docker compose up -d --build`；升级前先做第 8 节备份。回滚时切回上一提交并重建镜像，数据库迁移需自行评估是否向后兼容（当前迁移均为向前追加）。

---

## 6. 数据库迁移

- 迁移文件：`apps/api/migrations/*.sql`，按文件名排序执行。
- 已执行版本：`schema_migrations` 表；重复执行安全。
- 本机：`pnpm db:migrate`
- 非 Docker 服务器：`node --env-file=.env.production dist/scripts/migrate.js`（工作目录 `apps/api`）
- Compose：`docker compose run --rm migrate`（或随 `up` 自动执行）
- 迁移前请备份；迁移脚本在事务中执行，失败会回滚当前文件。

---

## 7. 环境变量一览

完整示例见 `apps/api/.env.example`（本机）与 `.env.docker.example`（Compose）。

| 变量 | 必填 | 说明 |
| --- | --- | --- |
| `NODE_ENV` | 是 | 生产为 `production`；测试环境会强制 AI 使用 mock |
| `PORT` / `HOST` | 否 | API 监听，默认 `3000` / `0.0.0.0` |
| `PUBLIC_BASE_URL` | 生产必填 | 对外访问地址，影响 Cookie / 链接生成 |
| `TRUST_PROXY` | 反代时必填 | 置 `true` 以读取 `X-Forwarded-*` |
| `DATABASE_URL` | 是 | PostgreSQL 连接串 |
| `REDIS_URL` | 否 | 限流 / 缓存；缺失时退化进程内实现 |
| `SESSION_SECRET` | 是 | 会话签名密钥，≥ 32 字符，生产必须替换 |
| `CSRF_SECRET` | 否 | CSRF Cookie 签名密钥；留空时复用 `SESSION_SECRET` |
| `COOKIE_SECURE` | 否 | 显式覆盖 Cookie Secure；局域网 HTTP 部署设为 `false`，HTTPS 留空 |
| `APP_ENCRYPTION_KEY` | 是 | 敏感字段加密密钥，上线后保持稳定 |
| `AUTO_MIGRATE` | 否 | 启动时自动迁移；生产建议 `false` |
| `DEADLINE_SCAN` | 否 | 是否启用超时收卷扫描，生产 `true` |
| `STORAGE_DRIVER` | 否 | `local`（本机开发）或 `s3`（MinIO / 云存储） |
| `STORAGE_LOCAL_DIR` | local 时 | 本地上传目录，默认 `./storage` |
| `S3_ENDPOINT` / `S3_PUBLIC_ENDPOINT` | s3 时 | 服务端访问地址 / 浏览器预签名地址 |
| `S3_BUCKET` / `S3_REGION` / `S3_ACCESS_KEY_ID` / `S3_SECRET_ACCESS_KEY` | s3 时 | 对象存储配置 |
| `AI_PROVIDER` | 否 | `mock`（默认）/ `deepseek` / `openai-compatible` |
| `DEEPSEEK_API_KEY` / `DEEPSEEK_BASE_URL` / `DEEPSEEK_MODEL` | 按需 | DeepSeek 接入 |
| `AI_BASE_URL` / `AI_API_KEY` / `AI_MODEL` / `AI_MODEL_VERSION` | 按需 | 其他 OpenAI 兼容供应商 |
| `AI_TIMEOUT_MS` / `AI_MAX_RETRIES` / `AI_RETRY_BASE_MS` | 否 | 超时、重试次数与退避基数 |
| `AI_DATA_POLICY_VERSION` | 否 | AI 告知版本，写入考生须知快照 |
| `CHROMIUM_PATH` | PDF 导出时 | Chromium 可执行文件路径 |

---

## 8. 数据备份与恢复

需要备份两类数据：**PostgreSQL**（业务数据）与**对象存储**（试卷、导出文件、附件）。

### 8.1 备份

**PostgreSQL（本机 / 非 Docker）**

```bash
pg_dump -Fc -h 127.0.0.1 -U exam -d exam -f /backup/exam-$(date +%F-%H%M).dump
```

**PostgreSQL（Compose）**

```bash
docker compose exec -T db pg_dump -Fc -U exam -d exam > /backup/exam-$(date +%F-%H%M).dump
```

**对象存储（MinIO）**

```bash
mc alias set exam http://127.0.0.1:9000 exam <MINIO_ROOT_PASSWORD>
mc mirror --overwrite exam/exam-files /backup/exam-files
```

**本地存储驱动**

```bash
tar czf /backup/exam-storage-$(date +%F).tar.gz -C /opt/exam-system/apps/api storage
```

建议在低峰期执行；若要求严格一致，先停止 API/Worker 写入（`systemctl stop exam-api exam-worker` 或 `docker compose stop api worker`），备份完成后恢复。

### 8.2 恢复

1. 停止写入：API 与 Worker。
2. 恢复数据库（目标库为空或确认可覆盖）：

```bash
# 非 Docker
pg_restore --clean --if-exists -h 127.0.0.1 -U exam -d exam /backup/exam-2026-12-15-0200.dump

# Compose
cat /backup/exam-2026-12-15-0200.dump | docker compose exec -T db pg_restore --clean --if-exists -U exam -d exam
```

3. 恢复对象存储：

```bash
mc mirror --overwrite /backup/exam-files exam/exam-files
```

本地存储驱动解压回 `apps/api/storage`。

4. 执行一次迁移（确认结构版本）：

```bash
pnpm db:migrate
# 或 docker compose run --rm migrate
```

5. 启动 API / Worker，检查 `health/ready`、登录、成绩页与文件下载。

### 8.3 演练建议

- 每月至少一次「备份 → 空环境恢复 → 抽查答卷与导出文件」。
- 备份文件与恢复脚本分开存放；备份含考生姓名等个人信息，需按学校数据保留策略限期销毁。
- 审计日志依赖数据库不可变触发器，恢复后仍受保护；不要在恢复后手工改写审计表。

---

## 9. 常见问题

| 现象 | 排查 |
| --- | --- |
| `health/ready` 失败 | 检查 `DATABASE_URL`、数据库端口与 `schema_migrations` 是否已迁移 |
| 登录后立刻掉线 | 反向代理未设置 `TRUST_PROXY` / `X-Forwarded-Proto`，或 `SESSION_SECRET` 每次启动变化 |
| 考场监控不实时 | 代理层缓冲未关闭（`proxy_buffering off`）或 Worker/API SSE 被网关超时切断 |
| 上传试卷后一直解析中 | Worker 未启动，或 `jobs` 表堆积；查看 worker 日志 |
| PDF 导出失败 | 未安装 Chromium / 字体，或 `CHROMIUM_PATH` 不正确 |
| 文件下载 403 / 地址不可达 | `S3_PUBLIC_ENDPOINT` 仍是容器内或 `localhost` 地址 |
| 首次登录被要求改密 | 预期行为：新建账号与管理员重置密码后必须先修改密码 |

---

## 10. 验证清单（上线前）

```bash
pnpm test          # shared 27 项 + API 54 项
pnpm build         # shared / api / web 全量构建
pnpm e2e:setup && pnpm test:e2e   # 需先启动 API、Worker、Web
```

E2E 覆盖：学生准入 → 答题 → 交卷 → 成绩；教师发布 → 阅卷 → 发布成绩；管理员账号、审计与发布后改分（含改分通知）。
