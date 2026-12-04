<div align="center">

<img src="web/public/logo.png" width="112" alt="PowerBarRations">

# PowerBarRations

### 你的所有客户端，共用一套模型名。

**请求里的 `model` 就是路由键。渠道只声明它提供哪些模型，车道决定先试谁、失败换谁、
什么时候冷却。** 一个二进制、一个 SQLite，同时服务模型面、管理面和自带控制台。

[![License: AGPL-3.0](https://img.shields.io/badge/license-AGPL--3.0-blue)](LICENSE)
![Go](https://img.shields.io/badge/Go-1.25%2B-00ADD8?logo=go&logoColor=white)
![Docker](https://img.shields.io/badge/Docker-ready-2496ED?logo=docker&logoColor=white)
![SQLite](https://img.shields.io/badge/SQLite-one_file-003B57?logo=sqlite&logoColor=white)

[快速开始](#快速开始) · [它怎么工作](#它怎么工作) · [功能](#功能) · [运维](#运维) · [文档](#文档) · [English](#english)

<img src="docs/screenshots/live-routing.png" width="920" alt="实时路由：一个渠道一张卡，卡头状态徽章，卡内逐个模型显示运行态">

</div>

<br>

## 它适合谁

你用 Claude Code、Codex、各类 CLI 和编辑器，但背后不止一个上游：有官方 key、有中转、
有本地模型，同一个模型名在每家叫得还不一样。PowerBarRations（PBR）把这些收进一个进程：

- **一个模型名，一条兜底链。** 客户端只认 `model-1`；车道按你排的顺序尝试成员，失败冷却、
  熔断自愈、全部耗尽立刻 `503`，不挂起、不静默直连。
- **渠道只是目录，车道才可调用。** 渠道声明“我能提供 model-1 / model-2”；没有同名车道就
  不能路由，避免“看起来配好了、实际跳过路由层”的意外。
- **状态按渠道共享。** 同一渠道×模型被多条车道使用时，冷却、熔断、速度、探活只有一份。
  实时路由页把渠道平铺成卡片，卡内逐个模型显示当前/就绪/冷却/限流/熔断；最近一次
  真实尝试只触发 2 秒短脉冲，空闲时没有持续动画。
- **只属于一个人。** 单用户、单节点、无计费、无额度、无多租户。管理密钥由登录口令派生，
  客户端密钥只用于 `/v1/*`。

**不适合**：需要多租户/计费/额度、需要多节点调度、或者希望网关自己终结 TLS 的场景。
PBR 刻意不做这些；需要 HTTPS 时在前面加一层反向代理。

## 快速开始

前置：Docker 与 Compose v2（裸机需要 Go 1.25+ / Node.js 22+ / pnpm 11+）。

```bash
git clone https://github.com/zzyyyds88/PowerBarRations.git && cd PowerBarRations

export PBR_SESSION_SECRET="$(openssl rand -hex 32)"
export PBR_CRYPTO_SECRET="$(openssl rand -hex 32)"
docker compose up -d --build

curl -s http://127.0.0.1:5700/api/v1/health
```

也可以复制 [`.env.example`](.env.example) 为 `.env` 后填值。然后按顺序做四件事
（全部是 HTTP 调用，不需要改文件、不需要读库）：

```bash
BASE=http://127.0.0.1:5700

# 1) 设登录口令：返回管理密钥 `Base64(SHA256(口令))`，浏览器同时拿到会话 Cookie
curl -s -X POST $BASE/api/v1/setup -H 'Content-Type: application/json' \
  -d '{"password":"<长随机串，建议 ≥32 字符>"}'
export ADMIN_KEY='<上一步返回的 admin_key>'

# 2) 建渠道：声明它提供哪些模型；需要时配 model_mapping 把所选模型映射到上游真名
curl -s -X PUT $BASE/api/v1/channels/vendor-a \
  -H "Authorization: Bearer $ADMIN_KEY" -H 'Content-Type: application/json' \
  -d '{"type":"openai","base_url":"https://vendor.example/v1",
       "key":"__INJECT_BY_OPERATOR__",
       "models":["model-1","model-2"],"enabled":true}'

# 3) 固化车道：渠道声明不会自动生成车道；成员可来自任意渠道的任意模型
curl -s -X PUT $BASE/api/v1/lanes/model-1 \
  -H "Authorization: Bearer $ADMIN_KEY" -H 'Content-Type: application/json' \
  -d '{"enabled":true,"mode":"failover","members":[
        {"channel":"vendor-a","model":"model-1"},
        {"channel":"vendor-b","model":"model-1"}]}'

# 4) 建客户端密钥，给下游使用
curl -s -X POST $BASE/api/v1/keys -H "Authorization: Bearer $ADMIN_KEY" \
  -H 'Content-Type: application/json' -d '{"name":"client-a"}'
```

下游把 `base_url` 指到 `$BASE/v1`、`api_key` 用客户端密钥即可。没有车道的模型名一律
`503 No available channel for model <X>`，与“上游全挂”同形，客户端不需要分支。

> 默认监听 `0.0.0.0`。只给本机用时设 `PBR_BIND=127.0.0.1`；跨机使用请在外部反向代理
> 终结 TLS（见[传输安全](#传输安全)）。首次初始化先到先得，建议先在本机完成 setup。

## 它怎么工作

```
客户端 /v1/* ──▶  PowerBarRations  ──▶  车道（model-1）
                     │  顺序尝试成员          ├─ vendor-a / model-1
                     │  冷却·熔断·亲和        ├─ vendor-b / model-1
                     │  隐私脱敏              └─ vendor-c / model-2（池化）
                     └─ 控制台 /api/v1/* ── SQLite（配置 + 元数据日志 + 聚合）
```

- **车道是唯一路由入口。** 路由键就是 `model`；成员去重键是 `(渠道, 所选模型)`，同一渠道
  可以在一条车道里出现多次。顺序、冷却、熔断、亲和都在车道层，渠道没有优先级/权重。
- **失败在车道内消化。** 参数错误、内容审查这类上游拒绝会换下一个成员；真正故障才写冷却
  与熔断分。所有成员耗尽后立刻 `503`，不轮询等待、不跨车道逃逸。
- **运行态是进程内的。** 冷却/熔断/亲和重启清空；配置、请求元数据与小时聚合在 SQLite。
  探活成功后按 routing-spec 清除该成员惩罚态；实时路由卡头只有一个全局探活入口。

细节见 [`docs/routing-spec-v1.md`](docs/routing-spec-v1.md)。

## 功能

### 实时路由

一个渠道一张卡，同一渠道被多条车道引用时也只出现一次（运行态按渠道共享）。卡头是渠道名
与 6 档状态徽章（服务中 / 就绪 / 注意 / 故障 / 停用 / 无数据），卡内逐个上游模型列出它
此刻的状态与倒计时（冷却、限流、熔断），卡尾是 30 秒实时速度。聚合取「最可用的一档」：
任一模型还能服务，这张卡就不算故障。

状态由卡片样式直接表达：服务中强调色描边、注意琥珀左条、故障红色左条、停用灰色虚线。
最近一次真实尝试（`last_attempt_at`）只做一次 2 秒短脉冲，空闲时没有任何持续动画；车道
编排在「路由管理」里看，本页只做运行态观察。页头只有一个「立即探活」，按成员集合去重。

### 车道与自愈

- **优先级故障转移**：按成员顺序取首个可用；单成员尝试预算内重试，耗尽后冷却并逃逸。
- **三态熔断**：`closed / open / half_open`，按失败计分（5xx 与 429 权重不同），半开只放
  一个探测，成功复通，重复打开指数退避。
- **亲和**：默认 0（恢复即切回），需要压抖动时按车道配置。
- **不做渠道级自动禁用**：失败只影响成员冷却/熔断，渠道状态只有启用/手动停用两态。

六个车道键（尝试次数、重试间隔、非流式/流式超时、冷却、亲和）与完整算法见
[`docs/routing-spec-v1.md`](docs/routing-spec-v1.md)。

<img src="docs/screenshots/routes.png" width="920" alt="路由页：每条车道的成员顺序、可用状态与编辑入口">

### 隐私脱敏

默认关闭。打开后，命中的密钥、邮箱、电话、卡号等会在离开网关前替换为占位符，并在回复里
还原；支持规则、自定义词、可选的本地小模型补强。预览框只做一次演示，不落库；记录表只存
命中类别与位置，不存原值。

<img src="docs/screenshots/masking.png" width="920" alt="脱敏：开启规则后预览请求离开网关前的样子">

### 用量与成本

请求日志只存元数据（车道、成员、attempts 链、token、耗时、上游折算花费），不存正文。
小时聚合表支撑看板，明细超期只压缩排障字段，汇总行永久保留。成本是**上游折算花费**，
不是计费：没有余额、额度、钱包或扣费。

<img src="docs/screenshots/overview.png" width="920" alt="概览：模型健康、调用趋势与上游折算花费">

### 请求日志

表格/卡片双密度、窗口 KPI、实时 tail、按车道/模型/渠道/密钥/会话筛选；展开行看 attempts
链与最终错误分类。导出的 CSV/NDJSON 同样只含元数据。

<img src="docs/screenshots/logs.png" width="920" alt="请求日志：四指标同屏、attempts 链与筛选">

### 四协议双向

入站与上游都支持 **OpenAI Chat、OpenAI Responses、Anthropic、Gemini**，按协议自动补全端点
路径；流式、工具调用与推理字段原样透传。Files / Batch 用 `X-PBR-Lane` 显式寻址，创建即
固定渠道，不参与故障转移。

### 生图接口

`POST /v1/images/generations`、`/v1/images/edits`、`/v1/images/variations` 与对话走同一套
渠道和车道：`model` 仍是路由键，需要多上游兜底就建同名车道。generations 的 JSON 与
edits / variations 的 multipart 原样转发（含大图上传），请求日志同样记录车道、成员、attempts
与上游折算花费。`variations` 是否可用取决于上游（OpenAI 仅 dall-e-2 支持）。

### 单二进制运维

- 一个 Go 二进制 + 一个 SQLite 文件；无外部数据库/缓存/队列。
- 管理面完整 HTTP API + OpenAPI，AI/脚本可无人值守运维。
- `/metrics` Prometheus、在线一致性备份、配置导出/导入、审计日志、后台任务。
- 控制台静态资源内嵌，部署只需要容器和端口。

## 访问与密钥

| | 控制台会话（人） | 管理密钥（AI/脚本） | 客户端密钥 |
|---|---|---|---|
| 面向 | 浏览器控制台 | `/api/v1/*` | `/v1/*` 模型流量 |
| 生成 | 登录时服务端签发 **HttpOnly Cookie** | 由登录口令派生：`Base64(SHA256(口令))` | 服务端随机 `pbr-<32 位 base62>` |
| 存储 | 只存 `sha256(管理密钥)`（Cookie 内只有 HMAC 签名） | 不存储；用时现算 | 明文 + `sha256(明文)` 索引 + 展示前缀 |
| 默认权限 | 全量 | 全量 | 允许全部车道，只能显式拒绝 |

- 管理密钥与客户端密钥不能混用入口。
- 用口令自行计算管理密钥：
  `printf '%s' '<口令>' | openssl dgst -sha256 -binary | openssl base64 -A`。
- 口令丢失：用 `PBR_ADMIN_KEY` / `PBR_ADMIN_KEYS` 直接指定，或停服后
  `pbr auth reset --db <pbr.db> --yes` 回到未初始化。口令变更即管理密钥变更。
- 登录接口对连续失败做指数退避（上限 30s）。

## 运维

```bash
GET  /api/v1/health                     # 存活（免鉴权）
GET  /api/v1/models                     # 全部可路由模型名
GET  /api/v1/routes/{model}             # 某模型的成员链
GET  /api/v1/lanes/{name}/health        # 冷却/熔断/亲和快照
POST /api/v1/lanes/{name}/probe         # 逐成员真实探活
GET  /api/v1/logs?success=false         # 元数据日志（含 attempts 链）
GET  /api/v1/stats?granularity=hour&group_by=lane
GET  /api/v1/openapi.json               # 完整契约
```

- **备份**：`docker exec pbr /app/pbr backup --out /data/backups/pbr-<时间>.db`（在线快照 +
  `quick_check`，不停服），再 `docker cp` 到宿主机。不要直接 tar 运行中的
  `pbr.db`/`-wal`/`-shm`；恢复必须先停服务。
- **升级**：`docker compose up -d --build`；迁移在启动时自动完成。升级前先备份，
  破坏性变更只看 [`CHANGELOG.md`](CHANGELOG.md)。
- **停机**：`SIGTERM` 后停止接新连接、等在途请求跑完（`SHUTDOWN_TIMEOUT_SECONDS`，默认
  120s）。容器停机宽限要大于该值（compose 样例是 `stop_grace_period: 130s`）。
- **敏感词拦截**默认关闭；词表属于部署方数据，仓库不预置。
- 资源过载守卫默认关闭（`PERFORMANCE_MONITOR_ENABLED=false`），避免把“机器忙”误判成
  “路由全挂”。

### 传输安全

PBR 只提供明文 HTTP：不加载证书、不自签、没有 `TLS_*` 环境变量。需要 HTTPS 时在外部
反向代理终结 TLS，并设 `SESSION_COOKIE_SECURE=true`：

```nginx
server {
    listen 443 ssl;
    server_name pbr.example.com;
    ssl_certificate     /path/fullchain.pem;
    ssl_certificate_key /path/privkey.pem;
    location / { proxy_pass http://127.0.0.1:5700; proxy_set_header Host $host; }
}
```

口令派生是单次 SHA256、无盐，**口令必须是长随机串**；不要把明文端口直接暴露到不可信网络。

### CLI

```bash
./pbr                        # 启动网关
./pbr backup --db <pbr.db> --out <backup.db>   # 在线一致性备份
./pbr outbox status         # 聚合 outbox 积压/死信
./pbr outbox retry --dead   # 重置死信为可重试
./pbr auth reset --db <pbr.db> --yes           # 清库内凭据（需先停服）
```

完整说明见 [`docs/`](docs/) 与 `./pbr --help`。

## 配置

### Docker Compose（`.env` / 宿主机环境）

| 变量 | 默认 | 说明 |
|---|---|---|
| `PBR_SESSION_SECRET` | 必填 | 会话签名密钥，64 位十六进制；映射为容器内 `SESSION_SECRET` |
| `PBR_CRYPTO_SECRET` | 必填 | 字段加密密钥，64 位十六进制；映射为容器内 `CRYPTO_SECRET` |
| `PBR_PORT` | `5700` | 宿主机映射端口 |
| `PBR_BIND` | `0.0.0.0` | 容器内监听地址；收成 `127.0.0.1` 仅本机 |
| `PBR_VERSION` | `dev` | 镜像 tag 与构建注入版本 |
| `PBR_ADMIN_KEY` | 空 | 可选：直接指定管理密钥（覆盖口令派生） |
| `PBR_ADMIN_KEYS` | 空 | 可选：多把管理密钥，逗号分隔（轮换过渡） |

### 直接运行二进制

| 变量 | 默认 | 说明 |
|---|---|---|
| `PORT` | `5700` | 监听端口 |
| `SQLITE_PATH` | `/data/pbr.db?...` | SQLite 路径；WAL/busy_timeout 会强制补齐 |
| `SESSION_SECRET` / `CRYPTO_SECRET` | 必填 | 同 Compose 两项 |
| `PBR_BIND` | `0.0.0.0` | 监听地址 |
| `SESSION_COOKIE_SECURE` | `false` | 走 HTTPS 反代时设为 `true` |
| `ANONYMOUS_REQUEST_BODY_LIMIT_KB` | `2048` | 管理面请求体上限；模型面见 `MAX_REQUEST_BODY_MB` |
| `PERFORMANCE_MONITOR_ENABLED` | `false` | 本机资源过载守卫 |
| `VERSION` | 空 | 运行时覆盖版本号 |

完整取值与语义见 [`docs/api-spec-v1.md`](docs/api-spec-v1.md) 与
[`docs/token-spec-v1.md`](docs/token-spec-v1.md)。

## 开发与测试

```bash
# Go
go build ./...
go vet ./...
go test ./... -count=1

# 控制台
cd web
pnpm install --frozen-lockfile
pnpm typecheck && pnpm lint && pnpm test
pnpm format:check && pnpm copyright:check && pnpm build
```

端到端验收在 [`verify/`](verify/)：`e2e-api/`（真实管理 API）、`e2e-ui/`（无头 Chromium
真实用户操作）、`final/`（隔离端口 + 假上游的 L4/L5）、`deploy/`。每个目录的 README
写明检查项与最近一次结论。提交规范见 [`CONTRIBUTING.md`](CONTRIBUTING.md) 与
[`AGENTS.md`](AGENTS.md)。

### 项目结构

```
main.go            程序入口（//go:embed web/dist）
internal/          路由核心、鉴权、管理面 API
model/ service/ setting/ controller/      持久化、聚合与管理面
relay/ relaykit/   上游转发管道与厂商适配（移植自 new-api，AGPL）
web/               控制台（React + Rsbuild）
docs/              设计规范（唯一事实来源）与 ADR
verify/            分波次端到端验收
```

## 文档

设计文档是唯一事实来源：

- 架构与取舍：[`docs/design-v1.md`](docs/design-v1.md)
- 管理 API 契约 + AI 调用手册：[`docs/api-spec-v1.md`](docs/api-spec-v1.md)
- 路由、冷却、亲和与熔断：[`docs/routing-spec-v1.md`](docs/routing-spec-v1.md)
- 令牌与认证：[`docs/token-spec-v1.md`](docs/token-spec-v1.md)
- 控制台 IA：[`docs/ui-spec-v2.md`](docs/ui-spec-v2.md)
- 用量元数据：[`docs/usage-spec-v1.md`](docs/usage-spec-v1.md)
- 隐私脱敏：[`docs/privacy-spec-v1.md`](docs/privacy-spec-v1.md)
- Hermes 适配：[`docs/hermes-spec-v1.md`](docs/hermes-spec-v1.md)
- 测试与闸口：[`docs/test-spec-v1.md`](docs/test-spec-v1.md)
- 决策记录：[`docs/adr/`](docs/adr/)

## 上游参考与致谢

转发管道与控制台基座移植自 [new-api](https://github.com/QuantumNous/new-api)；
路由顺序、冷却、亲和、熔断语义参考 [octopus](https://github.com/bestruirui/octopus)；
早期实时路由拓扑以 [magpie](https://github.com/yetone/magpie) 为设计参考（当前版本已改为
渠道卡片网格，未复用其代码）。各项目的许可与署名见 [`NOTICE`](NOTICE) 与
[`THIRD-PARTY-LICENSES.md`](THIRD-PARTY-LICENSES.md)。

## 贡献与安全

- 贡献流程与环境：[CONTRIBUTING.md](CONTRIBUTING.md)
- 行为准则：[CODE_OF_CONDUCT.md](CODE_OF_CONDUCT.md)
- 安全策略与私密报告通道：[SECURITY.md](SECURITY.md)（**漏洞不要开公开 Issue**）
- 变更记录：[CHANGELOG.md](CHANGELOG.md)

## 许可

以 [AGPL-3.0](LICENSE) 发布。本项目是 new-api 与 octopus 的二次开发（两者均为 AGPL-3.0），
保留其版权头、[`LICENSE`](LICENSE)、[`NOTICE`](NOTICE) 与
[`THIRD-PARTY-LICENSES.md`](THIRD-PARTY-LICENSES.md)。品牌可替换，版权不可替换。
发布二进制或镜像时请同时分发上述许可文件。

---

## English

**PowerBarRations** is a single-user, self-hosted LLM gateway: one Go binary, one SQLite file.
The `model` in a request **is** the route key. Channels only declare which models they serve;
a same-named **lane** is the only routing entry point, and its ordered members fail over with
cooldown, affinity and a three-state circuit breaker. A model without a lane always returns
`503`, so clients need no special case. Four protocols work in both directions (OpenAI Chat,
OpenAI Responses, Anthropic, Gemini), and the OpenAI image endpoints
(`/v1/images/generations|edits|variations`) route through the same lanes. Admin credentials are
derived from the login passphrase;
metadata-only request logs and hourly aggregates feed the console, with upstream spend shown as
reporting — never billing. Privacy masking is off by default and runs before requests leave the
gateway.

Start with the [quick start](#快速开始); the full specifications are under [`docs/`](docs/)
(Chinese). Contributions and private security reports are welcome — see
[CONTRIBUTING.md](CONTRIBUTING.md) and [SECURITY.md](SECURITY.md).
