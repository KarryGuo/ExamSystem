# Windows 单机部署与考试日检查清单

适用于校内一台 Windows 电脑、60 人以内同时在线、局域网 HTTP 访问、零云成本的部署方式。
配套文件：`docker-compose.lite.yml`、`deploy/windows/`、`scripts/loadtest-60.mjs`。

> **验证状态说明**
>
> 当前开发环境没有 Docker，也没有 Windows，因此以下内容**未在真实 Windows + Docker Desktop 环境中启动验证**：
> - `docker-compose.lite.yml` 仅完成 YAML 解析与字段检查；
> - 四个 `.bat` 与 `init-env.ps1` 未在 cmd.exe 中实际执行；
> - 防火墙、WSL2、开机自启、AP 隔离等系统行为需在目标电脑上演练。
>
> 已完成的验证：项目全量测试与构建通过；`scripts/loadtest-60.mjs` 已在开发环境（Linux + 本机 PostgreSQL）完成 60 人四阶段并发试跑并通过。
> **正式考试前必须在实际 Windows 电脑上完整走一遍首次部署、备份恢复与 60 人并发验证。**

---

## 1. 方案与容量

轻量 Compose 只启动 5 个常驻容器：

| 容器 | 作用 | 数据 |
| --- | --- | --- |
| `db` | PostgreSQL 16 | 命名卷 `exam-system-lite_pgdata` |
| `redis` | 限流与缓存（可选依赖） | 命名卷 `exam-system-lite_redisdata` |
| `api` | Fastify API | 存储卷 `exam-system-lite_storage` |
| `worker` | 解析、AI 建议分、导出、超时收卷 | 存储卷 `exam-system-lite_storage` |
| `web` | Nginx 托管前端并代理 `/api/` | 无 |

- 不包含 MinIO：试卷与导出文件使用本地存储驱动，挂在 Docker 命名卷上，避免 Windows 盘符与中文路径挂载问题。
- 不包含外部 AI：`AI_PROVIDER=mock`，不发起任何云请求，不产生费用。
- 学生访问入口为 Nginx 的 80 端口，API 不单独暴露到宿主机。

建议硬件（60 人）：

| 项目 | 建议 |
| --- | --- |
| CPU | 8 核及以上 |
| 内存 | 16 GB（Docker Desktop 分配 8 GB） |
| 磁盘 | SSD，至少 100 GB 可用 |
| 网络 | 有线千兆优先；服务器使用静态 IP 或 DHCP 保留 |
| 电源 | 关闭睡眠/休眠，考试期间接通电源 |

---

## 2. 安装 Docker Desktop 与 WSL2

1. 确认 Windows 10/11 64 位，BIOS 已开启虚拟化（VT-x / AMD-V）。
2. 以管理员身份打开 PowerShell，安装 WSL2 并重启：

   ```powershell
   wsl --install
   wsl --update
   wsl --status
   ```

3. 安装 Docker Desktop for Windows，安装时勾选 **Use WSL 2 instead of Hyper-V**。
4. 启动 Docker Desktop，进入 **Settings → Resources**：
   - WSL Integration 启用默认发行版；
   - CPU 建议 4~6 核，内存 8 GB，磁盘镜像按需；
   - **General** 勾选 “Start Docker Desktop when you sign in”。
5. 验证：

   ```powershell
   docker version
   docker compose version
   docker info
   ```

   `docker info` 能返回 Server 信息即表示 Docker 引擎已就绪。

常见问题：

- 提示 WSL2 内核版本过旧：执行 `wsl --update`；
- 与 Hyper-V、VMware、VirtualBox 冲突：关闭冲突的虚拟化软件，或调整 Docker 后端；
- 公司安全软件拦截：将 Docker Desktop 与 `com.docker.backend` 加入白名单。

---

## 3. 首次部署

1. 解压分发包到**不含中文和空格**的目录，例如 `D:\exam-system`。
2. 双击 `deploy\windows\open-firewall.bat`，按提示允许管理员权限，放行 TCP 80。
3. 双击 `deploy\windows\start.bat`。首次运行会：
   - 检查 Docker Desktop 是否运行；
   - 自动生成 `.env`：随机数据库密码、`SESSION_SECRET`、`CSRF_SECRET`、`APP_ENCRYPTION_KEY`；
   - 探测本机局域网 IP 并写入 `PUBLIC_BASE_URL`；
   - 构建并启动 5 个容器；
   - 首次建库时写入演示数据（教师、管理员、学生、试卷与场次，全部虚构）；
   - 等待 `/api/v1/health/ready` 返回 200 后打开 `http://localhost`。
4. 首次构建通常需要 5~15 分钟（取决于网络与磁盘），请在考试日前提前完成。
5. 演示账号：

   | 角色 | 账号 | 密码 |
   | --- | --- | --- |
   | 教师 | `teacher01` | `Exam@2026` |
   | 管理员 | `admin` | `Exam@2026` |

   首次登录会要求修改密码；正式使用前请修改并妥善保管。

> `.env` 含数据库密码与密钥，已在 `.gitignore` 中排除。请勿提交、外发或截图；`backup.bat` 会把副本保存为 `env.backup`。

---

## 4. 查本机 IP 与学生访问地址

### 4.1 查看 IP

方法一：命令提示符执行：

```bat
ipconfig
```

找到当前上网网卡的 **IPv4 地址**，例如 `192.168.1.20`。不要使用 `127.0.0.1`、`169.254.*` 或 WSL/Hyper-V 的 `vEthernet` 地址。

方法二：PowerShell：

```powershell
Get-NetIPAddress -AddressFamily IPv4 |
  Where-Object { $_.IPAddress -match '^(192\.168\.|10\.|172\.(1[6-9]|2[0-9]|3[01])\.)' } |
  Select-Object IPAddress, InterfaceAlias
```

`start.bat` 会把探测到的地址打印为“学生访问地址”，并写入 `.env` 的 `PUBLIC_BASE_URL`。如果电脑有多张网卡或 VPN，可能探测到错误地址，此时手工把 `.env` 中该行改为正确 IP 后重新运行 `start.bat`。

### 4.2 学生访问地址

- 学生入口：`http://<本机IP>`，例如 `http://192.168.1.20`
- 成绩查询：`http://<本机IP>/query`（手机浏览器或微信内直接打开，无需登录）
- 教师端：`http://<本机IP>/teacher/exams`
- 管理端：`http://<本机IP>/admin`

端口为 80，地址中不需要写 `:80`。

成绩查询页需要输入 **姓名、准考证号、考试口令（6 位）** 三项信息：

- 只返回已发布的成绩；成绩未发布、考试未结束或已过查询保留期时会给出明确提示。
- 姓名、准考证号或口令任一错误都统一提示“信息不匹配，请核对后重试”，不会提示具体是哪一项错误。
- 按准考证号 + 访问 IP 统计连续失败次数，连续 **5 次失败锁定 15 分钟**；锁定期间即使凭证正确也无法查询。
- 查询结果按教师设置的成绩可见范围展示：默认仅总分、满分、及格线与是否及格；教师开启后才展示逐题得分、正确答案和解析。
- 查询审计只保存脱敏后的 IP 哈希，不保存明文 IP。

建议在路由器上为本机做 **DHCP 保留** 或配置静态 IP。IP 变化后需要重新运行 `start.bat` 更新 `PUBLIC_BASE_URL`，否则导出文件下载链接可能仍指向旧地址。

### 4.3 从另一台电脑验证

```powershell
ping 192.168.1.20
Test-NetConnection 192.168.1.20 -Port 80
```

能 ping 通且 80 端口 `TcpTestSucceeded : True`，再用浏览器打开学生入口。

---

## 5. 防火墙、AP 隔离与网络排查

1. **Windows 防火墙**：运行 `open-firewall.bat` 后，会新增“在线考试系统 HTTP 80”入站规则（域/专用/公用）。
2. **网络类型**：把服务器网卡设为“专用网络”，避免公用网络下的更严格限制。
3. **AP 隔离 / 客户端隔离**：学校无线路由器或瘦 AP 常开启“AP 隔离”“客户端隔离”“访客网络隔离”，会导致学生能连 WiFi 但无法访问服务器。处理方式：
   - 关闭该 SSID 的客户端隔离；
   - 或把服务器与学生接到同一 VLAN / 同一交换机；
   - 不要让服务器接在“访客网络”或开启隔离的访客 SSID 上。
4. **多网段**：确认学生与服务器在同一网段，或三层设备已放行 80 端口。
5. **代理/VPN**：学生浏览器若配置了代理或 VPN，可能绕过局域网直连；考试前关闭代理。
6. **安全软件**：部分杀毒/终端管控软件会拦截入站 80，需要加白名单或临时放行。

快速判断：

| 现象 | 可能原因 |
| --- | --- |
| 学生 ping 不通服务器 | 不同网段、AP 隔离、防火墙 ICMP 被禁 |
| ping 通但网页打不开 | 80 未放行、端口被占用、Docker 未启动 |
| 本机能开、学生不能开 | 防火墙入站规则、AP 隔离、绑定了 127.0.0.1 |
| 能打开但登录后立刻退出 | IP 变化导致 `PUBLIC_BASE_URL` 不一致，或 `COOKIE_SECURE` 未关闭 |

---

## 6. 开机自启

Docker Desktop 是当前用户的桌面程序，不建议注册为 Windows 服务。推荐：

1. Docker Desktop → Settings → General → 勾选 **Start Docker Desktop when you sign in**。
2. 设置 Windows 自动登录（若考场要求无人值守开机）。
3. 把 `deploy\windows\start.bat` 的快捷方式放入：
   `C:\Users\<用户名>\AppData\Roaming\Microsoft\Windows\Start Menu\Programs\Startup`
4. 或在“任务计划程序”中创建“登录时”任务，延迟 30 秒运行 `start.bat`，确保 Docker Desktop 已就绪。

注意：

- 必须先登录 Windows 用户，Docker Desktop 才会启动；
- 首次启动构建较慢，考试日不要依赖开机自启完成构建，应提前构建并保持镜像；
- 重启后建议人工确认 `http://localhost` 与教师端可登录。

---

## 7. 备份与恢复

### 7.1 备份

双击 `deploy\windows\backup.bat`，会在仓库根目录生成：

```
backup\20261215-183000\
  exam-20261215-183000.dump     PostgreSQL 自定义格式备份
  storage-20261215-183000.tar.gz 试卷与导出文件
  env.backup                    部署配置（含数据库密码，注意保管）
```

建议：

- 考试日前、发布成绩后各备份一次；
- 把 `backup` 目录复制到移动硬盘或另一台电脑，不要只留在本机；
- 严格一致性要求高时，先运行 `stop.bat` 再备份；运行中备份适用于日常快照。

### 7.2 恢复

1. 停止写入：

   ```bat
   docker compose -f docker-compose.lite.yml stop api worker
   ```

2. 恢复数据库（`<时间戳>` 替换为实际目录）：

   ```bat
   type backup\<时间戳>\exam-<时间戳>.dump | docker compose -f docker-compose.lite.yml exec -T db pg_restore --clean --if-exists -U exam -d exam
   ```

3. 恢复文件（先清空卷内旧文件，再解压）：

   ```bat
   docker compose -f docker-compose.lite.yml run --rm --no-deps --mount "type=bind,source=%CD%\backup\<时间戳>,target=/backup" api sh -c "rm -rf /data/storage/* && tar xzf /backup/storage-<时间戳>.tar.gz -C /data/storage"
   ```

4. 如 `.env` 丢失，把 `env.backup` 复制为仓库根目录的 `.env`；不要重新生成数据库密码。
5. 启动并验证：

   ```bat
   docker compose -f docker-compose.lite.yml start api worker
   curl http://localhost/api/v1/health/ready
   ```

   然后登录教师端抽查考试、答卷与导出文件。

---

## 8. 60 人并发验证

脚本：`scripts/loadtest-60.mjs`。

作用：通过真实 HTTP 链路完成 **准入 → 开考 → 自动保存 → 交卷** 四个阶段，每阶段 60 人同时发起，输出成功数、p50/p95/max 延迟与失败原因。

### 8.1 运行方式

在服务器或同一局域网内安装了 Node.js 22 的电脑上执行：

```bat
cd /d D:\exam-system
node scripts\loadtest-60.mjs --base http://192.168.1.20 --count 60
```

- `--base`：Nginx 入口，不带 `/api/v1`；
- `--teacher` / `--password`：教师账号，默认 `teacher01 / Exam@2026`（需已完成首次改密）；
- `--paper`：可选，指定试卷标题关键字；默认选择最新可用试卷；
- `--count`：默认 60，最大 200。

没有安装 Node.js 时，可用 Docker 临时运行：

```bat
docker run --rm -v "%CD%:/work" -w /work node:22-alpine node scripts/loadtest-60.mjs --base http://host.docker.internal --count 60
```

### 8.2 脚本会做什么

1. 教师登录，创建“并发验证班-时间戳”，导入 60 名虚构考生；
2. 选择一份已启用试卷，发布“并发验证-时间戳”考试（已开考 35 分钟，关闭迟到限制，保证可立即交卷）；
3. 60 名学生同时准入、确认须知并开考；
4. 60 名学生同时自动保存首题答案；
5. 60 名学生同时交卷。

脚本创建的班级与考试会保留在数据库中；建议在验收环境或正式考试前运行，不要在已有真实成绩的正式库随意执行。

> 已在开发环境（Linux + 本机 PostgreSQL，非 Windows/Docker）用 60 并发试跑通过：
> 准入 p95 136ms、开考 178ms、自动保存 64ms、交卷 131ms，0 失败。
> 该数据仅用于确认脚本逻辑；Windows 单机性能必须在本机重新测量。

### 8.3 通过标准

| 阶段 | 成功标准 | 建议 p95 阈值 |
| --- | --- | --- |
| 准入 | 60/60 成功，无 5xx | ≤ 2000ms |
| 开考 | 60/60 成功，均返回答卷 | ≤ 3000ms |
| 自动保存 | 60/60 成功，服务端接受答案 | ≤ 1500ms |
| 交卷 | 60/60 成功，状态为 `submitted` | ≤ 5000ms |

任一阶段出现失败、5xx 或 p95 超阈值即判 FAIL。阈值可通过环境变量调整：
`LOADTEST_ADMISSION_P95_MS`、`LOADTEST_START_P95_MS`、`LOADTEST_SAVE_P95_MS`、`LOADTEST_SUBMIT_P95_MS`。

### 8.4 建议观察项

- `docker stats`：`api`、`db` 的 CPU 与内存是否持续逼近上限；
- `docker compose -f docker-compose.lite.yml logs api --since 10m`：是否出现 5xx、超时、连接池耗尽；
- 教师端“考场监控”：在线人数、最近保存时间是否实时刷新；
- 交卷后打开成绩页、阅卷队列、导出 XLSX/PDF 是否正常；
- 连续跑 2~3 次，确认内存与磁盘没有持续增长。

---

## 9. 考试日检查清单

### 考前一天

- [ ] 运行 `backup.bat`，并把 `backup` 目录复制到另一台设备
- [ ] 确认磁盘可用空间 ≥ 20 GB，Docker Desktop 正常运行
- [ ] 确认服务器使用静态 IP / DHCP 保留，`start.bat` 显示的学生地址正确
- [ ] 用另一台电脑/手机验证 `http://<IP>`、教师端、管理端均可打开
- [ ] 运行 `open-firewall.bat`，确认 80 端口入站规则存在
- [ ] 确认 AP 未开启客户端隔离，学生 WiFi 与服务器同网段
- [ ] 关闭睡眠/休眠，接通电源；暂停 Windows 自动更新
- [ ] 完整跑一次 `scripts/loadtest-60.mjs`，记录结果
- [ ] 确认试卷已启用、场次名单与口令正确、教师/管理员密码已修改
- [ ] 验证成绩发布、XLSX/PDF 导出可用
- [ ] 重启一次电脑，验证 Docker Desktop 与 `start.bat` 能正常恢复

### 开考前 60 分钟

- [ ] 运行 `start.bat`，等待“启动完成”
- [ ] `docker compose -f docker-compose.lite.yml ps` 五个服务均为 running/healthy
- [ ] 打开教师端考场监控，确认名单与在线状态
- [ ] 用一台学生设备实际走一遍准入 → 须知 → 答题 → 自动保存
- [ ] 关闭学生机代理/VPN，确认浏览器可访问
- [ ] 观察 `docker stats` 基线 CPU/内存
- [ ] 提醒学生不要刷新、不要多设备登录、不要切换网络

### 考试中

- [ ] 监控页关注未入场、切屏告警、最近保存时间
- [ ] 每 15 分钟检查 `docker stats` 与 API 日志有无 5xx
- [ ] 不在此期间执行备份、导出大文件或 Windows 更新
- [ ] 出现个别设备断线：让学生在同一设备刷新，不要换设备

### 考试后

- [ ] 确认全部答卷已交卷/强制收卷
- [ ] 教师端完成阅卷与差异复核，发布成绩
- [ ] 学生成绩页与通知正常
- [ ] 用手机打开 `http://<本机IP>/query`，用姓名 + 准考证号 + 考试口令验证公开成绩查询；确认默认只显示总分/满分/及格线，未开启的解析不会出现
- [ ] 导出成绩单/分析报告并归档
- [ ] 运行 `backup.bat`，复制到移动硬盘
- [ ] 非考试期可运行 `stop.bat`；**不要执行 `down -v`**

---

## 10. 常见问题

| 现象 | 处理 |
| --- | --- |
| `start.bat` 提示找不到 docker | 安装 Docker Desktop，重新打开命令窗口 |
| 提示 Docker Desktop 未运行 | 启动 Docker Desktop，等待状态 Running |
| 80 端口被占用 | 停止 IIS/旧容器；`netstat -ano | findstr :80` 查 PID |
| 首次构建卡住/很慢 | 检查网络与 Docker 镜像源；预留 15 分钟以上 |
| 学生打不开页面 | 防火墙、AP 隔离、IP 是否变化、是否同网段 |
| 登录后立刻退出 | `.env` 的 `PUBLIC_BASE_URL` 是否与访问地址一致；`COOKIE_SECURE=false` |
| 文件下载 404/旧地址 | 重新运行 `start.bat` 更新 IP，或手工修正 `PUBLIC_BASE_URL` |
| PDF 导出失败 | API 镜像内置 Chromium；检查容器日志与磁盘空间 |
| 数据库起不来 | 检查 `.env` 密码是否被改动；恢复 `env.backup`，不要重建密码 |
| 电脑睡眠导致断考 | 电源计划设为高性能，关闭睡眠与快速启动 |
| 时间不准导致开考/收卷异常 | 开启 Windows 时间同步，考试前校准 |

---

## 11. 已知限制

- 单机单实例，无高可用；服务器故障会影响整场考试，请准备备用机与备份。
- Docker Desktop 依赖 Windows 用户登录，不能作为无人值守的 Windows 服务运行。
- 局域网使用 HTTP，未启用 TLS；仅适合校内受控网络，不要直接暴露到公网。
- 默认 AI 为 mock，不调用云端模型；如需真实 AI 阅卷，需要自行配置 key，且不再满足“零云成本”。
- 60 人容量基于建议硬件与本地 SSD；实际并发请以 `scripts/loadtest-60.mjs` 的测量结果为准。
- 本部署包未在真实 Windows + Docker Desktop 环境验证，正式使用前必须完整演练。
