# PowerBarRations 管理 API 契约 v1

> 规范性文件，从属于 [`design-v1.md`](design-v1.md) §5。
> 目标读者：实现者（Go 后端 / 前端）与**调用方 AI**。
> 本文中的 `$PBR` 代指网关地址（如 `http://127.0.0.1:5700`），`$ADMIN_KEY` / `$CLIENT_KEY` 为凭据，**均为占位符**。

---

## 1. 认证

| 面 | 前缀 | 凭据 |
|---|---|---|
| 管理面 | `/api/*` | **二选一**：`Authorization: Bearer <管理密钥>`（AI/脚本）或 HttpOnly 会话 Cookie（浏览器，登录后自动携带） |
| 模型面 | `/v1/*` | `Authorization: Bearer <客户端密钥>`（同时兼容 `X-Api-Key`） |

**管理密钥 = `Base64(SHA256(登录口令))`**（无账号体系），由调用方自行计算，服务端只存其哈希；首次使用先 `POST /api/setup` 设置口令（未初始化时除 `/health`、`/version`、`/setup*`、`/auth/login`、`/auth/logout`、`/auth/session`、`/openapi.json` 与根路径 `/doc*`、`/llms.txt` 外一律 `409`/`401`）；浏览器登录 `POST /api/auth/login` 换 HttpOnly Cookie（不写 localStorage），AI/脚本走 Bearer，两通道等价。派生规则、会话属性、失败退避与恢复手段（`PBR_ADMIN_KEY(S)`、`pbr auth reset`、`PBR_BIND` 与明文 HTTP 边界）详见 [`token-spec-v1.md`](token-spec-v1.md) §2；认证失败的响应形态见 §3（401 `unauthorized`）。

> 前缀说明：`/api` 是规范前缀；`/api/v1` 保留为**兼容别名**（注册完全相同的处理器），既有脚本无需改动。控制台内部资源的边界见 §9。面向 AI 的手册：`GET /doc`（`text/markdown`）、`GET /llms.txt`（`text/plain`）、交互式文档 `GET /doc/ui`（§5.1）。

---

## 2. 通用约定

1. **全量幂等写**：`PUT /api/{resource}/{name}`，body 为完整对象，upsert 语义；同名重复提交结果一致。
2. **写后回读**：响应体是**落库后重新读取**的最终状态。实现必须在 handler 内 re-read 再返回。
3. **成功响应无信封**：成功一律返回**裸资源**——单对象就是该对象本身（如 `GET /api/channels/{name}` 直接返回渠道对象），列表是 `{"items":[...],"next_cursor":...}`，动作类端点返回**语义化最小对象**（如 `{"changed":3}`、`{"deleted":true,"name":"..."}`、`{"reset":true}`）。**没有 `{success,message,data}` 包装，也没有"HTTP 200 + 业务失败"**；失败一律见 §3。字段名由各端点表逐条固定，不额外套壳。
4. **dry-run（强制声明，禁止静默写入）**：任何管理面写端点都必须**显式声明**它对 `?dry_run=true` 的处理方式，二选一：

   | 类别 | 语义 | `?dry_run=true` 时的行为 |
   |---|---|---|
   | `preview` | 支持预览 | 返回 `{"dry_run":true,"valid":true,"diff":{...}}`，**绝不落库** |
   | `reject` | 不支持预览 | **400 `dry_run_not_supported`**，且**绝不落库**、绝不执行 |

   **没有第三个类别**。有副作用但无预览实现的写端点（运行态重置/GC、上游动作、任务触发、探活、改口令等）一律声明 `reject`——让调用方明确知道"要预览就得换端点/换做法"，而不是收到 200 却发现已改库、发请求、建任务。只读端点（GET）不参与声明。

   **铁律**：**不存在"声明了不支持、却仍按真实请求执行"的端点**。声明为 `reject` 的端点在带 `?dry_run=true` 时必须在任何写操作之前返回 400——这是安全边界，不是建议。

   `preview` 的成功体形状（`diff` 的键按资源命名，动作类可用语义化最小对象）：

   ```json
   { "dry_run": true, "valid": true,
     "diff": { "lanes": { "add": ["lane-beta"], "update": [], "remove": [] } } }
   ```

   `reject` 的错误体：

   ```json
   { "error": { "code": "dry_run_not_supported",
                "message": "this endpoint does not support dry-run",
                "hint": "<替代的预览方式，如 GET /api/model-catalog/sync-upstream/preview>" } }
   ```

   **声明是可执行的**：稳定面在 `internal/api/ops_routes.go` 的 `opsRoutes` 表逐条声明
   （`DryRunPreview` / `DryRunReject`）；安全网中间件 `DryRunMiddleware` 挂在**整个管理面**
   （稳定面 + 控制台内部面），写方法 + `?dry_run=true` + 未声明 `preview` ⇒ 400 且
   **handler 不可能绕过**。守卫测试 `TestEveryManagementWriteRouteDeclaresDryRun` 遍历
   `engine.Routes()` 要求每个写方法（POST/PUT/DELETE/PATCH）都必须声明，`reject` 必须
   给出替代做法；`preview` 必须通过行为测试（带 `?dry_run=true` 无副作用且返回 diff）。
   控制台内部面同样适用（一律 `reject`，无预览实现）。

   **免鉴权写端点**（`POST /api/setup`、`POST /api/auth/login`、`POST /api/auth/logout`）
   不适用本约定：它们在鉴权之前，且无"预览"语义。**探活端点**
   （`POST /api/channels/{name}/test`、`POST /api/lanes/{name}/probe`）与
   `POST /api/auth/password` 均声明 `reject`：探活是只读的真实上游请求、改口令即变更
   管理密钥，本就无预览语义，带 `?dry_run=true` 时拒绝以免误打上游或误改密钥。
5. **分页**：列表用 cursor。请求 `?limit=50&cursor=<opaque>`，响应 `{"items":[...], "next_cursor":"<opaque|null>"}`；`limit` 上限 200，默认 50。**非法/损坏的 cursor 返回 400 `validation_failed`**（不得静默回退到第一页，否则调用方会陷入翻页死循环）。
6. **时间**：RFC3339 UTC（`2026-09-14T12:00:00Z`）。
7. **审计**：所有变更写 `audit_logs`（`ts, actor, action, resource, name, before_digest, after_digest, dry_run`），只记元数据，不记密钥与请求正文。
8. **管理面不做全局限流**：PBR 是自用单用户网关，管理面 `/api/*` 与静态控制台**默认关闭**基座遗留的全局限流
   （`GLOBAL_API_RATE_LIMIT_ENABLE`/`GLOBAL_WEB_RATE_LIMIT_ENABLE` 默认 `false`）。控制台一次页面加载会并发多个
   管理请求，基座默认的 360/120 次窗口（继承自 new-api 的多租户公网假设）会把正常浏览打成 429。
   限流只作用于**客户端密钥与模型面**（`rate_limit_rpm`/`max_concurrency`，见 token-spec §3.4）与登录失败退避。
   公网部署如确需，可显式打开上述环境变量。
9. **公开只读面（有意免鉴权，非遗漏）**：以下端点在 `PBRAuth` 之外注册，服务于登录页、未登录首页与站点文案：

   | 端点 | 为什么必须公开 | 暴露边界 |
   |---|---|---|
   | `GET /api/health`、`GET /api/version`、`GET /api/setup/status` | 存活/版本探测、首启引导 | `/version` **不回显数据库路径**，只有 `version`/`build_time`/`uptime_seconds`/`api` |
   | `GET /api/auth/session` | 控制台启动判定"是否已登录" | 只回 `{authenticated, stale}` |
   | `GET /api/status` | 登录页品牌、首页导航、favicon 预取 | **字段白名单**：`version`/`system_name`/`logo`/`footer_html`/`docs_link`/`HeaderNavModules`/`chats`/货币与额度展示字段/`user_agreement_enabled`/`privacy_policy_enabled`。`server_address`、`SidebarModulesAdmin`、`start_time`、`setup`、`price`、`self_use_mode_enabled`、`enable_batch_update`、`default_collapse_sidebar` **不公开**（改由 `GET /api/system/options/all` 鉴权后提供） |
   | `GET /api/about`、`GET /api/user-agreement`、`GET /api/privacy-policy`、`GET /api/home_page_content` | 登录页与未登录首页需渲染站点文案 | 只回管理员配置的文案内容，不含配置台账 |
   | `GET /api/openapi.json`、`GET /doc`、`GET /doc/ui`、`GET /llms.txt` | 自描述与 AI 手册 | 只暴露端点形状 |

   **不要给这些端点加 `PBRAuth`**：登录页在拿到会话之前就要读取它们，加鉴权会直接把登录页打挂（空白页 + 401）。新增字段进入 `/api/status` 前必须判断是否属部署内部信息——是则放进鉴权后的端点。`openapi.json` 用 `security: []` 显式标注这些公开端点，避免文档把它们误标成需要管理密钥。
10. **出站地址校验（SSRF 防线）**：渠道 `base_url`/`proxy`、webhook `targets[].url`、`POST /api/channels/batch/fetch-models` 的临时 `base_url` 在写入/调用前统一校验：
    - scheme 仅 `http`/`https`；host 非空；
    - 默认拒绝 loopback（`localhost`、`127.0.0.0/8`、`::1`）、链路本地（`169.254.0.0/16`、`fe80::/10`）、RFC1918（`10/8`、`172.16/12`、`192.168/16`）、IPv6 ULA（`fc00::/7`）与未指定地址（`0.0.0.0`/`::`）；
    - 系统选项 `allow_private_upstream=true`（`PUT /api/system/options`，键 `allow_private_upstream`）时放行内网目标——家庭内网自建上游、本机代理等运维场景；
    - 失败返回稳定 `error.code`：`invalid_base_url` / `invalid_proxy_url` / `invalid_webhook_url`（400），并带 `hint` 说明放行方式。**不解析 DNS**（写配置是管理员低频动作；DNS 重绑定不在本层威胁模型内）。
11. **保留名（按名寻址资源的名称约束）**：渠道、客户端密钥、成员组按名寻址，名称**不得等于同一前缀下的静态路由段**（如 `channels` 的 `status`/`export`/`disabled`/`by-tag`/`batch`，`keys` 的 `export`/`rotate`，`member-groups` 的 `order`）。冲突返回 400 `reserved_name`。
    - 黑名单**由已注册路由表派生**（`router.SetPBRRouter` 末尾调用 `api.SetReservedSegmentsFromRoutes`），不是手写清单；守卫测试 `TestReservedSegmentsDerivedFromRegisteredRoutes` 对齐派生结果与真实注册集合。
    - 背景：静态段优先于 `:name`，渠道名恰为 `disabled` 时 `DELETE /api/channels/disabled` 会命中批量删除而不是删除该渠道。历史遗留的同名渠道改用 `POST /api/channels/{name}/retire` 退役（`{name}` 参数路由不受静态段影响）。
12. **请求体上限**：管理面默认 2MB；`POST /api/import` 单独放宽到 64MB（完整配置导出体）。超限返回 **413 `payload_too_large`**（不是空响应体）。多键 `PUT /api/system/options` 的补丁在**单事务**内提交（`UpdateOptionsBulk`），不会留下"改了一半"的选项集。
13. **中间件提前拒绝的错误体**：在进入 handler 之前被拒的请求（请求体超限 413、限流 429、限流后端故障 500）统一写 `{error:{code,type,message}}`，`type` 恒为 `pbr_error`（对齐 ADR 0016 D1）；handler 内的错误保持 §3 的 `{code,message,hint,details}` 形状。

---

## 3. 错误模型

```json
{ "error": { "code": "lane_not_found", "message": "lane 'lane-alpha' not found", "hint": "GET /api/lanes" } }
```

`details` 为**可选**结构化明细（对象），只在能给出机器可判定信息时出现。当前稳定用途是"车道引用守卫"：

- `details.blocked`：渠道名 → 引用它的车道名列表（`POST /api/model-catalog/batch-delete`、`DELETE /api/channels/disabled` 的 409）。
- `details.lanes`：引用被移除模型/被删除渠道的车道名列表（`PUT /api/channels/{name}` 收窄 `models`、`DELETE /api/channels/{name}` 的 409）。
- `details.groups`：引用被移除模型/被删除渠道的成员组名列表（同上；ADR 0009 之后车道可以只引用成员组，**必须与 `lanes` 一起判**）。批量端点用 `blocked`（车道）与 `groups`（渠道名 → 成员组名）。

调用方**应按 `details` 判定**，不要解析 `message`。控制台内部路径（`PUT /api/channel/` 等）同样携带这些明细。

**失败一律带真实 HTTP 状态码**（不再有"200 + `success:false`"）：调用方按 `status` + `error.code` 分支，二者都不得被忽略。

| HTTP | code | 触发场景 |
|---|---|---|
| 400 | `invalid_request` | JSON 解析失败 / 字段类型错 / 互斥字段同时给出 |
| 400 | `validation_failed` | 字段校验失败（`details` 给出字段级原因） |
| 400 | `reserved_name` | 渠道/客户端密钥/成员组名称等于静态路由段（§2.11） |
| 400 | `invalid_base_url` / `invalid_proxy_url` / `invalid_webhook_url` | 出站目标未通过 SSRF 校验（§2.10）：非 http(s)、空 host 或内网地址 |
| 400 | `dry_run_not_supported` | 该端点声明 `reject`：带 `?dry_run=true` 时**不执行、不落库**，见 §2.4 |
| 401 | `unauthorized` | 密钥缺失或错误 |
| 403 | `forbidden_scope` | 客户端密钥访问了被 deny 的车道（仅模型面） |
| 404 | `lane_not_found` / `channel_not_found` / `key_not_found` / `log_not_found` | 对象不存在 |
| 404 | `session_not_found` | 会话不存在（`GET /api/logs/sessions/{key}`：明细保留期内没有该 `session_key`） |
| 404 | `model_not_found` | 模型目录记录不存在（`PUT/DELETE /api/model-metadata/{model}`）；按名批量操作时 `details.unknown` 列出未知名 |
| 404 | `task_not_found` | `GET /api/system-tasks/{id}` 的任务不存在 |
| 404 | `prefill_group_not_found` | `DELETE /api/prefill-groups/{id}` 的组不存在 |
| 404 | `webhook_target_not_found` | `POST /api/webhooks/test` 的 name 不在配置里（§5.8） |
| 500 | `internal_error` | 未归类的内部失败（DB 故障等） |
| 413 | `payload_too_large` | 请求体超过该端点上限（管理面 2MB，`POST /api/import` 64MB，§2.12） |
| 503 | `stats_unavailable` | 统计/运行态读取失败：`GET /api/status/test` 数据库不可用、`GET /api/model-status` 与 `GET /api/channel-speed` 查询失败 |
| 409 | `conflict` | 唯一名冲突（渠道/车道/密钥/预填组重名） / 乐观锁冲突 / 车道名与成员别名冲突 / **环境变量管理密钥生效时变更口令**（`PBR_ADMIN_KEY`/`PBR_ADMIN_KEYS` 优先，口令变更不生效） |
| 409 | `channel_name_ambiguous` | 历史数据中存在多条同名渠道，按名寻址无法唯一定位（`details.name` / `details.count`）；先改名或删除重复渠道 |
| 409 | `not_initialized` | 未设置登录口令就调用管理接口（先 `POST /api/setup`） |
| 422 | `lane_has_no_members` | 启用车道但无成员 |
| 422 | `member_channel_missing` | 成员引用的渠道不存在 |
| 422 | `duplicate_member` | 同一 `(渠道, 所选模型)` 在一条车道内重复提交（成员唯一键，[ADR 0008](adr/0008-member-stores-selected-model.md)） |
| 422 | `invalid_mode` | 模式不在 failover/manual（`weighted`/`round_robin` 已删） |
| 422 | `invalid_active_member` | `manual` 车道的 `active_member` 非空，但解析不到最终展开后的成员链（别名或 `channel/model`）；空值表示“待点名/不可用”，不视为写入错误 |
| 429 | `rate_limited` / `upstream_rate_limited` | 本地准入限流 / 上游限流；带 `Retry-After` |
| 502 | `upstream_unavailable` / `bad_gateway` | 模型面：上游不可达、5xx、坏响应（含上游 `200 + error` 对象）；可重试 |
| 502 | `upstream_error` | 探活时上游返回错误 |
| 503 | `no_available_member` | 模型面：全部成员耗尽（body 形态见 §6.1，**必须带 `code`**） |
| 504 | `upstream_timeout` / `request_timeout` | 模型面：单成员超时 / 请求预算到期 |

模型面**不返回 499**：客户端取消不写响应，只记日志（[ADR 0016](adr/0016-outbound-error-contract-and-truth-layer.md)）。上游故障统一为 502/504，不得伪装成 4xx。

`code` 为稳定字符串，**调用方 AI 应据此分支**，不要解析 `message`。

---

## 4. 资源对象

### 4.1 Channel

```json
{
  "name": "channel-a",
  "type": "openai",
  "base_url": "https://vendor.example/v1",
  "models": ["model-1", "model-2", "model-3"],
  "param_override": {},
  "enabled": true,
  "config_error": null,
  "proxy": "",
  "prices": [
    { "model": "model-1", "input": 10, "output": 20, "cache_read": 1, "cache_write": 2 },
    { "model": "model-2", "input": 10, "output": 20, "timezone": "Asia/Shanghai",
      "bands": [
        { "days": [1, 2, 3, 4, 5], "start": "00:30", "end": "08:30", "input": 5, "output": 10 }
      ] }
  ],
  "rate_limits": [
    { "model": "model-1", "max_concurrency": 2, "max_rpm": 12, "queue_limit": 32, "queue_wait_seconds": 30 },
    { "model": "model-2", "max_concurrency": -1 }
  ],
  "model_mapping": { "model-1": "vendor-a/model-1" },
  "key_set": true,
  "key_prefix": "sk-a",
  "created_at": "2026-09-14T12:00:00Z",
  "updated_at": "2026-09-14T12:00:00Z"
}
```

- **渠道名是全局唯一标识**：管理面所有路径参数、车道成员、批量运维端点都以**渠道名**寻址；名称经 `TrimSpace` 后精确匹配，必须唯一。创建、改名、复制、批量添加与导入都不得产生重名：命中既有渠道 → `409 conflict`（`details.name`）；**历史数据已重名**时，任何按名寻址的读写一律 `409 channel_name_ambiguous`（`details.name` / `details.count`），**不得静默取第一条**。启动时会扫描重名并在日志中列出，数据清理完成后自动建立唯一索引。
- `config_error`：**只读结构化配置错误**，无错误时为 `null`，有错误时为 `{code, message, path}`。
  `code` 是稳定机器码（如 `invalid_json` / `invalid_value` / `missing_required` / `ambiguous_reference`），
  `message` 是可展示的脱敏摘要，`path` 是出错字段的 JSON Pointer；**不得包含原始配置值、密钥、URL 查询串、
  请求头或任何敏感片段**。配置解析是纯函数，getter 发现坏配置时只投影错误，**不得静默清空缓存、数据库或返回空值**。
  管理面写入仍按原契约拒绝非法配置；请求路径对已有坏配置 fail-closed，受影响成员不可用且不发上游。
- `models`：本渠道提供的**模型清单**（模型名）。它既是"该渠道能提供什么"的目录，也是控制台成员选择器的候选来源（成员可任选任意渠道的任意模型，[ADR 0006](adr/0006-lane-free-member-composition.md)）。声明**不等于可调用**：必须存在同名启用车道才可路由（[routing-spec-v1.md](routing-spec-v1.md) §1.1、ADR 0005）；**声明/新增模型绝不自动建车道**，未配车道的模型请求返回 `503`。可用 `POST /api/channels/{name}/sync-models` 从上游拉取模型清单（渠道编辑器内手动触发）。
- **渠道没有 `priority` 与 `weight`**（已物理删除）：路由顺序完全由车道成员顺序决定。请求体里出现这两个字段会被忽略（不报 400），旧导出文件导入时同样忽略。
- **写**：body 可含 `"key": "<明文>"`；**读**：一律不含 `key`，只有 `key_set` 与 `key_prefix`（明文前 4 字符，短密钥不整串回显）。`PUT` 时若省略 `key` 则保留原值。
- `type` 取值见 `GET /api/capabilities` 的 `adapters`。
- `base_url`：**允许带版本段或完整端点结尾**。对 OpenAI/Anthropic/Gemini 渠道，网关拼接上游路径前会**剥掉结尾的完整端点**（`/chat/completions`、`/responses[/compact]`、`/messages`、`/completions`、`/embeddings`）**与版本段**（`/v1`、`/v1beta`、`/v1alpha`），因此下面三种写法等价、不会出现 `/v1/v1` 或 `…/v1/chat/completions/v1/…`：
  `https://host` ≡ `https://host/v1` ≡ `https://host/v1/chat/completions`。
  旧数据（只填 host 或版本段）行为不变；Custom(8) 的 `base_url` 原样保留（支持 `{model}` 变量与完整端点）。
- `prices`：**渠道级上游单价**（人民币 / 百万 token），只用于成本折算；同一模型在不同渠道可配不同采购价。**渠道未配价即不折算（0）——没有全局单价层**。省略该字段时保持原值。**可选峰谷**：价格行可带 `timezone`（默认 `Asia/Shanghai`）与有序 `bands`；band 字段 `days`（1–7，周一=1，**指时段起始日**）、`start`/`end`（HH:MM，左闭右开，`start > end` 允许跨午夜）、`input`/`output`/`cache_read`/`cache_write`（缺省继承行级值）。按**请求开始时间**在该时区匹配第一条命中，未命中用行级字段兜底；每行 ≤64 个 band，允许重叠（先命中者生效）。校验失败 → `400 invalid_prices`。旧单层价格等价于全天一个 band，无需迁移。
- `rate_limits`：**出站准入控制**（routing-spec §3.2、[ADR 0012](adr/0012-outbound-admission-control.md)），按渠道声明的模型名寻址，与 `prices` 同口径。每行字段：`model`（非空、同渠道内唯一）、`max_concurrency`（同时在上游的请求上限，`0` = 不限制、**`-1` = 自适应 AIMD**）、`max_rpm`（滑动 60 秒窗口内的上游尝试次数上限，`0` = 不限制）、`queue_limit`（每成员排队上限，`0` = 默认 32）、`queue_wait_seconds`（单请求最长排队秒数，`0` = 不排队）。**两个固定上限默认 `0`（不限制）**——实测现有流量的在飞峰值仅 9，默认闸门只增加延迟；需要限流时按渠道显式开启。**省略该字段 = 保持原值**（与 `prices` 一致）；显式 `[]` = 清空。校验失败 → `400 validation_failed`（`max_concurrency < -1`、`max_rpm < 0`、`queue_limit < 0`、`queue_wait_seconds < 0` 均为非法）。槽位、RPM 窗口、自适应上限与排队数是进程内运行态，重启清空；探活/渠道测试不排队、不计 RPM。准入排队超界时模型面返回 `429` + `Retry-After`（routing-spec §4.2），日志 `error_kind=local_throttle`。**启用限流/自适应的成员，上游 429 不再写成员冷却**（只降并发 + 暂停 1 秒，routing-spec §3.2）。
- `status_code_mapping`：**已删除**（[ADR 0016](adr/0016-outbound-error-contract-and-truth-layer.md)）。对外状态码由网关统一投影，渠道配置不得改变；旧导出文件中的该字段在导入时忽略并计入 `warnings`。
- `model_mapping`：**渠道模型映射**（JSON dict，**模型名 → 上游真名**），用于上游命名与成员所选模型名不一致的情况。**这是上游改名的唯一入口**（成员级改名已移除，[ADR 0008](adr/0008-member-stores-selected-model.md)）：成员上游真名恒为 `model_mapping[成员所选模型] ?? 成员所选模型`，改一次即对该渠道所有车道成员生效。省略该字段时保持原值。

### 4.2 Lane

```json
{
  "name": "lane-alpha",
  "enabled": true,
  "mode": "failover",
  "active_member": "",
  "config": {
    "member_max_attempts": 3,
    "member_retry_interval_seconds": 3,
    "member_non_stream_response_timeout_seconds": 120,
    "member_stream_first_event_timeout_seconds": 120,
    "member_cooldown_seconds": 60,
    "member_affinity_seconds": 0
  },
  "members": [
    { "channel": "channel-a", "model": "model-x", "public_alias": "", "priority": 3, "enabled": true },
    { "group": "group-alpha", "priority": 2, "enabled": true },
    { "channel": "channel-b", "model": "model-x", "public_alias": "", "priority": 1, "enabled": false,
      "overrides": { "member_max_attempts": 1 } }
  ],
  "orphan_member_count": 0,
  "created_at": "2026-09-14T12:00:00Z",
  "updated_at": "2026-09-14T12:00:00Z"
}
```

- 成员在请求/响应中用 `channel`（渠道名）引用，不暴露内部 ID。
- **`members` 元素两态（成员组，[ADR 0009](adr/0009-member-groups.md)）**：数组元素是**散成员**（`{channel, model, public_alias, priority, enabled, overrides}`，既有形态）或**组引用**（`{group, priority, enabled}`）——组引用引用一条[成员组](#45-membergroup)（§4.5），在链上占一个位置，解析时展开为该组的成员区段（routing-spec §1.4）。组引用的 `enabled` 是**车道级引用开关**（只影响本车道），与组实体的全局 `enabled` 是两层（两层开关的生效判定与留痕见 routing-spec §1.4）。**组不排他**：组与散成员、组与组允许重叠——唯一性只保留散成员之间与组内成员之间各自 `(渠道, 所选模型)` 唯一（重复提交 `422 duplicate_member`），同一 `(渠道, 所选模型)` 既在组区段里又以散成员出现在同一条车道是合法配置（两个独立成员条目，各参与一次选路）。组引用元素的 `public_alias`/`overrides` 不存在（这两者定义在组内成员上，组实体侧维护）；manual 的 `active_member` 点名组内成员的标签照旧（`channel/model` 或组内成员别名）。引用不存在的组名 → `422 unknown_member_group`。
- **`mode` 只有 `failover`（默认）与 `manual`**；`weighted` / `round_robin` 已删除，传入返回 `422 invalid_mode`。
- **`priority` 是车道内顺序，数字大者优先**（示例中的 2/1 表示 channel-a 先试）。控制台按成员行的位置维护顺序（**拖拽或上移/下移**，见 ui-spec §6.3），写库即该值；成员数组顺序与 `priority` 降序一致，界面不暴露 `priority` 数字输入。
- **成员没有 `weight` 字段**（随 `weighted` 模式一并删除）；旧配置里出现会被忽略。
- `overrides` 为成员级六键覆盖，省略字段表示继承车道。**读回口径**：`GET /api/routes/{model}`（编排器草稿来源）**恒回**，无覆盖时为 `{}`；`GET /api/lanes/{name}`（纯查看面）只在有覆盖时给出——"缺席"与"空对象"在继承语义下等价，不影响回填（§5.7）。
- **`config` 是键级补丁（单处规范）**：`PUT /lanes/{name}` 省略整个 `config` = 保持原值；给出对象时，**缺席的键保留原值**，显式给出的键覆盖（给出全部六键即整体替换）。缺少"部分键"必须保留而不是回落 0——`member_retry_interval_seconds` 的合法值包含 `0`，把缺席当零值会把"没配这个字段"静默变成"显式不重试"（2026-11-27 生产实修踩过）。未知键、负值、超上限一律 `400 validation_failed`（`hint` 指出字段），且失败不写库。新建车道时缺席键在读取/生效时回落到 `lane_defaults`（§6.9）。
- **成员级 `enabled`（人工停用开关，可逆）**：`false` 表示"该成员临时不参与选路"，**不是删除成员的别名**——它仍留在成员链里、仍占 `priority`、仍出现在所有成员读端点与导出文件里，随时可重新打开。后果固定为：failover 跳过该成员并在 `attempts[].status` 留痕为 `disabled`（与 `cooldown`/`circuit_break`/`skipped` 可区分，算法见 routing-spec §2.2/§9）；`manual` 模式下 `active_member` 被关闭时该模型按"**无可用**"处理，**不换人**（manual 没有替代者，见 routing-spec §2.1）；**切换开关不写冷却、不改熔断状态**（冷却/熔断是运行态故障统计，开关是配置态人工干预，两者不得互相污染）。把一条车道的成员**全部**关闭后，模型仍在 `GET /api/models` 列出、调用返回 `503 no_available_member`——与"上游全挂"同形，但排障时靠 `disabled_member_count`（§5.7）与健康快照的 `enabled`（§6.5）区分"我关的"与"上游挂了"。**全部成员被关闭不是写入错误**：它不同于空成员链（后者仍按 `422 lane_has_no_members` 拒绝），"关掉一切但保留配置"是合法的人工干预状态。**同理，`manual` 车道的 `active_member` 指向一个被停用的成员也不返回 422**——该组合运行期必然 `503` 且不换人，但"先关成员、再改别的配置"是合法的中间态，硬拒会把调用方锁在编辑之外；界面必须行内告警让用户看见（ui-spec §6.3），API 侧不拦。
- **`enabled` 的写入是三态（可空布尔）**：请求体成员**省略** `enabled` 时，**新建成员按"启用"处理、既有成员保留原值**；显式 `true`/`false` 生效。"既有成员"按成员唯一键 `(channel, model)` 与该车道当前成员链匹配（ADR 0006/0008）；改了这个键即视为新成员，按"新建 → 启用"处理。**为什么必须三态**：成员写入是**全量替换**（§5.2），若缺省按 `false` 处理，任何不带该字段的调用方一发请求就会把整条成员链关掉。
- **开关不进 `overrides`**：`overrides` 是六键**数值**覆盖容器（六个 `*int`，`nil` = 继承车道），人工停用是一等配置态选路概念；混进去会让"继承车道"与"人工关闭"共用一个 JSON 串，并整体承受 §5.2 全量替换的清空风险。
- **成员级字段的读写闭环（通则，强制）**：任何新增到车道成员上的字段，必须同时满足 ①**读端点回传**（`GET /api/lanes/{name}` **与** `GET /api/routes/{model}`）、②前端读入编排器草稿、③保存时带回。成员写入是全量替换（先删光该车道成员再整体重插），**前端读不到即不回传 → 一次控制台保存就把该字段清空**。`overrides`、`public_alias`、`enabled` 一律按这条收口（`GET /api/routes/{model}` 的字段清单见 §5.7）。**`upstream_model` 不属于这条**——它是服务端由渠道映射推导出的只读派生值（[ADR 0008](adr/0008-member-stores-selected-model.md)），前端不回传、也不得回传。
- **成员布尔值的命名规则（单处规范，防止一处两种拼法）**：管理面 JSON 里成员是否参与选路**一律用正向 `enabled`**——写端点（§4.2 / §5.2）、读端点（`GET /lanes/{name}`、`GET /routes/{model}`、`GET /lane-summaries`）、健康快照与 SSE（§6.5）全部同此，**不存在"写面 enabled、展示面 disabled"这种分裂**。取反只在两个地方出现，且各自合理：① **Go 侧字段一律反向**——存储是 `LaneMember.Disabled`、解析态是 `RouteMember.Disabled`（两者同向，零值 = 启用/参与选路；为绕开 GORM 忽略零值导致全站停用，也避免正向字段的零值把忘记置真的构造点静默变成"已停用"，见 routing-spec §1.2），映射在 API 边界做一次；② **`disabled` 作为 `attempts[].status` 的枚举值**（§4.4）与 **`disabled_member_count` 计数名**（§5.7）保留——它们描述"因人工停用而被跳过/有几个被停用"，是独立命名空间，**不得**被顺手统一成 `enabled`。
- **`active_member` 仅 `manual` 模式使用**：人工指定的成员（成员的 `public_alias`，或 **`channel/model`** 标签，`model` = 成员所选模型；空串表示未指定）。成员身份稳定，不随渠道映射改动漂移。`orphan_member_count` 是成员中"渠道已不存在"的悬空数量（只读，不落库）；`created_at` / `updated_at` 为车道时间戳。
- **`priority` 是车道间显示顺序**（数字大者靠前，同值按名称升序）：只影响管理面路由页的排列，**不参与选路**——车道是彼此独立的路由键，没有"先试哪条车道"的概念。新建车道默认 `0`；整体拖拽排序走 §5.7 的 `PUT /api/lanes/order`。与成员组 `priority`（§4.5）同口径，但两者作用域不同：组顺序影响选料器排列，车道顺序只影响路由页排列。
- **每条车道都是显式对象**：`GET /lanes` 就是全部路由入口，不存在隐藏的自动链（ADR 0005）；没建车道的模型一律 `503`。
- **请求级不可变路由快照（ADR 0014）**：`PBRServe` 每个请求只解析一次车道，客户端密钥 policy、成员、渠道配置、模型映射、六键与准入配置来自同一快照；重试不重新读取另一版本配置。对外 Lane 对象仍是持久配置投影，不暴露内部快照；若成员引用的渠道快照含 `config_error`，该成员在请求路径 fail-closed，health 的成员条目按 §6.5 返回同样的结构化错误。

### 4.3 ClientKey

```json
{
  "name": "client-a",
  "enabled": true,
  "lane_policy": { "mode": "all", "allow_lanes": [], "deny_lanes": [] },
  "ip_allowlist": [],
  "rate_limit_rpm": 0,
  "max_concurrency": 0,
  "expires_at": null,
  "notes": "",
  "key": "pbr-a1b2c3d4e5f6g7h8i9j0k1l2m3n4o5p6",
  "key_prefix": "pbr-a1b2c3d4",
  "created_at": "2026-09-14T12:00:00Z",
  "updated_at": "2026-09-14T12:00:00Z",
  "last_used_at": null
}
```

- `lane_policy.mode ∈ all | allow`；生效车道 = `(all ? 全部 : allow_lanes) - deny_lanes`。默认 `all` 且不拒绝任何车道（见 [token-spec-v1.md](token-spec-v1.md) §3.2）。
- 每项含 `"key"`：当前 PBR 实例创建或轮换时生成的明文密钥；`key_prefix` 为前 12 字符展示前缀，恒有值。配置快照不包含明文密钥，恢复后需重新创建或轮换。

### 4.4 RequestLog（见 §5.5 观测端点的响应）

```json
{
  "id": 12345,
  "ts": "2026-09-14T12:00:00Z",
  "lane": "lane-alpha",
  "request_model": "lane-alpha",
  "route_source": "explicit",
  "channel": "channel-b",
  "channel_id": 7,
  "upstream_model": "model-x",
  "key_name": "client-a",
  "token_id": 3,
  "user_id": 0,
  "username": "",
  "type": 2,
  "ip": "",
  "inbound_format": "openai",
  "success": true,
  "http_status": 200,
  "error_kind": "",
  "error_summary": "",
  "prompt_tokens": 1200,
  "completion_tokens": 340,
  "cache_read_tokens": 0,
  "cache_write_tokens": 0,
  "reasoning_tokens": 0,
  "ttft_ms": 420,
  "total_ms": 3100,
  "is_stream": true,
  "session_id": "sess-a1b2c3",
  "session_key": "9f86d081884c7d659a2feaa0c55ad015",
  "subagent": "",
  "parent_subagent": "",
  "parent_session_id": "",
  "client": "claude",
  "client_group": "claude",
  "client_name": "Claude Code",
  "context_tokens": 48210,
  "context_window": 200000,
  "context_counted": true,
  "context_status": "ok",
  "masked_count": 2,
  "mask_blocked": false,
  "mask_status": "ok",
  "mask_took_ms": 18,
  "mask_hits": [
    { "kind": "API_KEY", "by": "rule", "placeholder": "{{API_KEY_k3v9x2mq}}",
      "head": "sk-", "len": 51, "n": 1, "action": "" },
    { "kind": "EMAIL", "by": "rule", "placeholder": "{{EMAIL_b5puzbfv}}",
      "head": "o", "len": 18, "n": 1, "action": "" }
  ],
  "total_attempts": 2,
  "estimated_cost": 0.02,
  "price_band": -1,
  "attempts": [
    { "attempt_num": 1, "member": "channel-a/model-x", "status": "failed",
      "duration_ms": 800, "error_kind": "timeout", "msg": "stream first event timeout" },
    { "attempt_num": 2, "member": "channel-b/model-x", "status": "success", "duration_ms": 2300 }
  ]
}
```

`status ∈ success | failed | cooldown | circuit_break | skipped | disabled | throttled`。`disabled` 表示该成员被人工停用（成员级 `enabled=false`，§4.2）而被跳过——**不是故障**，与 `cooldown`/`circuit_break`/`skipped`（运行态不可选）必须可区分；`disabled` 的尝试不产生冷却、不计入熔断。`throttled` 表示该成员因**本地出站准入**（并发槽位满、排队超界或队列满，routing-spec §3.2）未被使用——同样不是故障，不写冷却、不计熔断；该条带 `wait_ms`（实际排队时长）。排队后成功提交的尝试（后续 `success`/`failed`）同样带 `wait_ms`；`0`/省略表示没有排队。

`route_source` 为路由来源（`explicit` / `unconfigured` / `disabled` / `test`——`test` 为渠道测试等管理动作记录）；`inbound_format` 为入站协议（`openai` / `anthropic` / `gemini` / `embeddings` / `openai_responses`）；`error_kind` 与 `error_summary` 记录最终失败分类与摘要（成功时为空）。**`error_kind` 取值域** = routing-spec §4.1 的分类：`soft_rate_limit` / `soft_transient` / **`timeout`**（我方成员级 deadline 到期：流式首帧/非流式响应/响应头等待超时；冷却熔断与 `soft_transient` 同档，但**不在同一成员原地重试**）/ `hard_auth` / `hard_quota` / **`config_invalid`**（成员映射与上游套餐/模型清单不匹配，routing-spec §4.1.4；写冷却、不计熔断/连续拒绝，永不作为请求级透传）/ **`upstream_reject`**（上游对该成员的拒绝：400/422 或流内 error 帧；会被车道内部换成员消化，只在"所有成员都拒绝"时成为最终失败）/ `client_error` / `bad_response` / `canceled`，以及 **`local_throttle`**（本地出站准入排队超界/队列满，routing-spec §3.2；只出现在请求日志，**不是成员失败分类**，不写冷却、不计熔断，成员 `last_error_kind` 不出现该值），以及 **`request_timeout`**（请求级选路预算 240s 到期，routing-spec §8；HTTP 504，只出现在请求日志，不写成员运行态、不登记 `lane_unavailable`）。**一个例外**：流式请求已提交后收到的流内 error 帧（routing-spec §4.4）——传输层记 `success=true` + 200（客户端确实拿到了 200 流），但 `error_kind=upstream_reject`、`error_summary` 记上游报文，使这类此前完全不可见的失败可被检索。`total_ms` 为**收尾实测毫秒**（优先于 usage 的秒级换算；usage 仅在明细没有耗时时兜底），`ttft_ms` 为流式首帧毫秒。**`is_stream` 是入站请求的流式标记**（OpenAI/Claude 的 `stream`、Gemini 的 `:streamGenerateContent`、Responses/Realtime 等），必须在请求开始就写入；失败/取消/超时即使没有 usage 也必须保留，不得因 `tokenUsage` 缺失而默认 `false`（2026-12-01 修：ZCode 流式大请求曾被记成非流式，误导排障）。超过 `log_retention_days` 后 `attempts`/`error_summary`/`mask_hits` 会被清空，但汇总列（含 `total_attempts`、`error_kind` 与 token/成本/耗时）永久保留。**`total_attempts` 只统计真正发往上游的 `success`/`failed` 尝试，不含 disabled/skipped/cooldown/circuit_break/throttled 留痕**（routing-spec §9；输出速度样本依赖该口径）。`estimated_cost` 为该请求按渠道级 `prices` 折算的上游花费（单位元；渠道未配价即 `0`）。`price_band` 为命中的峰谷时段下标（-1 = 未命中、使用行级兜底价；旧单层价格恒为 -1）。**缓存折算按 `usage_semantic` 区分**：`openai`/`gemini`（含历史空值）的 prompt 含缓存命中，计费输入 = `prompt − cache_read`；`anthropic` 的 prompt 不含缓存，全额计输入价（design §16.9#7）。**所有日志统一写 `request_logs` 一张表**：`type` 区分消耗（2）与错误（5）；模型面请求的 `user_id/username/ip` 为空（调用方身份是客户端密钥 `key_name`），渠道测试等管理动作记录管理员。基座 `logs` 表停写（历史数据保留只读）。

**会话与客户端**：`session_id` / `session_key` / `client` / 子代理字段的提取与归一口径见 [usage-spec-v1.md](usage-spec-v1.md) §3–§4。`session_id` 为空表示未归属；`client` 是 magpie `AgentOf` 语义的原始结果（库保留 `curl` 等产品名），只作展示与聚合，不参与鉴权或选路；`client_group` 把 HTTP 库/运行时/SDK 与 `other` 归为 `script`，`client_name` 是已知 agent 的显示名——两者都是后端计算的展示字段，控制台不得自建第二张客户端表。`context_*` 是每条 chat-like 请求的上下文摘要（token 数/窗口/是否已按上游计数校准/解析状态，见 usage-spec §5–§6）；列表项只带这四个摘要字段，**完整分区明细只在 `GET /api/logs/{id}` 返回**：

```json
"context": {
  "version": 1, "status": "ok", "tokens": 48210, "estimated_tokens": 51000,
  "window": 200000, "counted": true, "held": false, "turns": 6, "truncated": false,
  "parts": [
    { "kind": "system", "tokens": 4200, "items": [
      { "name": "Agent prompt", "tag": "prompt", "tokens": 3800 } ] },
    { "kind": "tools", "tokens": 12000, "items": [
      { "name": "mcp__fs", "tag": "mcp", "n": 8, "tokens": 9000 } ] },
    { "kind": "chat", "tokens": 21000, "items": [
      { "name": "3", "tag": "turn", "tokens": 5000 } ] }
  ]
}
```

`context.status ∈ ok|unsupported|too_large|unavailable`（usage-spec §5.6）；`context` 为 `null` 时按 `context_status` 解释，**不得显示为 0% 或伪造窗口**。`window=0` 表示模型目录未配置上下文窗口。上限：每分区最多 24 个物品、`parts` JSON ≤64 KiB（超出置 `truncated=true`）；物品只有名称/标签/计数/token，**没有任何 prompt/回复正文**。

**隐私脱敏**：`masked_count` 是替换处数（`warn` 不计），`mask_blocked` 表示请求因 `actions[kind]=block` 被拦截；`mask_status ∈ ok|partial|model_unavailable|truncated|unsupported|restore_failed|off`；`mask_hits` 只含 `kind/by/placeholder/head/len/n/action`，**不含原值或正文**（privacy-spec §7）。列表项带 `masked_count`/`mask_blocked`/`mask_status`，完整 `mask_hits` 只在 `GET /api/logs/{id}` 与 `/api/privacy/records` 返回。

### 4.5 MemberGroup

```json
{
  "name": "group-alpha",
  "enabled": true,
  "priority": 10,
  "members": [
    { "channel": "channel-a", "model": "model-x", "public_alias": "", "priority": 2, "enabled": true },
    { "channel": "channel-b", "model": "model-y", "public_alias": "", "priority": 1, "enabled": true,
      "overrides": { "member_cooldown_seconds": 120 } }
  ],
  "referenced_by": ["lane-alpha"],
  "created_at": "2026-10-25T12:00:00Z",
  "updated_at": "2026-10-25T12:00:00Z"
}
```

- 成员组的成员与车道散成员**同构**：`channel`（渠道名）+ 所选 `model` + `public_alias` + `priority`（**组内顺序**，数字大者优先，数组顺序即写库顺序）+ `enabled`（组内成员级人工停用，三态写入口径同 §4.2）+ `overrides`（成员级六键覆盖，进入所有引用它的车道共享）。
- 组名全局唯一，与渠道名、车道名互不冲突（各是独立命名空间）。
- **`priority` 是组间显示顺序**（数字大者靠前，同值按组名升序）：只影响管理面列表与选料器的排列，**不参与选路**；车道只决定组引用在链上的位置，组内成员顺序仍由 `members[].priority` 表达。新建组默认 `0`；整体拖拽排序走 §5.2.1 的 `PUT /api/member-groups/order`。
- **组可以为空**：空组是合法的占位配置（先建组、后填成员），创建/更新都不再拒绝 `[]`。空组展开后贡献零个成员，不改变车道链上的其他成员；若车道链展开后一个有效成员都没有，则按既有"无可用"语义返回 `503`（不是配置写错误，也不是删除车道的理由）。
- 组内 `(渠道, 所选模型)` 唯一（同车道口径）；引用了悬空渠道的成员同样标 `orphan`（只读）。
- **两层开关**：本对象的 `enabled` 是**组全局开关**；车道侧引用元素另有自己的 `enabled`（§4.2）。两层开关与组内成员停用的生效判定：routing-spec §1.4。
- `referenced_by`（只读）：引用该组的车道名列表，供删除确认与排障。
- **删除组 = 级联清理**：从所有引用车道移除该组引用；因此成员链为空的车道整条删除。响应附 `cleaned_lanes`（仍存车道）/ `deleted_lanes`（被级联删除的车道）。
- 组不嵌套（组内元素只能是成员）；组没有模式与六键默认值。

### 4.6 Session（`GET /api/logs/sessions` 的元素）

```json
{
  "session_id": "sess-a1b2c3",
  "session_key": "9f86d081884c7d659a2feaa0c55ad015",
  "first_ts": "2026-11-14T08:00:00Z",
  "last_ts": "2026-11-14T09:30:00Z",
  "requests": 42,
  "successes": 40,
  "errors": 2,
  "prompt_tokens": 210000,
  "completion_tokens": 18000,
  "cache_read_tokens": 150000,
  "cache_write_tokens": 12000,
  "reasoning_tokens": 4000,
  "estimated_cost": 1.23,
  "clients": ["claude"],
  "client_groups": ["claude"],
  "models": ["model-x"],
  "lanes": ["lane-alpha"],
  "last_model": "model-x",
  "last_client": "claude-code",
  "context_peak_tokens": 48210,
  "context_window": 200000,
  "context_requests": 40,
  "parent_session_id": ""
}
```

- `requests` / `successes` / `errors` 统计窗口内该会话的全部模型面请求（含失败）；token 与成本为窗口内求和。
- `clients` / `client_groups` / `models` / `lanes` 是窗口内出现过的去重值，按字典序，**最多各 20 个**（超出截断；完整清单用请求列表过滤）。`clients` 是 `AgentOf` 原始值，`client_groups` 把库与 `other` 归为 `script`。
- `last_model` / `last_client` 取窗口内最新一条请求的值。
- `context_peak_tokens` = 窗口内最大 `context_tokens`；`context_window` = 窗口内最大 `context_window`；`context_requests` = `context_tokens > 0` 的请求数。三者用于会话列表的上下文占用条；`window=0` 时只显示 token 不显示百分比。
- `parent_session_id` 取窗口内首个非空 `parent_session_id`（Codex 派生会话），可为空。
- 列表响应另含 `summary`（同筛选条件下的**整个窗口**，不是当前页）：`{sessions,requests,successes,errors,prompt_tokens,completion_tokens,estimated_cost}`；控制台 KPI 必须读它，不得把当前页求和当窗口总量。
- 会话详情（`GET /api/logs/sessions/{key}`）在该对象上追加 `request_items`（分页的 RequestLog 列表，每项带**紧凑 `context`**：`{tokens, window, counted, status, parts:[{kind, tokens}]}`，不含物品明细）与 `context_series`（`[{ts,id,tokens,window}]`，最多 500 点，超出置 `context_series_truncated=true`）。`requests` 仍是窗口内的请求计数，不与列表同名。

---

## 5. 端点总表

### 5.1 系统 / 发现

| 方法 | 路径 | 说明 |
|---|---|---|
| GET | `/api/health` | 存活与依赖状态（**免鉴权**） |
| GET | `/api/version` | 版本与构建信息（**免鉴权**）：`{version, api, build_time, uptime_seconds}`；**不回显数据库路径**（§2.9） |
| GET | `/api/setup/status` | `{initialized}`（免鉴权） |
| POST | `/api/setup` | 首次设置登录口令，**签发会话 Cookie** 并返回派生管理密钥（仅未初始化时可用） |
| POST | `/api/auth/login` | 口令校验通过→**签发会话 Cookie**，并返回派生管理密钥 |
| POST | `/api/auth/logout` | 清除会话 Cookie |
| GET | `/api/auth/session` | 查询会话状态（**免鉴权**）：`{authenticated, stale}`；`stale=true` 表示携带了已失效的会话 Cookie（口令已变更），服务端同时下发清除 Cookie（详见 token-spec §2.5.1） |
| POST | `/api/auth/password` | 修改口令（会改变管理密钥；旧会话随之失效，当前会话自动续签）。**`PBR_ADMIN_KEY`/`PBR_ADMIN_KEYS` 生效时返回 409 `conflict`**：环境变量管理密钥优先，口令变更不影响实际生效的密钥 |
| GET | `/api/capabilities` | 适配器、模式、能力枚举。其中 `async_objects` 为 `{lane_header, files, batches, anthropic_files}`：`lane_header` 固定 `"X-PBR-Lane"`；`files`/`batches` 表示 OpenAI 异步对象端点已注册；`anthropic_files` 表示网关侧 Anthropic Files 存储已启用（`anthropic-beta: files-api-*` 分流，不需要 lane 头，见 ADR 0011） |
| GET | `/api/openapi.json` | OpenAPI 3 文档（**免鉴权**） |
| GET | `/metrics` | **Prometheus 文本格式**（复用管理密钥 Bearer；不在 `/api` 前缀下）。指标：`pbr_requests_total{model,lane,channel,status}`、`pbr_request_duration_seconds`（histogram）、`pbr_ttft_seconds`（histogram）、`pbr_tokens_total{model,kind}`、`pbr_cost_total{model,channel}`、`pbr_upstream_errors_total{kind}`、`pbr_circuit_state{channel}`、`pbr_channel_up{channel}`、`pbr_log_write_failures_total{stage}`、`pbr_stats_outbox_backlog`、`pbr_stats_outbox_dead`、`pbr_route_event_drops_total`、`pbr_route_event_panics_total`，另含 Go runtime 默认指标。只读进程内计数器与路由运行态快照，抓取时不查 DB |

> **根路径文档页不属于 OpenAPI 契约面**：`GET /doc`（面向 AI 的管理 API 手册，`text/markdown`；浏览器 `Accept: text/html` 时返回说明页）、`GET /llms.txt`（与 `/doc` 同源的纯文本手册）、`GET /doc/ui`（复用 Scalar 的交互式文档，指向 `/api/openapi.json`）三者**免鉴权**、返回手册/UI 页面而非可被工具解析的资源，因此**刻意不登记进 `openapi.json`**（其 `servers` 只声明 `/api`）。该边界由 `router/openapi_coverage_test.go` 的 `TestDocRoutesAreOutsideOpenAPI` 固化：三者必须已注册、且不得出现在 openapi 中。
| GET | `/api/system/options` | 全局选项 |
| PUT | `/api/system/options` | 更新全局选项（按字段部分更新：body 中缺席的键保持原值）。可写键：`circuit_failure_threshold`、`circuit_open_seconds`、`circuit_max_open_seconds`、`circuit_rolling_min_samples`、`circuit_rolling_failure_rate`、`circuit_half_open_successes`、`circuit_allowed_fails`（按错误类型的连续失败容忍次数，键为 `hard_auth`/`hard_quota`/`soft_transient`/`timeout`/`bad_response`；**`soft_rate_limit` 键仅为兼容保留、不生效**，429 不计熔断分，见 routing-spec §4.1.1）、`upstream_burst_threshold`、`upstream_burst_window_seconds`、`reject_streak_threshold`（连续“配置可疑”拒绝达到该次数写短期冷却，默认 5，取值 1–1000，见 routing-spec §4.1.3）、`reject_cooldown_seconds`（该冷却时长，默认 300，取值 1–86400）、`log_retention_days`、`probe_concurrency`、`automatic_disable_keywords`（错误分类关键词，只影响成员冷却档位；M7 起不再有 `automatic_enable_channel_enabled` / `automatic_disable_channel_enabled` / `automatic_disable_status_codes`）、**`lane_defaults`**（默认六键，见 §4.2；只影响新建车道与未显式配置的车道） |

### 5.2 车道

| 方法 | 路径 | 说明 |
|---|---|---|
| GET | `/api/lanes` | 列表（cursor） |
| GET | `/api/lanes/{name}` | 详情（含成员）；成员**恒回** `enabled`（§4.2） |
| PUT | `/api/lanes/{name}` | 全量 upsert；`members` **省略 = 保留现有成员链**（防呆：只改开关/六键/启停不会静默清空成员），显式 `[]` 才清空，提供时按数组顺序即优先级。**给出 `members` 即整体替换**：漏发成员就是删除它，漏发成员级字段就是清空它（`enabled` 除外——它是三态，省略 = 既有成员保留原值，§4.2）。`config` 是**键级补丁**：缺席键保留原值，给出全部六键即整体替换（§4.2） |
| POST | `/api/lanes/cleanup-members` | **清理悬空成员**：移除"渠道已不存在"的车道散成员与成员组内成员（历史数据修复入口）；组被清空则整组删除，成员清空的车道/组引用链整条删除。响应含 `cleaned_lanes` / `deleted_lanes` / `cleaned_groups` / `deleted_groups`；`?dry_run=true` 只返回受影响车道名与成员组名（`lanes` / `groups`） |
| PUT | `/api/lanes/order` | **整体排序（拖拽落库）**：body `{names:[...]}` 必须**恰好包含全部车道名各一次**（缺名、重名或未知车道 → 400 `validation_failed`）；按数组顺序把 `Lane.Priority` 重写为 `N..1`；成功 `{"changed":n}`；`dry_run=true` 走 preview。**只改展示顺序，不参与选路**（§4.2） |
| DELETE | `/api/lanes/{name}` | 删除 |
| PUT | `/api/lanes/{name}/members` | 仅替换成员列表（有序全量，语义与 `PUT /lanes/{name}` 的 `members` 完全一致，含 `enabled` 三态与整体替换） |
| POST | `/api/lanes/{name}/probe` | 逐成员探活（**含被人工停用的成员**，探活不经选路、不写运行态，§6.4） |
| GET | `/api/lanes/{name}/health` | 当前冷却/熔断/亲和/人工停用快照（成员形状含 `enabled`，§6.5） |
| POST | `/api/lanes/{name}/circuits/reset` | 清除该车道全部熔断与冷却 |

- **成员别名点名**：`/api/lanes/{name}/health`、`/api/lanes/{name}/probe`、`/api/lanes/{name}/circuits/reset` 的 `{name}` 除车道名外也接受成员 `public_alias`（点名到该别名所属车道，并标记被点名成员，`model.GetLaneByAlias` 解析）；`GET`/`PUT`/`DELETE /api/lanes/{name}` 只按车道名。模型面按路由键解析时同样优先命中同名车道，未命中再按成员别名点名。
- **人工停用某个成员没有专用端点**：走 `PUT /api/lanes/{name}/members`（或整条 `PUT /api/lanes/{name}`），把目标成员的 `enabled` 置 `false`、其余成员原样带回。**不存在"单个成员 PATCH"**——成员链是全量合同，半截写会清空（§4.2 通则）。停用后的成员仍出现在 `/health` 快照与成员链里（它是配置态，不是运行态移除）。
- **审计**：成员开关沿用既有条目，不新增 action——`PUT /lanes/{name}` 记 `action=add|update`、`resource=lane`，`PUT /lanes/{name}/members` 记 `action=update`、`resource=lane_members`，`name` = 车道名，`after_digest` 取**写后回读**的响应摘要（§2.2/§2.7）；改开关必然改变摘要，因此审计可判定"谁把这条成员关掉了"。审计不记成员明文，只记摘要。
- **成员写入含组引用（[ADR 0009](adr/0009-member-groups.md)）**：`PUT /api/lanes/{name}` 与 `PUT /api/lanes/{name}/members` 的 `members` 数组元素两态（§4.2）——散成员与 `{group, priority, enabled}` 组引用。**数组顺序即链顺序（含组引用的位置）**，与既有语义一致；`members` 省略 = 保留现有链（含组引用），显式 `[]` 清空。`enabled` / `mode` / `config` / `active_member` 同样遵循“省略 = 保持原值”，只改开关不会把 manual 重置成 failover，也不会重置六键。判重范围：**散成员之间** `(渠道, 所选模型)` 唯一（重复 → `422 duplicate_member`）；组引用不参与该判重（组不排他，ADR 0009：组内成员与散成员、组与组允许重叠）；引用不存在的组 → `422 unknown_member_group`。

### 5.2.1 成员组

| 方法 | 路径 | 说明 |
|---|---|---|
| GET | `/api/member-groups` | 列表（不分页，含 `referenced_by`）；**组间按 `priority` 降序、同值按组名升序**；组内成员按 `priority` 降序 |
| GET | `/api/member-groups/{name}` | 详情（写后回读同形）；不存在 → 404 `member_group_not_found` |
| POST | `/api/member-groups` | 创建：body `{name, enabled?, members?}`（成员字段同 §4.5，`enabled` 省略 = 启用；`members` 省略/`[]` = 创建空组）；空名 → 422；重名 → 409 `conflict`；成员渠道不存在或重名歧义 → 422 `validation_failed`；组内 `(渠道, 模型)` 重复 → 422 `duplicate_member` |
| PUT | `/api/member-groups/{name}` | 全量 upsert：body 同创建（含 `members` 整体替换，三态 `enabled` 口径同 §4.2）；**`members` 省略 = 保留现有成员**，显式 `[]` = 清空成员（允许空组）；组内顺序/成员/开关的改动对引用它的车道**立即生效**（解析层展开，无缓存重存）；本端点不改组间顺序 |
| PUT | `/api/member-groups/order` | **整体排序（拖拽落库）**：body `{names:[...]}` 必须**恰好包含全部组名各一次**（否则 400 `validation_failed`）；按数组顺序把 `priority` 重写为 `N..1`；成功 `{"changed":n}`；`dry_run=true` 走 preview |
| DELETE | `/api/member-groups/{name}` | **级联删除**：移除所有车道上的该组引用；链因此为空的车道整条删除。成功 `{"deleted":true,"name":"...","cleaned_lanes":[...],"deleted_lanes":[...]}`；确认框必须展示 `referenced_by`（ui-spec §6.3） |

- 审计：`POST/PUT` 记 `resource=member_group`、`action=add|update`（排序记为 `name=order`）；`DELETE` 记 `action=delete`。摘要口径同 §2.7。
- **组的启停即改写 `PUT /api/member-groups/{name}` 的 `enabled`**——组全局关闭后，所有引用它的车道里该组成员立即按"人工停用"跳过（routing-spec §1.4：不写冷却、不动熔断、留痕 `disabled`），重新打开立即恢复。

### 5.3 渠道

| 方法 | 路径 | 说明 |
|---|---|---|
| GET | `/api/channels` | 列表 |
| GET | `/api/channels/{name}` | 详情 |
| PUT | `/api/channels/{name}` | 全量 upsert（`key` 只写不读）；`model_mapping` 为"路由键 → 上游真名"的 JSON dict。**收窄 `models` 时按成员所选模型判定**：被移除模型仍被车道/成员组引用则 409 `conflict`，**车道名在 `error.details.lanes`、成员组名在 `error.details.groups`**（机器可判定，不要解析 message）。`?force=1` 表示调用方已确认引用清单，按**渠道退役同口径**清理（2026-12-01）：从命中车道移除本渠道**被移除模型**的散成员、从命中成员组摘除条目（**组保留**，变空组列在 `groups_emptied`）；成员清空的空车道整条删除。发生清理时响应附带 `cleaned_lanes` / `deleted_lanes` / `groups_affected` / `groups_emptied` |
| DELETE | `/api/channels/{name}` | 删除；被车道或成员组引用时 409 `conflict`，引用它的车道名在 `error.details.lanes`、成员组名在 `error.details.groups`。**严格语义不变**；控制台"删除"入口走下面的 retire |
| POST | `/api/channels/{name}/retire?dry_run=` | **退役编排**（design-v1 §7.9）：事务内 停用 → 移除全部散成员（成员清空的车道整条删除）→ 从成员组移除条目（**组保留**；变空组列在 `groups_emptied`，空组继续作为合法占位）→ 因组变空而失去全部有效成员的车道一并删除 → 删除渠道 → 历史标记（`pbr_request_logs` 按 `member_channel_id`、`pbr_stats_hourly` 的 `channel`/`channel_model` 组键改写为 `原名（已退役 YYYY-MM-DD HH:MM）`）。成功返回 `{"retired":true,"name",lanes_cleaned,lanes_deleted,groups_affected,groups_emptied,manual_lanes_cleared,logs_renamed,stats_rows_renamed,pending_async_objects}`。`dry_run=true` 返回 `{dry_run:true,plan:{...}}`（逐项预览，不落库）；`dry_run` 类别 preview |
| GET | `/api/channels/status` | **全部渠道的状态汇总**（只读）：`?window=24h` 或 `7d`（默认 `24h`）。形状与口径见 §6.12；控制台「渠道状态」页用它一次取全量。任一统计/引用查询失败 → `503 stats_unavailable`（不得用全 0 冒充"没有请求"） |
| GET | `/api/channel-speed` | **按渠道聚合的实时速度**（只读）：`?from=&to=`（省略 = 最近 15 分钟）。按渠道返回请求数、成功率、延迟分位、输出速度（干净样本 tps）与 Token；只返回配置的渠道，空闲渠道也出现并带零值。形状与口径见 §6.14 |
| GET | `/api/channels/{name}/status` | **单渠道状态详情**（只读）：配置摘要 + 车道引用 + 成员运行态（冷却/熔断）+ 窗口统计与逐日序列 + 最近失败 + 探活历史 + 上游模型变动提示。形状与口径见 §6.12；任一项统计/引用/日志查询失败 → `503 stats_unavailable`，不返回全 0 的假状态 |
| POST | `/api/channels/{name}/test` | 单渠道探活；**每次探活写一条探活记录**（`pbr_probe_logs`，见 §6.11），供渠道状态页的"探活历史"。响应形状不变，另新增 `penalty_cleared`（`{lanes, members}`）：探活成功时清除该成员在**所有车道**的冷却与熔断（routing-spec §5.4）。可选 `?model=` 指定探活模型，缺省取渠道声明清单的第一个。**管理面渠道页的直连/批量模型测试走既有测试入口，成功时同样按本语义清惩罚态；它不写探活历史**（历史只由本端点落库），避免两个测试入口给出相反的恢复结论 |
| POST | `/api/channels/{name}/sync-models` | 从上游拉取模型清单并回写 `models`（`?dry_run=` 只返回差异）。**上游返回空清单时默认拒绝清空**（需 `?force=1`）；被移除模型仍被车道/成员组引用则 409，车道名在 `referenced_by`、成员组名在 `groups`。`?force=1` 表示已确认引用清单，按**渠道退役同口径**清理散成员与成员组条目（组保留，变空组列在 `groups_emptied`），空车道删除。响应附带 `cleaned_lanes` / `deleted_lanes` / `groups` / `groups_affected` / `groups_emptied` |

### 5.3.1 渠道批量运维

这些是"完全运维"所必需、此前只在控制台基座路径可用的动作，现提升为稳定契约。
**响应信封**：本节与 §5.3.2–§5.3.4 与 §5.1–§5.8 的**其余端点完全一致**——成功返回下方逐条列出的裸对象（动作类为语义化最小对象），失败为 §3 的错误包络 + 真实 HTTP 状态码。**没有 `{success,message,data}` 包装。**

| 方法 | 路径 | 说明 |
|---|---|---|
| POST | `/api/channels/batch/status` | 批量启用/停用：body `{channels:[name], status:1\|2}` 或 `{ids:[int], status}`（**二者只能给一个**）；成功 `{"changed":n}`；空目标或 status 非法 → 400；名字不存在 → 404 `channel_not_found`（`details.unknown`） |
| POST | `/api/channels/batch/tag` | 批量设置标签：body `{channels:[name], tag:string\|null}` 或 `{ids, tag}`；成功 `{"changed":n}`；错误同上 |
| POST | `/api/channels/batch/copy` | 复制渠道：body `{channel:name, suffix?, reset_balance?}`；成功 = **写后回读的渠道对象**（与 §4.1 同形）；名字不存在 → 404 |
| POST | `/api/channels/batch/fetch-models` | 拉取上游模型清单（不落库）：body `{channel:name}`、`{channel_id:int}` 或 `{base_url, key, type}`；成功 `{"models":[...]}`；上游失败 → 502 `upstream_error`。**注意**：`{channel_id}`/`{channel}` 目前仅支持 Advanced Custom 渠道（`buildAdvancedCustomModelPreviewChannel`），普通渠道请用 `GET /api/channel/fetch_models/{id}`；控制台已不再调用本端点（ui-spec §6.4） |
| PUT | `/api/channels/by-tag` | 按标签批量改配置（改 `models` 时同样受车道引用守卫）；成功 `{"tag":"t","updated":true}`；被引用 → 409 + `details.blocked` |
| POST | `/api/channels/by-tag/status` | 按标签批量启停：body `{tag, status}`；成功 `{"tag":"t","enabled":bool}`；tag 空或 status 非法 → 400 |
| GET | `/api/channels/by-tag/models` | 按标签取模型清单：`?tag=`；成功 `{"tag":"t","models":[...]}`；tag 空 → 400 |
| DELETE | `/api/channels/disabled` | 删除**全部已停用**渠道；成功 `{"deleted":n}`；被车道引用时整批拒绝 409 + `details.blocked` |
| POST | `/api/channels/upstream-updates/detect-all` | 探测全部渠道的上游模型变更；成功 `{"task_id":"..","status":".."}`；已有同类任务 → 409 |
| POST | `/api/channels/upstream-updates/apply-all` | 应用全部渠道的上游模型变更；成功 `{processed_channels, added_models, removed_models, failed_channel_ids, results}` |
| GET | `/api/channels/{name}/key` | 读取渠道上游密钥明文（运维排障）；成功 `{"key":"..."}` |
| POST | `/api/channels/{name}/multi-keys` | 多密钥管理：body `{action, key_index?, page?, page_size?, status?}`；`get_key_status` 成功为分页对象（`keys/total/page/page_size/total_pages/enabled_count/manual_disabled_count/auto_disabled_count`），其余动作成功 `{"applied":true,"message":".."}`；非多密钥渠道 → 409 |
| POST | `/api/channels/{name}/upstream-updates/detect` | 探测该渠道的上游模型变更；成功 `{channel_id, channel_name, add_models, remove_models, last_check_time, auto_added_models}` |
| POST | `/api/channels/{name}/upstream-updates/apply` | 应用该渠道的上游模型变更（车道/成员组引用守卫 + `force`）；成功 `{id, added_models, removed_models, ignored_models, remaining_models, remaining_remove_models, models, settings, cleaned_lanes, deleted_lanes, groups_affected, groups_emptied, manual_lanes_cleared}`；`force=0` 被引用 → 409 + `details.blocked`/`details.groups`，`force=1` 按渠道退役同口径清理引用 |
| POST | `/api/channels/{name}/codex/refresh` | 刷新 Codex 凭据；成功 `{expires_at, last_refresh, account_id, email, channel_id, channel_type, channel_name}`；刷新失败 → 502 |
| GET | `/api/channels/{name}/codex/usage` | Codex 用量；成功 `{"upstream_status":n,"body":<上游 JSON>}`；上游非 2xx → 502 `upstream_error` |
| GET | `/api/channels/{name}/codex/reset-credits` | Codex 限额重置额度；成功/失败同上 |
| POST | `/api/channels/{name}/codex/reset` | 重置 Codex 用量；成功/失败同上 |
| POST | `/api/channels/{name}/ollama/pull` | Ollama 拉取模型（非流式）；body `{model_name}`；成功 `{"channel":"..","model":"..","pulled":true}`；非 Ollama 渠道 → 400；上游失败 → 502 |
| POST | `/api/channels/{name}/ollama/pull/stream` | Ollama 拉取模型（**SSE 进度**，`text/event-stream`，逐条 `data: {..}`，以 `data: [DONE]` 结束）。**此端点不套任何信封**；进入流之前的参数/渠道错误仍为 §3 错误包络 |
| DELETE | `/api/channels/{name}/ollama/models` | Ollama 删除模型；body `{model_name}`；成功 `{"channel":"..","model":"..","deleted":true}`；非 Ollama → 400；上游失败 → 502 |
| GET | `/api/channels/{name}/ollama/version` | Ollama 版本；成功 `{"channel":"..","version":".."}`；非 Ollama → 400；取版本失败 → 502 |

### 5.3.2 系统选项、任务与性能

| 方法 | 路径 | 说明 |
|---|---|---|
| GET | `/api/system/options/all` | **完整**系统选项（站点/内容/运维）；成功 `{"items":[{"key":"..","value":".."}]}`。敏感后缀键（`*Token`/`*Secret`/`*Key`/`*secret`/`*api_key`）不返回；`PBRWebhookTargets` 的 `secret` 按 `/api/webhooks` 同一掩码规则处理后返回，**明文 secret 只经专用写接口接收，不从任何读接口回显** |
| PUT | `/api/system/options/all` | 更新**单个**系统选项：body `{key: string, value: any}`（与基座同形，非子集对象）；成功 `{"key":"..","updated":true}`；值校验失败 → 422 `validation_failed` |

> 自动禁用口径（M7 起）：**不存在渠道级自动禁用**。渠道 `status` 只有 `1`（启用）/`2`（手动停用）两值，`3` 不再产生；`hard_auth`/`hard_quota` 只决定该成员的长冷却档位，429/5xx/超时按各自软故障语义处理。`ChannelDisableThreshold` 只影响定时渠道巡检的**失败计数**（超过阈值记为失败），不写渠道状态；手工 `POST /api/channels/{id}/test` 不应用该阈值。

| GET | `/api/system-tasks` | 系统任务列表；成功 `{"items":[...],"next_cursor":null}` |
| GET | `/api/system-tasks/current` | 某类型当前运行中的任务：**必须带** `?type=`（`log_cleanup` / `channel_test` / `model_update` / `async_task_poll` / `file_cleanup`）；成功 `{"task":<对象或 null>}`；缺 `type` → 400 |
| GET | `/api/system-tasks/{id}` | 单任务详情（成功为任务对象）；不存在 → 404 `task_not_found` |
| POST | `/api/system-tasks/log-cleanup` | 创建"清理日志文件"任务：`?target_timestamp=`（必填）；成功为任务对象；缺参数 → 400 |
| GET | `/api/system/performance` | 性能统计；成功为统计对象 |
| POST | `/api/system/performance/reset` | 重置性能统计；成功 `{"reset":true}` |
| POST | `/api/system/performance/gc` | 强制 GC；成功 `{"collected":true}` |
| DELETE | `/api/system/performance/disk-cache` | 清除磁盘缓存；成功 `{"cleared":true}` |
| GET | `/api/system/log-files` | 日志文件列表；成功 `{log_dir, enabled, file_count, total_size, oldest_time?, newest_time?, files[]}` |
| DELETE | `/api/system/log-files` | 清理日志文件：`?mode=by_count\|by_days&value=`；成功 `{"deleted_count":n,"freed_bytes":n,"failed_files":[]}`；参数非法 → 400；部分删除失败 → 500 + `details.failed_files` |

### 5.3.3 预填组

| 方法 | 路径 | 说明 |
|---|---|---|
| GET | `/api/prefill-groups` | 列表（可按 `?type=` 过滤）；成功 `{"items":[...],"next_cursor":null}` |
| POST | `/api/prefill-groups` | 创建；成功 = **写后回读**的组对象；名称或类型为空 → 400；重名 → 409 `conflict` |
| PUT | `/api/prefill-groups/{id}` | 更新（全量 upsert）；成功 = 写后回读的组对象；`{id}` 非数字 → 400；重名 → 409 |
| DELETE | `/api/prefill-groups/{id}` | 删除；成功 `{"deleted":true,"id":n}`；不存在 → 404 `prefill_group_not_found` |

### 5.3.4 模型目录运维

| 方法 | 路径 | 说明 |
|---|---|---|
| GET | `/api/model-catalog/sync-upstream/preview` | 预览上游同步的模型变更（不落库）；成功 `{source, candidates}` |
| POST | `/api/model-catalog/sync-upstream` | 应用上游同步：body `{locale?, source_version, selections}`；成功为应用结果；缺 `selections`/`source_version` → 400；上游版本变化或选中项消失 → 409 `conflict` |
| GET | `/api/model-catalog/missing` | "渠道声明但无目录记录"的模型；成功 `{"models":[...]}` |
| POST | `/api/model-catalog/batch-delete` | 批量删除目录记录：body `{models:[name], remove_from_channels?, remove_pricing?}` 或 `{model_ids:[int], ...}`（**二者只能给一个**）；成功 `{"deleted_count":n,"updated_channels":n}`；名字不存在 → 404 `model_not_found`（`details.unknown`）；被车道/成员组引用 → 409 + `details.blocked`（车道）+ `details.groups`（成员组） |

### 5.4 客户端密钥

| 方法 | 路径 | 说明 |
|---|---|---|
| GET | `/api/keys` | 列表（每项含只读 `cost` 与明文 `key`）。`cost` 来自小时聚合；聚合查询失败时该项 `cost_available=false`、`cost` 不具业务含义，控制台必须显示 `-` 而不是 `0` |
| POST | `/api/keys` | 创建（生成明文入库，响应含 `key`） |
| GET | `/api/keys/{name}` | 详情（含只读 `cost` 与明文 `key`，`cost_available` 口径同列表） |
| PUT | `/api/keys/{name}` | 更新（权限/限流/备注；不改密钥与哈希） |
| DELETE | `/api/keys/{name}` | 删除 |
| POST | `/api/keys/{name}/rotate` | 轮换（换新明文入库并返回，旧密钥立即失效） |

客户端密钥对象（`GET /api/keys` 元素与详情）字段：`id` / `name` / `enabled` /
`lane_policy{mode,allow_lanes,deny_lanes}` / `ip_allowlist` / `rate_limit_rpm` /
`max_concurrency` / `expires_at` / `notes` / `key_prefix` / `created_at` /
`updated_at` / `last_used_at` / **`cost`**。

- **`cost`（只读，number，单位元）**：该令牌的**上游折算花费**，等于
  `GET /api/stats?group_by=key` 中同名 `key_name` 的 `estimated_cost` 跨时间总计。
  数据源是**小时聚合表**（与看板/日志同源），因此 `POST /logs/prune` 压缩明细细节后该值不变。
  从无请求或聚合表为空时为 `0`。该字段是**统计展示**，不参与任何鉴权、限额或拒绝逻辑。
- **`lane_policy.allow_lanes` / `deny_lanes` 必须是存在的路由键**：写入既无同名车道、也无任何启用渠道
  声明的键会被拒绝（422 `validation_failed`，message 列出未知键）。否则令牌表面"允许/拒绝了模型 X"，
  实际是死键——请求得到 503 而非 403，用户分不清是权限还是没配车道（token-spec §3.2）。两个字段对称校验。
- **`lane_policy.mode` 非法值在写入时报错**（422）：只接受 `all` / `allow`。读取历史数据仍宽容回落
  `all`（避免存量脏数据让密钥不可用），但写入不得静默放宽权限。
- PBR **没有额度语义**：不存在 `remain_quota` / `used_quota` / `unlimited_quota` /
  钱包 / 订阅字段（design-v1 §1.3、token-spec-v1.md §5）。创建/更新请求体也**不接受**额度字段。

### 5.5 观测

| 方法 | 路径 | 说明 |
|---|---|---|
| GET | `/api/logs` | 过滤：`lane` `channel` `key` `model` `success` `since` `until`，**`error_kind`（精确匹配 §4.4 的分类，用于检索"提交后流内拒绝""local_throttle"等 `success=true` 但带错误的记录）**，用量维度 `client`（客户端标识）与 `session`（接受 `session_key` 或完整 `session_id`），以及 `masked=true\|false`（有/无脱敏命中）与 `context=true\|false`（有/无上下文元数据）。`success` 只接受 `true`/`false`，其它值 → `400 validation_failed`。**分页双模式**：传 `page`+`page_size` 走偏移分页（响应 `{items, total, page, page_size}`，供控制台跳页/总数）；传 `cursor`+`limit` 走游标分页（响应 `{items, next_cursor}`，向后兼容）。两种模式由"是否传 `page`"判定，`page_size` 上限 100。列表项是 §4.4 的 RequestLog（含 `client`/`session_*`/`context_*` 摘要，不含上下文分区明细）。 |
| GET | `/api/logs/{id}` | 单条（含 attempts 链与完整 `context` 分区明细；无上下文时 `context=null`，原因见 `context_status`） |
| GET | `/api/logs/sessions` | **会话列表**（按 `session_key` 聚合）：`from`/`to`（RFC3339 或 Unix 秒，可选；默认最近 30 天）、`client`、`model`、`lane`、`q`（`session_id` 子串，≤128）、`sort ∈ last_ts\|first_ts\|requests\|tokens\|cost`（默认 `last_ts`）、`order ∈ asc\|desc`（默认 `desc`）、`page`+`page_size`（默认 1/50，上限 100）。响应 `{items,total,page,page_size,summary}`；`summary` 是同筛选条件下**整个窗口**的总量 `{sessions,requests,successes,errors,prompt_tokens,completion_tokens,estimated_cost}`（不是当前页），供控制台 KPI。空结果 `items=[]`。每项字段见 §4.6。只统计 `session_key` 非空的模型面请求；管理动作不计入。 |
| GET | `/api/logs/sessions/{key}` | **会话详情**：`key` 是 32 位十六进制 `session_key`。返回会话摘要（§4.6 单对象）+ `request_items`（分页请求列表，每项是 §4.4 RequestLog + 紧凑 `context`：仅分区 token，不含物品）+ `context_series`（最多 500 个 `{ts,id,tokens,window}` 点，按时间升序；超出置 `context_series_truncated=true`）。`request_items` 支持 `page`/`page_size`（默认 1/50，上限 100）与 `order`（默认 `desc`）；摘要的 `requests` 仍是计数。会话不存在 → 404 `session_not_found`。 |
| POST | `/api/logs/prune?before=&dry_run=` | 按需**压缩**超期明细（`before` 省略则按 `system/options.log_retention_days`，默认 30 天）：删除对应 `pbr_request_contexts` 分区，清空 `attempts`/`error_summary`/`mask_hits`，但**保留 `pbr_request_logs` 汇总行**（历史日志列表/会话/成本检索不消失）；聚合表长期保留，清理后 `/api/stats` 历史数值不变。响应 `compacted` / `deleted_contexts`；dry-run 返回 `would_compact` / `would_delete_contexts`。另有内置每日 `log_cleanup` 系统任务按同一保留天数自动执行 |
| GET | `/api/stats` | 聚合：`granularity=hour\|day` `from` `to` `group_by=lane\|channel\|key\|model\|channel_model\|key_model\|client`；数据源是**小时聚合表**（day 由小时桶上卷），与明细清理互不影响。**聚合异步补齐（outbox worker，最长约 2s + 处理时间）**：刚结束的请求可能尚未出现在聚合里，明细/日志视图不受影响。**`model` 与 `channel_model`/`key_model` 的"模型"一律是 `upstream_model`（渠道映射后的真实上游模型名）**——车道名维度由 `lane` 单独承担，两个口径不混用（2026-10-25 变更：旧口径把 `request_model`（车道名）当"模型"聚合，池化车道下看不到真实模型分布）。`channel_model`/`key_model` 的 `group` 形如 `渠道␟模型` / `令牌␟模型`。`client` 维度的 `group` 是 `AgentOf` 的原始值；桶另带 `client_group`（库/other → `script`）与 `client_name`（已知 agent 的显示名），供控制台分组与展示。桶字段新增 `input_tokens`（按 `usage_semantic` 归一的输入总量）、`cache_read_tokens`、`cache_write_tokens`、`reasoning_tokens`、`ttft_ms_sum`、`ttft_samples`；缓存命中率由调用方按 `cache_read_tokens / input_tokens` 计算（`input_tokens=0` 时无意义，不得显示 0%）。 |
| GET | `/api/route-events` | **SSE**：车道运行态增量（当前成员/探测占用/亲和/冷却表），供控制台实时显示 |
| GET | `/api/audit` | 变更审计 |
| POST | `/api/stats/rebuild?dry_run=` | **按当前口径重建小时聚合表**：直接读 `request_logs` 明细重算全部 `lane`/`channel`/`key`/`model`/`channel_model`/`key_model`/`client` 维度（`model` 相关按 `upstream_model`），并按**当前**渠道单价表重折算全部明细的 `estimated_cost` 后重算 `cost_sum`；同时按明细重算 `input_tokens`/`cache_read_tokens`/`cache_write_tokens`/`reasoning_tokens`/`ttft_ms_sum`/`ttft_samples`。**明细是唯一真源，outbox 只是增量缓存**：rebuild 不再要求 outbox 清空，也不再因死信失败；以开始时的明细 id 水位为界，成功后在同一事务清空水位以内的 outbox（含死信），水位之后的新请求保留给 worker 补算。峰谷价格按每条日志 `ts` 在价格行 `timezone` 下重新匹配 band（`price_band` 一并重写）。**已无明细来源的小时桶（历史 prune 边界及更早）整桶保留，响应新增 `preserved_buckets`**；边界小时桶若既有聚合请求数大于剩余明细数（含历史已 prune 行）也保留，否则可安全重算。`dry_run=true` 只返回将写入的行数、保留桶数与成本合计差异，不落库、不处理 outbox。用于统计口径变更后的历史回填（幂等：重复执行结果一致）。**分批提交且可续跑**：成本重折算每 1000 行一个事务、聚合按小时桶逐个提交（单桶内每 500 行一批）、outbox 每 500 行删除，避免长时间占用 SQLite 唯一写连接导致请求日志写入超时；进度写入 `pbr_stats_rebuild_checkpoint`（单行），进程崩溃/失败后再次调用会从同一水位继续，成功后删除水位。**它重写派生数据，不触碰明细日志与 `pbr_request_contexts` 本身** |
| GET | `/api/logs/export` | 导出请求日志：`format=csv\|ndjson`，过滤同 `/api/logs`（含 `client`/`session`）；必须给 `from`/`to`（≤31 天），行数上限 100,000，流式返回；CSV 不含 `attempts`/`error_summary`，NDJSON 含完整行。**上下文分区明细不进入导出**（§5.5.1）。详见 §5.5.1 |

#### 5.5.1 日志导出契约（`GET /api/logs/export`）

- 参数：`format=csv|ndjson`（默认 `csv`）、`from`、`to`（RFC3339，必填）、`lane`、`channel`、`key`、`model`、`success`、`error_kind`、`client`、`session`、`masked`。
- 限制：`to − from ≤ 31 天`；命中行数 > 100,000 → `400 export_too_large`（返回命中数与收窄区间的提示）；流式写出，不落临时文件。
- CSV 列（固定顺序）：`ts,request_id,lane,request_model,route_source,channel,upstream_model,key_name,type,inbound_format,success,http_status,error_kind,prompt_tokens,completion_tokens,cache_read_tokens,cache_write_tokens,reasoning_tokens,ttft_ms,total_ms,is_stream,total_attempts,estimated_cost,price_band,session_id,session_key,client,subagent,parent_subagent,parent_session_id,context_tokens,context_window,context_counted,context_status,masked_count,mask_blocked,mask_status,mask_took_ms`（用量相关列追加在末尾，旧列顺序不变）。
- NDJSON：每行一条 `RequestLog`（§4.4 全字段，含 `attempts`；**不含** `context` 分区明细——上下文只经 `GET /api/logs/{id}` 读取，避免文件路径等明细进入导出文件）。
- 响应头：`Content-Type: text/csv; charset=utf-8` 或 `application/x-ndjson`；`Content-Disposition: attachment; filename="pbr-logs-<from>-<to>.<ext>"`。
- 审计：写一条 `resource=logs`、`action=export` 的审计记录（行数与过滤摘要；不落导出内容）。

#### 5.5.2 管理面 CSV 导出（审计 / 渠道 / 密钥）

| 方法 | 路径 | 说明 |
|---|---|---|
| GET | `/api/audit/export` | 审计导出：`format=csv\|ndjson`，`from`/`to` 必填（≤31 天），可选 `action`、`resource`、`name`；行数上限 100,000。CSV 列：`ts,actor,action,resource,name,before_digest,after_digest,dry_run`；NDJSON 为审计行全字段。超限/超区间错误码同 §5.5.1 |
| GET | `/api/channels/export` | 渠道导出：`format=csv`，全量（不分页）。列：`name,type,base_url,models,enabled,key_set,key_prefix,proxy,created_at,updated_at`；**不得包含 key 明文** |
| GET | `/api/keys/export` | 客户端密钥导出：`format=csv`，全量。列：`name,key_prefix,enabled,lane_policy_mode,allow_lanes,deny_lanes,ip_allowlist,rate_limit_rpm,max_concurrency,expires_at,notes,created_at,updated_at,last_used_at`；**不得包含 key 明文** |

- 三者均为 `text/csv; charset=utf-8` + `Content-Disposition`；数组字段用 `|` 连接。
- 导出属读操作，各写一条审计（`action=export`、`resource=audit|channel|key`）。
- `channels`/`keys` 全量规模由单用户配置决定，不设分页；`audit` 必须给时间区间。

### 5.6 配置生命周期

| 方法 | 路径 | 说明 |
|---|---|---|
| GET | `/api/export` | 导出完整配置 JSON（不含密钥明文与哈希）。渠道对象**逐字段导出**（含 `models` / `param_override` / `proxy` / **`prices`** / **`rate_limits`** / **`model_mapping`** / `enabled`，密钥只有 `key_set`）；客户端密钥含 `key_prefix` 与全部策略字段（不含明文与哈希）；含 `lanes`（含成员与 `overrides`，成员**恒带 `enabled`**，组引用元素原样导出）、**`member_groups`（含组内成员、组开关与 `priority`；空组照常导出）**与 `system_options`。 |
| POST | `/api/import?dry_run=` | 导入并可选 dry-run，返回 diff。字段缺席 = 保持原值；显式空值（`{}` / `[]` / `""`） = 清空。**成员的 `enabled` 必须随导出/导入往返**（导出的关闭状态在导入后仍是关闭；导入文件里省略该字段按 §4.2 的三态规则处理：新建成员 = 启用、命中既有成员 = 保留原值），否则"导出→清空→导入"会把运维人工停用的成员静默放回选路。**成员组先于车道导入**（车道链上的组引用按组名解析；bundle 与库里都没有的组引用从链上跳过并计入 `warnings`）；组条目全部因渠道缺失被剔除时**保留空组**并告警，不再丢弃组与它的车道引用。`member_groups[].priority` 随 bundle 往返，导入后组间顺序与导出时一致。**导出文件只用于同版本 PBR 实例间还原配置**（bundle 内声明的渠道在构造车道时即视为存在，成员按名字回填真实渠道 id）；只有"bundle 与库里都没有"的成员才被跳过，并在 `warnings` / `diff.skipped` 列出，成员清空的启用车道转为停用。**它不是旧系统迁移或数据恢复工具；密钥明文不在文件里** |
| — | `diff` 形状（import 响应） | **组名与导出体刻意不同名，两组都是稳定契约**：`diff.channels` / `diff.lanes` / **`diff.keys`** 是 `{add, update, unchanged, remove, skipped}` 五数组；**`diff.options` 是 `{"changed": [...]}`**（不是五数组）。注意命名差异：导出体里叫 `client_keys`、`system_options`，diff 里叫 `keys`、`options`——按本节取键，不要按导出体字段名去取 `diff.client_keys`（会拿到 `undefined`，把"有变更"误判成"无变更"）。 |

### 5.7 模型路由（车道）

| 方法 | 路径 | 说明 |
|---|---|---|
| GET | `/api/models` | 全部路由键：`{model, source: explicit\|unconfigured\|disabled, routable: bool, member_count, available_member_count, channel_disabled_member_count, orphan_member_count}`。四个配置态计数**互斥且相加 = member_count**：`available_member_count`（渠道存在且启用、成员未被人工停用）、`disabled_member_count`（成员被人工停用）、`channel_disabled_member_count`（渠道存在但被停用、成员未停用）、`orphan_member_count`（渠道已不存在、成员未停用）。explicit 车道额外给出运行态：`healthy_member_count` / `health_member_count` / `degraded`——`healthy_member_count` 是**运行态可选**（未停用 ∧ 渠道启用 ∧ 不在冷却 ∧ 熔断非 open ∧ 探测槽不占用；限流减速不影响）；`degraded` = 成员总数 > 0 且运行态可选数 == 0（人工停用/渠道停用导致的全不可选同样成立，用三个停用计数区分；限流减速不会单独造成 `degraded`）。车道存在时（`source ∈ {explicit, disabled}`）另给 `disabled_member_count`；`unconfigured` 没有成员链，故不返回这些字段（§4.2）。`unconfigured` = 渠道声明了但没有车道；`disabled` = 有同名车道但被停用（成员数照常给出）——两者都**当前不可调用**，但仍要在管理面可见，否则"只有一条停用车道的模型"会从控制台消失 |
| GET | `/api/routes/{model}` | 该模型的成员链：链元素两态（§4.2）——散成员含 `channel` / `channel_enabled`（该渠道是否启用，供界面标灰）/ **`model`（成员所选模型，写回时用它）/ `upstream_model`（由渠道映射推导的只读真名，供展示与排障，不接受写回）** / `priority` / **`enabled`（恒回，含 `false`，不省略）** / **`overrides`（恒回，成员级六键覆盖，无覆盖时为 `{}`）/ `member_id`（成员当前库 id，仅供排障与审计定位）**；**组引用元素含 `group` / `priority` / `enabled`（车道级引用开关）**（组内成员清单另由 `GET /api/member-groups/{name}` 提供，编排器展开子行用它）；设了成员别名时给出 `public_alias`；响应顶层含 `mode` / `config`（车道模式与六键）。**为什么 `enabled` / `overrides` / `member_id` 必须在本端点回传**：编排器的成员草稿**唯一来源就是本端点**（`GET /lanes/{name}` 不参与编辑回填），而成员写入是**整体替换**（先删光再重插，§5.2）——本端点少回传任何一个成员级字段，控制台"打开编辑再保存"就会把全部成员的该字段清空（`overrides` 与 `enabled` 是同一类路径的例。**`member_id` 不属于这条通则**——它是服务端自有的派生值，不靠回传维持）。无车道时返回**推荐成员**（声明或 `model_mapping` 映射了该键的渠道，按渠道 id 升序）并标 `source: unconfigured`、`routable: false`——推荐项只供界面排序/高亮，不代表已可调用，也**不是成员可选范围限制**（成员候选 = 任意启用渠道的任意已声明模型，见本节末与 [ADR 0006](adr/0006-lane-free-member-composition.md)）；推荐项没有落库成员身份，`member_id` 为 `0`、`enabled` 恒 `true`。已配车道时额外返回 `candidates`（同口径推荐项、不在成员链里）。停用车道返回 `source: disabled` 与**真实成员链**（供界面查看/编辑），`routable=false`；运行期路由仍视为不可调用（`ResolveRoute` 返回空链） |
| PUT | `/api/lanes/{model}` | **把某模型的成员链固化为顺序**：车道名 = 模型名，成员按数组顺序即优先级。`mode` 为 `failover`（默认，按顺序逃逸）或 `manual`（只走 `active_member` 指定的成员：成员别名或 `channel/model` 标签）。**手动建车道**（含无任何渠道声明的自定义路由键）也走这里：控制台路由页「新建车道」即调用它。**成员可任选任意启用渠道的任意已声明模型**，不要求成员声明了该路由键，**同一渠道的不同模型可多次出现**（去重键 = `(渠道, 所选模型)`；同一模型重复提交 `422 duplicate_member`）；成员载荷为 `{channel, model, priority, public_alias, enabled, overrides}`——**上游真名由 `model_mapping[model] ?? model` 推导，不接受成员级真名**（[ADR 0008](adr/0008-member-stores-selected-model.md)）；成员可带 `enabled`（三态，省略 = 新建启用 / 既有保留原值）临时停用某个成员——`manual` 模式下 `active_member` 指向被关闭的成员时该模型按"无可用"处理，**不换人**（§4.2） |
| GET | `/api/lane-summaries` | **全部车道的成员顺序摘要**（不分页）：`{items: [{name, priority, enabled, mode, active_member, orphan_member_count, members: [{channel, model, upstream_model, public_alias, priority, channel_enabled, enabled, orphan?} | {group, group_enabled, group_member_count, priority, enabled}]}]}`——`members` 元素两态（§4.2）：散成员含渠道字段，**组引用含 `group`（组名）/ `group_enabled`（组全局开关，只读）/ `group_member_count`（组内成员数）/ `priority`（链上位置）/ `enabled`（车道级引用开关）**，供路由页卡片以单行组元素渲染。供路由页一次取全量顺序，避免 `GET /api/lanes` 的 cursor 上限（200）在大部署下让摘要列退化。**新增成员级 `enabled`**（恒回）供卡片把被人工停用的成员标灰（ui-spec §6.3）；`channel_enabled`（渠道是否启用）与 `public_alias` 本端点**已在返回**，只是控制台的前端类型未声明、未消费（`web/src/features/routes/api.ts` 的 `listPBRLaneSummaries`）——补的是**前端读取**，不是后端字段。本端点只读、不参与编辑回填。**注意 `items[].enabled` 是车道停用态、`items[].members[].enabled` 是成员停用态**，两个 subject 同名但层级不同（与 `GET /api/lanes/{name}` 同一命名规则，见 §4.2） |
| GET | `/api/model-metadata` | **模型目录元数据**（不分页）：`{items: [{model, description, icon, tags, endpoints, status, name_rule, context_window, has_metadata, configured_channel_count}]}`。这是"模型管理页"的稳定只读面；`has_metadata=false` 表示仅由渠道声明、尚无目录记录。`context_window` 是该模型（或其规则命中集）的上下文窗口 token 数，0 = 未知，只用于用量页的窗口填充率，不参与选路或拒绝。**本面保持轻量：不返回 `matched_count` / `matched_models`**（命中集只在控制台面 `/api/console/models/**` 计算，那里本就要遍历渠道模型做全量填充）。`name_rule != 0` 的条目，`configured_channel_count` **按规则命中的模型名集合**统计去重后的渠道数（用一次内存预计算，与 `MatchesName` 同口径；不得按精确名查表，也不得逐条查库） |
| PUT | `/api/model-metadata/{model}` | **写入模型目录元数据**（全量幂等 upsert）：body `{description, icon, tags, endpoints, status, name_rule, context_window}`；响应为写后回读。**`name_rule` 允许 `0`（精确）/ `1`（前缀）/ `2`（包含）/ `3`（后缀）**，由 `model.ValidateMetadataValues` 统一校验，越界返回 422 `validation_failed`；`context_window` 必须是 ≥0 的整数（0=未知，负数/非整数 → 422）。语义：非精确条目是一条**匹配规则**——`model` 字段是规则串而非真实模型名，运行期按 **精确 > 前缀 > 后缀 > 包含** 的优先级命中渠道声明的模型名（`model/model_meta.go` 的 `MatchesName` / `resolveModelMetadata`），即控制台上的"自动匹配"；`context_window` 随规则命中生效。命中数与命中清单只在控制台面返回 |
| DELETE | `/api/model-metadata/{model}` | **删除模型目录记录**（按 `model_name` 精确匹配这条记录本身，非精确规则条目同样可删——删的只是规则，不影响被它命中的模型）：`?remove_from_channels=true` 同时把该模型从渠道声明里移除，**仅对 `name_rule=0` 允许**（规则条目的命中集是"一批"模型名，批量摘除渠道声明语义不明确，一律 422 拒绝）；被车道/成员组引用时 409（返回 `blocked` 渠道→车道清单与 `groups` 渠道→成员组清单） |

**UI 心智**（design-v1 §7.7）：渠道管理填上游与模型（并在渠道上配 `model_mapping`）→ 路由与故障切换页为路由键设定成员顺序（写 `PUT /lanes/{model}`）→ 令牌允许该模型。**没有车道就没有路由**：未固化的模型请求与"成员全挂"同形返回 `503`。

**成员自由编排（[ADR 0006](adr/0006-lane-free-member-composition.md)）**：车道的成员可来自任意启用渠道的任意已声明模型，成员之间**无需同名**，**同一渠道的不同模型可在一条车道内出现多次**（成员唯一键 = `(渠道, 所选模型)`，同一模型不可重复）。前端成员选择器的数据源为 `GET /api/channels`（每渠道的 `models`）与 `GET /api/models`，不新增专用端点；`GET /api/routes/{model}` 的 `members`/`candidates` 只用于展示与推荐，**不限制可选范围**。渠道声明 `models` 的增删（含 `sync-models`）**绝不自动创建/修改/删除车道**。

```bash
curl -s $PBR/api/routes/model-1 -H "Authorization: Bearer $ADMIN_KEY"
```
```json
{
  "model": "model-1",
  "source": "explicit",
  "mode": "failover",
  "config": {
    "member_max_attempts": 3,
    "member_retry_interval_seconds": 3,
    "member_non_stream_response_timeout_seconds": 120,
    "member_stream_first_event_timeout_seconds": 120,
    "member_cooldown_seconds": 60,
    "member_affinity_seconds": 0
  },
  "members": [
    { "member_id": 11, "channel": "channel-a", "channel_enabled": true, "model": "model-1", "upstream_model": "model-1",
      "priority": 2, "enabled": true, "overrides": {} },
    { "member_id": 12, "channel": "channel-b", "channel_enabled": true, "model": "model-1", "upstream_model": "model-1",
      "priority": 1, "enabled": false, "overrides": { "member_cooldown_seconds": 120 } }
  ]
}
```

- 该响应就是编排器的**成员草稿来源**：`model` / `enabled` / `overrides` / `public_alias` 在这里回传什么，控制台保存时就原样带回什么（§4.2 通则）；`upstream_model` 是只读派生值，控制台**只展示、不回传**。示例中第二条成员被人工停用，它**仍出现在成员链里**、仍占 `priority` 1，只是不参与选路。
- **`member_id` 不承诺稳定，禁止用作界面标识**。成员的写入是整体替换（先删光该车道全部成员再重插、主键重新自增，§5.2 / routing-spec §1.2），所以**保存一次，一条链上每个 `member_id` 都会变**。编排器的行标识必须是前端自有的草稿 id（在编辑会话内稳定，见 ui-spec §6.3），不得取 `member_id` 作 React key 或拖拽身份——否则每次保存都会重挂载全部成员行。本字段只用于排障与审计定位"当前这一行的库 id"。
- 未声明该模型的渠道 → `members: []`；模型面请求此时返回 `503 No available channel for model model-1`（与全挂同形）。
- 成员链非空但**全部** `enabled=false` → 模型面同样返回 `503 no_available_member`（与"全挂"同形、与"没有车道"同形），但管理面必须可区分：`GET /api/models` 的 `disabled_member_count == member_count`、`GET /lanes/{name}/health` 逐成员 `enabled=false`（§4.2、§6.5）。

---

### 5.8 Webhook 通知

| 方法 | 路径 | 说明 |
|---|---|---|
| GET | `/api/webhooks` | 读配置：targets 数组（`secret` 回显掩码 `****+末4位`） |
| PUT | `/api/webhooks` | 写配置（同形状；`secret` 留空 = 保留原值） |
| POST | `/api/webhooks/test` | 向指定 target 同步发一条测试事件，返回投递结果 |
| GET | `/api/webhooks/deliveries` | 投递记录（cursor 分页，按 ts 倒序）；响应外层含 `dropped_events`（事件缓冲满丢弃累计，重启清零） |

**这是通用推送接口，PBR 只定义契约并投递；接收方的验签、路由、呈现由消费方自行实现**（PBR 不内置针对特定接收端的集成）。

事件请求体（`Content-Type: application/json`）：

```json
{
  "type": "pbr",
  "text": "[PBR] lane-a/ch-a:model-1 熔断打开（60s）：连续失败 hard_auth",
  "event_id": "m3f9k2a1-9c4e1b7d3a02",
  "event": {
    "ts": 1789600000000,
    "type": "circuit_open",
    "lane": "model-1",
    "member": "ch-a:model-1",
    "detail": "open_seconds=60 score=2"
  }
}
```

- `type`（外层）固定 `pbr`；`text` 为人类可读摘要；`event.type` 取值：`circuit_open`（熔断打开）、`circuit_half_open`（半开探测开始）、`circuit_closed`（熔断恢复）、`cooldown`（进入冷却）、**`member_paced`（限流减速：上游 429 后放慢该成员，detail 形如 `until=<ms> retry_after=<s>`；**与 `cooldown` 互斥**——429 不写冷却，routing-spec §4.1.1）**、**`member_recovered`（成员恢复：冷却/失败留痕之后第一次成功服务，detail 形如 `from=cooldown`；与 `cooldown` 配对）**、`reset`（车道熔断与冷却被手动清空；车道级事件，`member` 为空）、**`lane_unavailable`（车道不可用：某次请求因"全部成员不可选"按 503 收尾时发出一次，detail 形如 `source=explicit reason=cooldown`；与 `lane_recovered` 配对）**、**`lane_recovered`（车道恢复：不可用期后第一次成功服务；detail 形如 `down_ms=…`）**、`skip`（成员被选路跳过）、`channel_disabled`（渠道整体禁用）、`channel_enabled`（渠道整体启用）、`channel_deleted`（渠道删除）、`upstream_burst`（同一渠道 60 秒内 5xx 达到 5 次）。渠道事件的 `lane` 为空、`member` 为渠道 ID；`upstream_burst` 的 detail 含 `channel_id`、`count`、`threshold`、`window_seconds`、`status_code`。`ts` 为毫秒时间戳，路由成员 `member` 为 `channel/model`；`member` 为空时摘要退化为 `[PBR] {lane} {摘要}：{detail}`。**配对语义**（消费方做 ⚠/✅ 配对通知的依据）：`cooldown` ↔ `member_recovered`、`circuit_open` ↔ `circuit_closed`、`lane_unavailable` ↔ `lane_recovered`——三个"开始"事件都有配对的"结束"事件；`reset` 是人工终止态（不配对）；`skip` / `upstream_burst` / `member_paced` 是过程信号（不配对——减速到期自动消失，不是停摆）。
- **通知降噪（webhook 与 health/events 的差别）**：`circuit_half_open` / `skip` / `member_paced` 是**排障过程信号**，只进 `GET /api/lanes/{name}/health` 与 SSE，**不通过 webhook 推送**。`cooldown` 与 `member_recovered` **会推送**：它们是上面配对语义里的一个配对（⚠ 进入冷却 → ✅ 成员恢复），只推其中一半会让配对永远悬空。`circuit_open` 按成员做**滞回**：同一成员首次打开通知一次；此后在 30 分钟窗口内再次打开不再重复通知（除非该成员已稳定恢复并保持 30 分钟）；`circuit_closed` 只在对应 open 曾被通知时发送。`lane_unavailable` / `lane_recovered` 是车道级信号，仍按配对发送。这样消除"每 60 秒重开一次就刷一条告警"的风暴，同时保留排障所需的完整过程数据。

投递记录响应（cursor 分页，按 ts 倒序）：

```json
{
  "items": [
    {
      "id": 123,
      "ts": "2026-09-20T04:00:00Z",
      "target": "notify",
      "event_type": "circuit_open",
      "lane": "model-1",
      "member": "ch-a:model-1",
      "status": "success",
      "http_status": 200,
      "error": "",
      "attempt": 1
    }
  ],
  "next_cursor": null,
  "dropped_events": 0
}
```

- `items[].status` 取值 `success | failed`（`failed` 即重试耗尽的死信）；`attempt` 为最终尝试次数（1–4）；`http_status` 在传输层失败（无响应）时为 0；`dropped_events` 为事件缓冲满被丢弃的累计计数（进程重启清零）。

**验签（消费方必做）**：
1. 读头 `X-Webhook-Timestamp`（Unix 秒）与 `X-Webhook-Signature-V2`；
2. 对**原始请求体字节**计算 `HMAC-SHA256(secret, "{ts}.{body}")` 的 hex，与其比较（常数时间比较）；
3. `ts` 与本地时间偏差超过 ±300s 拒收（防重放）。
4. **去重**：`event_id`（请求体字段，同时以 `X-Webhook-Id` 头下发）在同一事件的所有重试中保持不变；消费方按它做幂等去重，避免"第一次已处理但响应丢失"导致重复通知。

失败语义见 design-v1 §16.10（8s 超时、网络错误与 5xx 按 5s/30s/120s 三次退避、10 分钟防风暴合并、投递日志随日志保留期由每日 log_cleanup 清理）。`2xx` 视为送达；**4xx/3xx 是确定性拒绝，不重试**；网络错误与 `5xx` 进入重试。投递含重试按 (target, event) 独立进行，一个目标不可达不阻塞其他投递。

### 5.9 dry-run 声明总表（强制，见 §2.4）

每个配置类写端点在此登记其 dry-run 类别；**声明与实际行为不一致即测试失败**。
稳定面的声明在 `internal/api/ops_routes.go` 的 `opsRoutes` 表落地为可执行约束。

**`preview`（支持预览，返回 diff 且不落库）**

| 方法 | 路径 | 预览体要点 |
|---|---|---|
| PUT | `/api/channels/{name}` | `diff.channels.{add,update,remove}` |
| DELETE | `/api/channels/{name}` | 同上，`remove` 含被删渠道 |
| POST | `/api/channels/{name}/sync-models` | `diff.models.{add,remove}` + `referenced_by` |
| PUT | `/api/lanes/{name}` | `diff.lanes.{add,update,remove}`（名级，见下方"成员开关与 diff 形状"） |
| PUT | `/api/lanes/{name}/members` | `diff.lanes.update`（名级） |
| DELETE | `/api/lanes/{name}` | `diff.lanes.remove` |
| POST | `/api/lanes/cleanup-members` | `{dry_run, lanes:[受影响车道名], groups:[受影响成员组名]}`；实际执行返回 `cleaned_lanes/deleted_lanes/cleaned_groups/deleted_groups` |
| POST | `/api/lanes/{name}/circuits/reset` | `diff.lanes.update`（运行态，仅预览计数） |
| PUT | `/api/system/options` | `diff.system_options.update` |
| POST | `/api/keys` | `diff.keys.add` |
| PUT | `/api/keys/{name}` | `diff.keys.update` |
| DELETE | `/api/keys/{name}` | `diff.keys.remove` |
| POST | `/api/keys/{name}/rotate` | `diff.keys.update` |
| PUT | `/api/model-metadata/{model}` | `diff.model_metadata.{add,update}` |
| DELETE | `/api/model-metadata/{model}` | `diff.model_metadata.remove` |
| PUT | `/api/webhooks` | `diff.webhooks.update` |
| POST | `/api/logs/prune` | 压缩前的计数：`would_compact` / `would_delete_contexts`（不落库） |
| POST | `/api/import` | 完整 `diff`（见 §6.10） |
| POST | `/api/channels/batch/status` | `diff.channels.update`（将变更的渠道名） |
| POST | `/api/channels/batch/tag` | `diff.channels.update` |
| POST | `/api/channels/batch/copy` | `diff.channels.add`（新渠道名） |
| PUT | `/api/channels/by-tag` | `diff.channels.update`；被引用 → 409 + `details.blocked` |
| POST | `/api/channels/by-tag/status` | `diff.channels.update` |
| DELETE | `/api/channels/disabled` | `diff.channels.remove`；被引用 → 409 + `details.blocked` |
| POST | `/api/channels/{name}/retire` | `{dry_run:true, plan:{disable, lanes_cleaned, lanes_deleted, groups_affected, groups_emptied, logs_rename, pending_async_objects}}`，逐项预览不落库（design-v1 §7.9） |
| POST | `/api/channels/{name}/multi-keys` | `diff.channels.update`（`get_key_status` 是读动作，照常返回） |
| POST | `/api/channels/{name}/upstream-updates/apply` | `diff.models.{add,remove}` |
| POST | `/api/channels/upstream-updates/apply-all` | 逐渠道 `diff` 汇总 |
| PUT | `/api/system/options/all` | `diff.system_options.update`；值校验失败 → 422 |
| POST | `/api/prefill-groups` | `diff.prefill_groups.add` |
| PUT | `/api/prefill-groups/{id}` | `diff.prefill_groups.update` |
| DELETE | `/api/prefill-groups/{id}` | `diff.prefill_groups.remove` |
| POST | `/api/model-catalog/batch-delete` | `diff.model_metadata.remove`；被引用 → 409 + `details.blocked`（车道）+ `details.groups`（成员组） |
| POST | `/api/model-catalog/sync-upstream` | `diff.model_metadata.{add,update,remove}` |
| POST | `/api/member-groups` | `diff.member_groups.add` |
| PUT | `/api/member-groups/{name}` | `diff.member_groups.update` |
| PUT | `/api/member-groups/order` | `diff.member_groups.update`（`name=order`；只做顺序校验，不落库） |
| PUT | `/api/lanes/order` | `diff.lanes.update`（`name=order`；只做顺序校验，不落库） |
| DELETE | `/api/member-groups/{name}` | `diff.member_groups.remove` + `diff.lanes.{update,remove}`（级联清理组引用） |
| POST | `/api/stats/rebuild` | 将重建的聚合行数、保留桶数（`preserved_buckets`）与成本合计差异（before/after）；不落库 |
| DELETE | `/api/system/log-files` | `diff.log_files.remove`（将删的文件名） |
| POST | `/api/system-tasks/log-cleanup` | `diff.system_tasks.add`（将建的任务） |
| PUT | `/api/privacy/settings` | `{dry_run,settings,diff}`；归一化后的设置与字段级 diff，不落库、不下载模型 |

> **成员开关与 diff 形状**：车道侧 `preview` 的 diff 是**名级**的——`diff.lanes.{add,update,remove}` 是车道名数组，
> **不展开成员、不逐字段列 before/after**（§2.4 的成功体形状）。成员 `enabled` 的变化因此只表现为
> "被改动的车道出现在 `diff.lanes.update`"，这是当前唯一可断言的预览口径；**预览绝不落库**，带
> `?dry_run=true` 调用后回读成员链必须与调用前一致（含开关值）。要让 diff 逐字段展示某个成员开关的
> before/after，属于 §2.4 `preview` 体形状的扩展（会牵动全部 `preview` 端点），须先另行裁决再改本表，
> **不得只在车道两个端点上私加异形 diff**。

**`reject`（不支持预览：带 `?dry_run=true` 时 400 且不执行）**

这些端点有副作用但不支持预览。调用方去掉 `?dry_run=true` 直接执行，或改用对应的
`preview` 端点（如 `GET /api/model-catalog/sync-upstream/preview`）。只读端点（GET，
如 `GET /api/channels/{name}/key`、`GET /api/model-catalog/sync-upstream/preview`）不参与声明。

| 方法 | 路径 | 理由 |
|---|---|---|
| POST | `/api/auth/password` | 改口令即变更管理密钥与会话，无预览语义 |
| POST | `/api/channels/{name}/test` | 探活是只读的真实上游请求；直接调用即可 |
| POST | `/api/lanes/{name}/probe` | 同上 |
| POST | `/api/webhooks/test` | 真实投递一条测试事件；要预检用 `GET /api/webhooks` |
| POST | `/api/channels/batch/fetch-models` | 只读拉取上游模型清单，不落库 |
| POST | `/api/channels/upstream-updates/detect-all` | 触发探测任务，不改配置；应用变更走 apply |
| POST | `/api/channels/{name}/upstream-updates/detect` | 触发探测，不改配置 |
| POST | `/api/channels/{name}/codex/refresh` | 上游凭据动作，非配置 |
| POST | `/api/channels/{name}/codex/reset` | 上游用量动作，非配置 |
| POST | `/api/channels/{name}/ollama/pull` | 上游动作，会真的拉取模型 |
| POST | `/api/channels/{name}/ollama/pull/stream` | 上游动作（SSE 进度） |
| DELETE | `/api/channels/{name}/ollama/models` | 上游动作 |
| POST | `/api/system/performance/reset` | 运行态统计，非配置 |
| POST | `/api/system/performance/gc` | 运行态动作，非配置 |
| DELETE | `/api/system/performance/disk-cache` | 运行态缓存，非配置 |
| POST | `/api/privacy/model/download` | 外部下载动作，非配置 |

> 免鉴权写端点（`POST /api/setup`、`POST /api/auth/login`、`POST /api/auth/logout`）
> 在鉴权之前，不列入本表，理由见 §2.4。

### 5.10 隐私脱敏

语义正本为 [`privacy-spec-v1.md`](privacy-spec-v1.md)；本节只定 HTTP 形状。

| 方法 | 路径 | 说明 |
|---|---|---|
| GET | `/api/privacy/settings` | 当前设置（privacy-spec §4），`active` 是计算字段；**不回显脱敏键** |
| GET | `/api/privacy/recommended` | 发布方推荐基线（privacy-spec §4.1）；形状同 settings，**三个总开关恒为 false**、`active=false`。只读，不落库 |
| PUT | `/api/privacy/settings?dry_run=` | 全量替换设置；成功返回写后回读；`dry_run=true` 返回 `{dry_run:true, settings, diff}`，不落库。未知 `kinds` 键忽略；未知 `actions` kind / 非法动作 / 超限 → 422 `validation_failed` |
| GET | `/api/privacy/model` | 模型状态：`{name,revision,size,installed,downloading,done,total,error,loaded,device,min_score,required}` |
| POST | `/api/privacy/model/download?dry_run=` | 触发下载；`dry_run=true` 一律 400（外部动作，不支持预览）。已下载返回当前状态 |
| POST | `/api/privacy/preview` | `{text}` → `{text, hits, active}`；`hits` 形状同日志 `mask_hits`；不登记仓库、不写日志 |
| GET | `/api/privacy/records` | 脱敏请求分页：`from`/`to`（默认 30 天）、`kind`、`by`、`action`、`blocked`、`client`、`model`、`page`/`page_size`（默认 1/50，上限 100）；响应 `{items,total,page,page_size}`，item 是 §4.4 RequestLog（含 `mask_hits`） |
| GET | `/api/privacy/summary?days=` | `{days,masked_values,requests,blocked,by_kind:[{kind,n}],by_kind_complete,model:{...}}`；`days` 1–30，默认 7；`by_kind` 来自最近 2 万条命中明细，`by_kind_complete=false` 表示窗口内更多，总量字段仍精确 |

- `PUT /api/privacy/settings` 打开 `model.enabled` 时，服务端异步开始下载；下载失败不改变设置，
  状态经 `GET /api/privacy/model` 回读。
- `POST /api/privacy/preview` 的 `text` 上限 64 KiB；超出截断并置 `truncated=true`。
- 所有端点只接受管理密钥；脱敏记录与原值无关，导出/导入不含设置内的脱敏键。

---

## 6. 关键请求/响应示例

### 6.1 健康与能力

```bash
curl -s $PBR/api/health
```
```json
{
  "status": "ok",
  "version": "0.1.0",
  "uptime_s": 12345,
  "db": "ok",
  "db_last_write_error": null,
  "stats_outbox": { "pending": 0, "dead": 0, "available": true }
}
```

- `db`：`ok|degraded|error`（连通性 + 最近 5 分钟写失败）；`degraded`/`error` 时整体 `degraded`。
- `db_last_write_error`：最近一次明细/聚合写库失败的结构化快照 `{stage,message,at}`，从未失败为 `null`。成功写入不会自动清除它，排障时结合 `at` 判断是否为近期故障。
- `stats_outbox`：`pending` 待聚合行数、`dead` 超过最大重试次数的死信行数、`available=false` 表示 outbox 表不可读（迁移未完成/库故障）。`dead > 0` 或不可读时整体 `degraded`；`pending > 0` 是正常异步滞后，不代表故障。死信不再阻断 `POST /api/stats/rebuild`（重建成功后清空水位以内的 outbox，水位之后的行保留给 worker）；也可用 `pbr outbox status/retry/discard` 定向处理。

```bash
curl -s $PBR/api/capabilities -H "Authorization: Bearer $ADMIN_KEY"
```
```json
{
  "api_version": "v1",
  "lane_modes": ["failover", "manual"],
  "adapters": ["openai", "anthropic", "gemini", "ollama", "…共 40 家，完整列表见实际实现…"],
  "inbound_formats": ["openai", "openai_responses", "anthropic", "embeddings"]
}
```

### 6.2 建渠道（写后回读）

```bash
curl -s -X PUT $PBR/api/channels/channel-a \
  -H "Authorization: Bearer $ADMIN_KEY" -H 'Content-Type: application/json' \
  -d '{
    "type": "openai",
    "base_url": "https://vendor.example/v1",
    "key": "__INJECT_BY_OPERATOR__",
    "enabled": true,
    "param_override": {}
  }'
```
```json
{ "name": "channel-a", "type": "openai", "base_url": "https://vendor.example/v1",
  "enabled": true, "key_set": true, "key_prefix": "__IN", "param_override": {},
  "prices": [{ "model": "model-1", "input": 10, "output": 20 }],
  "model_mapping": { "model-1": "vendor-a/model-1" },
  "created_at": "2026-09-14T12:00:00Z", "updated_at": "2026-09-14T12:00:00Z" }
```

### 6.3 建车道（含两成员不同渠道不同上游名）

```bash
curl -s -X PUT $PBR/api/lanes/lane-alpha \
  -H "Authorization: Bearer $ADMIN_KEY" -H 'Content-Type: application/json' \
  -d '{
    "enabled": true,
    "mode": "failover",
    "config": {
      "member_max_attempts": 3,
      "member_retry_interval_seconds": 3,
      "member_non_stream_response_timeout_seconds": 120,
      "member_stream_first_event_timeout_seconds": 120,
      "member_cooldown_seconds": 60,
      "member_affinity_seconds": 0
    },
    "members": [
      { "channel": "channel-a", "model": "model-x", "priority": 2 },
      { "channel": "channel-b", "model": "model-y", "priority": 1 }
    ]
  }'
```

响应 = 回读后的完整 Lane 对象（§4.2）。新建车道时 `config` 省略的键回落默认值；更新既有车道时 `config` 内缺席的键保持原值（键级补丁，§4.2）。

- 本示例的成员**省略** `enabled` → 两条成员都按"启用"落库（三态规则，§4.2）。要临时停用某成员就显式给 `"enabled": false`；把某成员从数组里去掉是**删除**它，不是停用（整体替换，§5.2）。

### 6.4 探活（逐成员）

```bash
curl -s -X POST $PBR/api/lanes/lane-alpha/probe \
  -H "Authorization: Bearer $ADMIN_KEY"
```
```json
{
  "lane": "lane-alpha",
  "generation": 7,
  "probed": 2,
  "results": [
    { "channel": "channel-a", "upstream_model": "model-x", "status": "success", "duration_ms": 640,
      "ok": true, "status_code": 200, "latency_ms": 640 },
    { "channel": "channel-b", "upstream_model": "model-y", "status": "failed",
      "duration_ms": 8000, "error_kind": "timeout", "msg": "non-stream response timeout",
      "ok": false, "status_code": 0, "latency_ms": 8000 }
  ]
}
```

`probed` 为本次实际探测的成员数；每个成员结果除 `status` / `duration_ms` / `error_kind` / `msg` 外，还保留早期实现的兼容字段 `ok`（是否成功）、`status_code`（上游 HTTP 状态，未拿到为 0）、`latency_ms`（耗时，与 `duration_ms` 同值）。

- **判定按真实响应**（ADR 0013 第 5 条）：`200 + {"error":...}` 必须判失败（`error_kind=upstream_reject`）；2xx 但没有 completion choices 判 `bad_response`；失败分类与转发共用 `route.Classify`（401/403→`hard_auth`、402→`hard_quota`、429→`soft_rate_limit`、5xx→`soft_transient`、超时→`timeout`、连接失败→`network_error`）。原生协议渠道不支持 OpenAI Chat 探活形态时返回独立 `error_kind=unsupported`，不得伪装成 `network_error`。
- **模型口径**：探活模型取 `?model=`（所选模型名），经渠道 `model_mapping` 换成上游真名；缺省取渠道声明清单第一个。两者都为空时返回 `error_kind=invalid_request`，**不再回落 `gpt-4o-mini`**（用未声明模型探活会把配置缺失伪装成上游结论）。Azure 渠道使用 `/openai/deployments/{deployment}/chat/completions?api-version=...`。
- **单次上游等待有界**：单成员探活的上游等待上限为 **60s**（2026-12-01 从 15s 放宽；15s 对 reasoning/长上下文渠道过短，实测健康渠道有连续 15s 超时、5.7s 成功的时段，会把“慢但可用”误判为失败）。超时返回 `error_kind=timeout`，**不写运行态、不清惩罚态**；探活请求必须能被调用方超时/断开取消，不得无界挂起。

- **探活覆盖全部成员，包括被人工停用的**（`probed` 等于成员链全长）。理由：探活不经选路——它直接按成员链逐个对上游发最小真实请求，不读冷却/熔断表、不占出站准入槽位、不计 RPM；"不参与选路"和"不许探测上游"是两件事：关掉一个成员恰恰常常是因为它可疑，此时"能不能先单独看一眼它通不通"正是运维需要的能力，跳过它等于把诊断入口一起关掉。
- **generation 与 ProbeLease 对齐**（ADR 0014）：响应中的 `generation` 是本次探活读取的车道运行态代次。人工探活不接管业务请求的 live `ProbeLease`；若目标成员持有未过期且 generation 匹配的租约，则不清理惩罚态，并在 `penalty_cleared.probe_busy_lanes` 列出。清理前再次校验 generation；若期间发生 Reset 或迁移，则放弃本次清理，避免旧探活结论写入新状态。
- 被停用成员的探活结果**照常如实返回**，不加"已停用所以忽略"之类的修饰；调用方靠成员链自身的 `enabled`（§5.7 / §6.5）判断该结果对应一个在用的还是一个停用的成员。
- **探活成功会清除该成员的惩罚态**（routing-spec §5.4，2026-11-23 立）：删除冷却、熔断回到 `closed`、连续拒绝计数清零，并记 `member_recovered`（`detail=from=manual_probe`）。作用域是该成员在**所有车道**的运行态（同一渠道×模型可被多条车道共享）。响应新增 `penalty_cleared`：

  ```json
  { "lane": "lane-alpha", "probed": 2, "penalty_cleared": { "lanes": ["lane-alpha"], "members": 1 }, "results": [ ... ] }
  ```

  `lanes` 是实际被清理的车道名（去重、升序）；`members` 是成功清除惩罚态的成员数（探活成功但本来就没有惩罚态时为 0，`lanes` 为空数组）。探活失败**不动任何运行态**，也不累计熔断分。若该成员正持有有效的 `ProbeLease`，本次不清理并在 `penalty_cleared.probe_busy_lanes` 列出对应车道（保持单探测租约不变量，可等探测结束后重试）。

### 6.5 车道健康快照（冷却/熔断/亲和）

```bash
curl -s $PBR/api/lanes/lane-alpha/health -H "Authorization: Bearer $ADMIN_KEY"
```
```json
{
  "lane": "lane-alpha",
  "members": [
    { "channel": "channel-a", "upstream_model": "model-x",
      "circuit": "open", "cooldown_until": "2026-09-14T12:01:00Z", "cooldown_reason": "timeout", "paced_until": null,
      "circuit_open_until": "2026-09-14T12:03:00Z",
      "probe_since": null, "probe_lease_until": null, "config_error": null,
      "inflight": 0, "queued": 0, "adaptive_limit": null,
      "enabled": true, "available": false,
      "consecutive_failures": 3, "rolling_success_rate": 0.0, "rolling_samples": 12,
      "last_error_kind": "timeout", "last_error_at": "2026-09-14T12:00:30Z",
      "last_attempt_at": "2026-09-14T12:00:31Z",
      "reject_streak": 0, "fails_by_kind": {"timeout": 3}, "override_error": null },
    { "channel": "channel-b", "upstream_model": "model-y",
      "circuit": "closed", "cooldown_until": null, "cooldown_reason": null, "paced_until": "2026-09-14T12:00:03Z",
      "circuit_open_until": null,
      "probe_since": null, "probe_lease_until": null, "config_error": null,
      "inflight": 2, "queued": 1, "adaptive_limit": 4,
      "enabled": true, "available": true,
      "consecutive_failures": 0, "rolling_success_rate": 0.95, "rolling_samples": 20,
      "last_error_kind": "soft_rate_limit", "last_error_at": "2026-09-14T11:59:58Z",
      "last_attempt_at": null,
      "reject_streak": 0, "fails_by_kind": {}, "override_error": null }
  ],
  "affinity": { "channel": "channel-a", "upstream_model": "model-x", "until": "2026-09-14T12:05:00Z" }
}
```

- 成员 `enabled`（恒回）= 该成员是否参与选路（配置态人工停用，§4.2）；被人工停用必然 `available=false`。
- **`paced_until`（限流减速，routing-spec §4.1.1）与 `cooldown_until`（冷却）是两个字段、两套语义**：`paced_until` 非空表示"该成员刚收到上游 429，正在放慢，本轮排到后面"，但它**仍然 `available=true`**、`circuit` 不变、`consecutive_failures` 不增加——限流不是故障。示例第二条就是这种状态：`available=true` + `paced_until` 非空 + `last_error_kind=soft_rate_limit`。
- **`available` 的精确口径**（routing-spec §7）：未人工停用、渠道存在且启用、`config_error == null`、`override_error == null`、不在冷却、熔断非 open、且（若已到期待探测）不存在未过期且 generation 匹配的 `ProbeLease`。**限流减速不影响 `available`**（减速中的成员仍可选，只是本轮排到后面）；持有有效租约的成员 `available=false`，但其他运行态字段照常给出。manual 模式同样必须满足 `config_error/override_error == null`、渠道启用且 live `ProbeLease` 未被占用。
- **`circuit` 是有效状态，不是存储状态（2026-12-01 修）**：`open` 的 `circuit_open_until` 到期后，即使还没有探测请求，快照也返回 `"half_open"` 且 `circuit_open_until: null`（`available` 按到期待探测口径计算）；只有截止时间未到才返回 `"open"`。这是只读投影，不改写运行态，也不发 `circuit_half_open` 事件（事件只在真实探测开始时发）。
- **`probe_since` / `probe_lease_until` / `config_error`**：前两者分别是当前 `ProbeLease` 的取得时间与租约上界，无租约时均为 `null`；`config_error` 是无错误为 `null`、有错误为 `{code,message,path}` 的只读结构化投影，不含敏感值。Health 与 SSE 都是只读投影，不释放租约、不重置 generation、不触发上游请求。
- **`inflight` / `queued` / `adaptive_limit`** 是出站准入运行态（routing-spec §3.2）：`inflight` = 已发给上游未结束的请求数，`queued` = 正在排队的请求数，`adaptive_limit` = 自适应模式当前学到的上限（非自适应为 `null`）。未配置 `rate_limits` 时 `inflight/queued` 均为 0。
- **`rolling_samples`** 是滚动窗口样本数：`rolling_success_rate=0` 且 `rolling_samples=0` 表示"无样本（冷启动）"，与"最近全失败"（样本数 > 0 且成功率为 0）必须可区分。
- **`last_attempt_at`（最近一次上游尝试的开始时间，恒回）**：该成员最近一次被选路选中、开始向上游发起请求的 RFC3339 时间；从未尝试、进程重启或运行态 Reset 后为 `null`。它只陈述"最近一次真实流量到达该成员"这一事实，**不代表成功**（失败尝试同样更新），**也不代表仍在途**——在途量看 `inflight`，而 `inflight` 只在配置了 `rate_limits` 准入控制时计数（未配置恒为 0）。控制台用它驱动「网关 → 成员」连线的一次短脉冲（ui-spec-v2 §实时路由），不参与选路、不参与冷却/熔断判定。
- 成员 `last_error_kind` / `last_error_at` 是**历史留痕**（最近一次失败的分类与时间），不代表"当前有故障"；当前状态看 `circuit` / `cooldown_until` / `cooldown_reason` / `paced_until` / `available`。取值域 = routing-spec §4.1 的实际运行态分类（`soft_rate_limit` / `soft_transient` / `timeout` / `hard_auth` / `hard_quota` / `config_invalid` / `upstream_reject` / `bad_response`；`client_error` / `canceled` / `request_timeout` 不写运行态、不出现）；**`upstream_reject` 只说明"这个成员拒绝过请求"，不代表它故障**（不计冷却、不计熔断分，见 routing-spec §4.1）；**`soft_rate_limit` 同理只影响 `paced_until`**。
- **`cooldown_reason`**：当前冷却的原因分类，无冷却为 `null`，取值同 `last_error_kind`。它决定 panic 能否覆写该冷却：只有 `soft_transient` / `timeout` / `bad_response` 可被 panic 压过；`upstream_reject` / `config_invalid` / `hard_auth` / `hard_quota` 的冷却不得被 panic 选中（routing-spec §4.5/§6）。
- **`reject_streak`（连续配置可疑上游拒绝次数，恒回）**：该成员自上一次**非 `upstream_reject` 结果**以来连续被上游拒绝的次数；成功、其他失败分类与 429 减速都会清零。**请求级 400（内容审查/参数不支持/上下文超限等）不计数**（routing-spec §4.1.3）；达到配置阈值时写入短期冷却并把计数清零。它只陈述"配置可疑的连续拒绝"，不是成员故障结论。
- **`fails_by_kind`**：按错误类型的连续失败次数（`soft_rate_limit` 不在内），用于解释 `circuit_allowed_fails`；记录某一类失败时清空其他类计数。
- **`override_error`**：成员级覆盖配置的结构化错误（`{code,message,path}`）或 `null`；非 `null` 时该成员在选路中按 `member_config_error` 跳过，`available=false`。
- **`enabled=false` 与冷却/熔断是彼此独立的成因**，必须可分别判定：示例里第一条是故障（`circuit=open` + `cooldown_until` 非空），人工停用的成员则是 `circuit=closed`、无冷却、`enabled=false`。排障时先读 `enabled` 再谈"上游挂了"。
- 停用成员**不会**产生冷却条目、不会改变熔断计数或状态（`consecutive_failures` / `rolling_success_rate` / `cooldown_until` 保持停用前后的真实值，**不归零、不省略**——排障时要能同时看到"我把它关了"和"关之前它是什么状态"），也**不占用半开探测槽**；重新打开后按当时的运行态立即恢复参与选路，不因"关过"而额外受罚。唯一例外：若它原本是车道**当前成员/亲和目标**，关闭会让亲和立即失效并按顺序重选（routing-spec §2.2），重新打开不自动回粘、需由选路重新确立当前成员。口径单处规范见 routing-spec §7。
- 本形状同时是 `GET /api/route-events`（SSE，§5.5）里每车道成员条目的形状——两者是**同一个结构体**（routing-spec §7），因此"人工关闭"在 SSE 与 30s 轮询两条路径上取到的是同一个字段，不需要新端点。

### 6.6 重置熔断

```bash
curl -s -X POST $PBR/api/lanes/lane-alpha/circuits/reset \
  -H "Authorization: Bearer $ADMIN_KEY"
```
```json
{
  "lane": "lane-alpha",
  "generation": 8,
  "previous_generation": 7,
  "invalidated_probe_leases": 1,
  "reset": 2,
  "cleared": {
    "circuits": 2,
    "cooldowns": 1,
    "paces": 1,
    "probe": 1,
    "affinity": 1,
    "lane_down": true
  }
}
```

- **`reset` 是兼容字段** = `circuits`（被清除的熔断器条目数，含 `closed` 条目）。
- **Reset 同时推进 generation**（ADR 0014）：`previous_generation` / `generation` 表示重置前后的车道运行态代次，
  `invalidated_probe_leases` 是本轮失效的 live `ProbeLease` 数量。Reset 不等待、不取消在飞请求；旧请求仍可结束，
  但其运行态写入与租约释放必须通过 generation 校验，不能污染新状态。`cleared.probe` 只统计被清除的租约条目，
  不能替代 `invalidated_probe_leases`。
- **`cleared` 是结构化明细**：该端点清的是**全部运行态**，不只是熔断——`circuits`（熔断器条目）、
  `cooldowns`（冷却条目）、`paces`（限流减速条目）、`probe`（探测槽，0/1）、`affinity`（亲和窗口，0/1）、
  `lane_down`（是否清除了车道停摆标记）。调用方按 `cleared` 判断影响面，不要只看 `reset`。
- 审计记录的 `action=reset-circuits` 同时写入 `cleared` 计数，便于事后对账。

### 6.7 创建客户端密钥（明文持久化）

```bash
curl -s -X POST $PBR/api/keys \
  -H "Authorization: Bearer $ADMIN_KEY" -H 'Content-Type: application/json' \
  -d '{ "name": "client-a", "enabled": true,
        "lane_policy": { "mode": "all", "allow_lanes": [], "deny_lanes": [] } }'
```
```json
{ "name": "client-a", "key": "pbr-<明文>", "key_prefix": "pbr-a1b2c3d4",
  "enabled": true, "lane_policy": { "mode": "all", "allow_lanes": [], "deny_lanes": [] },
  "created_at": "2026-09-14T12:00:00Z", "last_used_at": null }
```

### 6.8 读日志（含逐尝试链）

```bash
curl -s "$PBR/api/logs?lane=lane-alpha&success=false&limit=1" \
  -H "Authorization: Bearer $ADMIN_KEY"
```
```json
{ "items": [ /* §4.4 的 RequestLog 对象 */ ], "next_cursor": null }
```

会话列表与详情（`session_key` 来自任意日志项的 `session_key`；时间参数用 RFC3339）：

```bash
curl -s "$PBR/api/logs/sessions?from=$FROM&to=$TO&client=claude-code&sort=cost&order=desc&page=1&page_size=50" \
  -H "Authorization: Bearer $ADMIN_KEY"
curl -s "$PBR/api/logs/sessions/$SESSION_KEY?page=1&page_size=100&order=desc" \
  -H "Authorization: Bearer $ADMIN_KEY"
```

列表项是 §4.6 的 Session；详情在摘要上追加 `request_items`（每项是 §4.4 RequestLog + 仅分区 token 的紧凑 `context`）与 `context_series`。完整上下文分区（含物品名称）用 `GET /api/logs/{id}`。

### 6.9 更新全局选项（关键词表等；取代拷库改表）

```bash
curl -s -X PUT $PBR/api/system/options \
  -H "Authorization: Bearer $ADMIN_KEY" -H 'Content-Type: application/json' \
  -d '{
    "automatic_disable_keywords": ["arrearage", "insufficient balance", "..."],
    "circuit_failure_threshold": 5,
    "circuit_open_seconds": 60,
    "circuit_max_open_seconds": 120,
    "log_retention_days": 30,
    "probe_concurrency": 4,
    "lane_defaults": {
      "member_max_attempts": 3,
      "member_retry_interval_seconds": 3,
      "member_non_stream_response_timeout_seconds": 120,
      "member_stream_first_event_timeout_seconds": 120,
      "member_cooldown_seconds": 60,
      "member_affinity_seconds": 0
    }
  }'
```

- 字段名以本表为准（`automatic_disable_keywords`，不是 `auto_disable_keywords`）。
- **未在 body 中出现的键保持不变**（字段级补丁，不是全量替换）：只想改熔断阈值时
  不会把关键词表清空。
- 车道六键（`member_max_attempts` 等）默认是**车道级**配置，在
  `PUT /api/lanes/{name}` 的 `config` 里设置。`lane_defaults` 是它们的**全局默认值**
  （选项键 `PBRLaneDefaults`，数值默认值单处规范见 routing-spec §1.2）：作用于新建车道，
  以及自身未显式配置六键的车道；**已显式配置的车道仍以自身为准**。
  校验：四个时长/预算键必须 > 0，两个间隔键必须 ≥ 0；否则 422。
- `log_retention_days`（默认 30）同时驱动内置每日 `log_cleanup` 系统任务与 `POST /api/logs/prune` 的默认 before；超期只压缩排障细节并删除上下文，`pbr_request_logs` 汇总行与聚合长期保留。
- `probe_concurrency`（默认 4，取值 1–16）限制 `POST /lanes/{name}/probe` 与探活任务对上游的并发压力；超出上限的写配置返回 422，读取时钳制到上限。
- **没有全局单价选项**：成本折算只用渠道级 `prices`（§4.1），渠道未配价即不折算（0）。

### 6.10 导出 / 导入（同版本配置快照）

```bash
curl -s $PBR/api/export -H "Authorization: Bearer $ADMIN_KEY" -o pbr-config.json

curl -s -X POST "$PBR/api/import?dry_run=true" \
  -H "Authorization: Bearer $ADMIN_KEY" -H 'Content-Type: application/json' \
  --data-binary @pbr-config.json
```
```json
{ "dry_run": true, "valid": true,
  "diff": { "channels": { "add": [], "update": ["channel-a"], "remove": [] },
            "lanes": { "add": ["lane-alpha"], "update": [], "remove": [] },
            "keys": { "add": [], "update": [], "remove": [] },
            "options": { "changed": [] } } }
```

### 6.11 模型面调用（下游协议不变）

```bash
curl -sN $PBR/v1/chat/completions \
  -H "Authorization: Bearer $CLIENT_KEY" -H 'Content-Type: application/json' \
  -d '{ "model": "lane-alpha", "stream": true,
        "messages": [{ "role": "user", "content": "hi" }] }'
```

响应为上游原生 SSE；非流式响应体中 `model` 字段回填 `lane-alpha`，真实服务者见响应头：

```
X-Served-By: channel=12:channel-b, model=model-y
```

（格式为 `channel=<渠道 id>:<渠道名>, model=<上游真名>`，与 design-v1 §4.1 一致；
`<id>` 用于同名渠道的消歧，日志与控制台均按此解析。）

无可用成员时：

```json
HTTP/1.1 503 Service Unavailable
{ "error": { "code": "no_available_member", "type": "pbr_error", "message": "No available channel for model lane-alpha" } }
```

**上游拒绝的收尾**（[ADR 0016](adr/0016-outbound-error-contract-and-truth-layer.md)）：本次请求所有真正发起过的尝试都是成员级拒绝（且没有成员因冷却/熔断/减速/租约/准入被跳过）时，保留 `4xx` 类别（`400`/`422`/`429`），但状态码与错误码由网关统一投影（`upstream_rejected` / `upstream_rate_limited`），`message` 经脱敏，不透传上游 `type`/`code`；上游用 `200 + error` 承载拒绝时一律改为 502，**绝不以 HTTP 200 返回失败**。

请求级选路预算（240s）到期时：

```json
HTTP/1.1 504 Gateway Timeout
{ "error": { "code": "request_timeout", "type": "pbr_error", "message": "Request budget exceeded for model lane-alpha" } }
```

504 只表示"网关在预算内没选到可交付的成员"，不登记 `lane_unavailable`；客户端可重试。

### 6.12 渠道状态（单渠道详情与全量汇总）

```bash
curl -s "$PBR/api/channels/channel-a/status?window=24h" -H "Authorization: Bearer $ADMIN_KEY"
```

```json
{
  "channel": { "name": "channel-a", "enabled": true, "type": "openai",
               "base_url": "https://vendor.example/v1", "key_set": true, "key_prefix": "sk-a",
               "models": ["model-1"], "model_mapping": {} },
  "reference": { "lanes": [ { "lane": "lane-alpha", "model": "model-1", "upstream_model": "model-1",
                              "priority": 10, "enabled": true } ] },
  "runtime": {
    "member_count": 1, "available_count": 1,
    "members": [ { "lane": "lane-alpha", "member": "channel-a/model-1", "enabled": true, "available": true,
                   "circuit": "closed", "cooldown_until": null, "cooldown_reason": null, "circuit_open_until": null,
                   "consecutive_failures": 0, "failure_score": 0, "rolling_success_rate": 1,
                   "last_error_kind": "" } ] },
  "window": "24h",
  "summary": { "requests": 120, "successes": 118, "failures": 2, "success_rate": 0.9833,
               "p50_total_ms": 620, "p95_total_ms": 4100, "avg_ttft_ms": 220, "estimated_cost": 0.12 },
  "models": [ { "model": "model-1", "requests": 120, "successes": 118, "failures": 2,
                "success_rate": 0.9833, "p50_total_ms": 620, "p95_total_ms": 4100, "avg_ttft_ms": 220,
                "output_tps": 41.2, "tps_samples": 96, "tokens_out": 56000 } ],
  "daily": [ { "date": "2026-10-04", "requests": 30, "successes": 30, "failures": 0,
               "estimated_cost": 0.03 } ],
  "recent_failures": [ { "id": 123, "ts": "2026-10-09T12:00:00Z", "lane": "lane-alpha",
                         "model": "model-1", "upstream_model": "model-1", "http_status": 500,
                         "error_kind": "soft_transient", "error_summary": "upstream 500" } ],
  "probe_history": [ { "ts": "2026-10-09T12:00:00Z", "upstream_model": "model-1",
                       "status": "success", "duration_ms": 320, "http_status": 200,
                       "error_kind": "", "msg": "" } ],
  "upstream_updates": { "last_check_ts": "2026-10-09T11:00:00Z",
                        "pending_add": ["model-2"], "pending_remove": [] }
}
```

**数据来源与口径（每条都可判定，不是估值）**：

- `runtime` 来自**进程内运行态**（routing-spec §1.3）：把该渠道在所有车道里的成员
  （键 = `channelId:upstreamModel`）聚合过来；**重启即清空**，与车道健康快照同源同义
  （字段口径见 §6.5）。`available_count` 只计"渠道启用、成员未被人工停用、且不在冷却/熔断中"
  的成员。渠道未被任何车道引用时 `runtime.members` 为空数组。
- `summary` 与 `daily` 来自**小时聚合表**（`pbr_stats_hourly`，design §16.5）：
  `summary.requests/successes/estimated_cost` 是窗口内合计，`success_rate = successes / requests`
  （`requests = 0` 时为 `0`）；`daily` 是窗口按自然日（本地时区）切分的同一组数字，最多返回
  窗口对应天数（`24h` → 2 个日期桶，`7d` → 7 个）。**`POST /logs/prune` 压缩细节不影响它们。**
  **窗口边界**：`until = 现在`，`from =（现在 − 24h/7d）向下取整到整点`。聚合表只有小时桶，
  窗口合计只能由小时桶相加得出；起点若不落在桶边界上，边界桶会被整份计入，把窗口悄悄拉长
  最多一小时（实测曾让 24h 档把前一整天的量算进来）。对齐到整点后，`summary` 与 `models[]`
  （明细日志按 `ts` 精确过滤）取同一对边界、数字互相自洽，且
  **Σ`daily[].requests` 恒等于 `summary.requests`**（逐日由同一批小时桶在内存里折叠）。
  代价是窗口起点最多早于"此刻减 24h"不到一小时，对 24h/7d 档可忽略。
- **`models[]`（渠道状态页的主表）**：该渠道在窗口内**按上游模型**的表现，一行一个模型
  （按请求数降序）。字段：`model`（上游真名）/ `requests` / `successes` / `failures` /
  `success_rate`（0~1）/ `p50_total_ms` / `p95_total_ms`（成功请求耗时的中位与 95 分位，
  口径见 §6.13——均值已因重试链失真而移除）/ `avg_ttft_ms`（仅流式有样本，无则 `0`）/
  **`output_tps`（输出速度，tokens/s）** / `tps_samples`（参与折算的干净样本数）/
  `tokens_out`（输出 token 总数）。
  **输出速度口径**（与 §6.13 同一份实现）：干净样本（成功且 `total_attempts = 1`）的
  `Σcompletion_tokens / Σ生成耗时`，生成耗时 = 流式取 `max(total_ms − ttft_ms, 1)`、
  非流式取 `total_ms`——把首字等待排除在外，才是"吐字速度"；多次尝试的累计时长
  含等待与失败往返，不代表生成速度，不计入。`tps_samples = 0` 时界面显示 `-`。
  `ttft_ms` 在**首个内容帧转发给客户端**时打点（`relay/helper.MarkFirstByte`，只记一次；2026-11-21 起从"第一帧"口径收敛为内容帧口径，见 routing-spec §3 第 6 步——仅角色/开场帧不计），
  故升级前的历史行 `ttft_ms` 为 `0`，这些行只影响"平均首字"的样本量，不影响成功率与请求数。
  数据源是 `pbr_request_logs` 汇总行；超期压缩只清 attempts/error_summary/mask_hits，**不删行**，因此历史模型表现仍可回溯。
- `summary.p50_total_ms` / `p95_total_ms` / `avg_ttft_ms` 来自**明细日志**（`pbr_request_logs`）
  在窗口内的分位数/均值（分位只计成功请求；`ttft_ms` 只计流式请求，无样本时为 `0`；
  窗口成功样本 < 5 时分位数为 `0`）。汇总行长期保留，超期压缩不会让这些数字归零；
  聚合表不存耗时，这是刻意的（不引入第二份耗时常量表）。
  **分位样本有硬上限**：只取窗口内**最近 5000 条**成功请求参与排序（`model.ChannelLatencySampleCap`），
  更早的样本不参与——这既保证内存与排序开销有确定上界，也让分位更贴近当前渠道质量。
  `avg_ttft_ms` 由 SQL 聚合（`AVG`）计算，不把样本读进内存。
- `recent_failures` 取该渠道**最近 N 条失败**（N=20）的明细日志（含 `error_kind` 与摘要；
  `route_source=test` 的探活记录不计入失败列表，也**不计入小时聚合与 `window` 统计**——
  渠道/模型测试是诊断流量，否则多跑几次测试就会让看板的成功率与请求量失真）。超过保留期的
  旧失败行仍保留 `error_kind`，但 `error_summary`/attempts 已按策略清空。
- `probe_history` 取该渠道**最近 N 条探活记录**（N=20）——每次
  `POST /api/channels/{name}/test` 落一条（表 `pbr_probe_logs`：`ts/channel/upstream_model/
  status/duration_ms/http_status/error_kind/msg`）。**每渠道只保留最近 200 条**（写入时滚动裁剪），
  `POST /logs/prune?before=` 同时按时间清理本表。
- `upstream_updates` 取渠道设置里**上次"检测上游模型变动"的结果**（`pending_add` = 上次探测到的新增候选，
  `pending_remove` = 上次探测到的将移除项；两者都是上次探测的快照，**本端点不访问上游、无副作用**；
  从未探测过时 `last_check_ts` 为 `null`、两个数组为空）。
- `window` 只接受 `24h` / `7d`，其余值 → 400 `validation_failed`（与 `/api/stats` 的 `group_by` 校验同口径：查询参数的取值校验走 400；422 保留给"选项值校验失败"那类，见 §3）。

`GET /api/channels/status?window=24h`（全量汇总）返回：

```json
{ "window": "24h",
  "items": [ { "channel": "channel-a", "enabled": true, "type": "openai",
               "lane_count": 1, "member_count": 1, "available_count": 1, "degraded": false,
               "requests": 120, "failures": 2, "success_rate": 0.9833, "estimated_cost": 0.12,
               "last_error_kind": "", "last_probe": { "ts": "2026-10-09T12:00:00Z", "status": "success",
                                                       "duration_ms": 320 } } ] }
```

- `lane_count` = 引用该渠道的车道数（去重）；`degraded` = 该渠道**至少一个成员当前不可选**
  （冷却/熔断/人工停用；口径与 §5.7 的模型级 `degraded` 同源）；`last_error_kind` 取运行态中
  最近一条失败留痕（无则空串）；`last_probe` 为最近一条探活记录（从未探活时省略该字段）。
- 全量汇总**不含** `daily` / `recent_failures` / `probe_history`（那是详情端点的事）；
  两个端点都是只读、无副作用、不访问上游。

### 6.13 模型状态（跨渠道聚合，可选按对外路由键）

```bash
curl -s "$PBR/api/model-status?from=1789000000&to=1789600000" -H "Authorization: Bearer $ADMIN_KEY"
# 控制台首页「模型健康」：只显示对外模型（路由键），不暴露上游真名
curl -s "$PBR/api/model-status?group_by=lane&from=1789000000&to=1789600000" -H "Authorization: Bearer $ADMIN_KEY"
```

```json
{ "from": 1789000000, "to": 1789600000,
  "items": [ { "model": "model-1", "requests": 120, "successes": 118, "failures": 2,
               "success_rate": 0.9833, "p50_total_ms": 620, "p95_total_ms": 4100, "avg_ttft_ms": 220,
               "output_tps": 41.2, "tps_samples": 96, "output_tokens_per_second": 46.7,
               "generation_tokens_per_second": 88.5,
               "tokens_in": 12000, "tokens_out": 56000,
               "tokens_total": 68000, "estimated_cost": 0.12 } ] }
```

- **`group_by`**：`model`（默认，按 `upstream_model` 聚合，契约不变）或 `lane`（按 `lane_name`
  即对外路由键聚合，供首页「模型健康」只展示对外模型）。其余取值 → 400 `validation_failed`。
  两个维度的成功率/延迟/TPS/Token 口径完全相同，只是分组键不同。
- **用途**：控制台首页「模型健康」（`group_by=lane`，逐对外模型 延迟 / 吞吐量 / 成功率）与「Token 排行榜」（按 `tokens_total` 降序）。
- `from` / `to` 为 Unix 秒或 RFC3339，**都可省略**（省略 `from` = 最近 24 小时；省略 `to` = 现在）。
- 字段口径与 §6.12 的 `models[]` **完全一致**（同一份实现）：`success_rate` 0~1；
  `avg_ttft_ms` 只对流式有样本；`output_tokens_per_second = tokens_out / max(to-from, 1)`
  是该分组在窗口内的整体输出吞吐（全部 completion token，不筛样本）；按 `tokens_out` 降序返回；
  无数据时 `items` 为空数组。
- **延迟用分位数（2026-10-25 变更）**：`p50_total_ms` / `p95_total_ms` 取**成功请求** `total_ms` 的
  中位与 95 分位（窗口内样本 < 5 时两值为 0，界面显示 `-`）。旧的 `avg_total_ms` 已移除——
  `total_ms` 是含重试链的端到端累计时长，失败/多次尝试的请求会把均值拉到失真
  （实测：2 条样本的窗口因一条 3 连重试请求平均出 288s/172s 这类无代表性的数字）。
- **生成阶段速度只算干净样本**：`output_tps` = 干净样本的 `Σcompletion_tokens / Σ生成耗时`
  （生成耗时 = 流式 `max(total_ms - ttft_ms, 1)`、非流式 `total_ms`；**干净样本 = 成功且
  `total_attempts = 1`** 的请求——多次尝试的累计时长含等待与失败往返，不代表生成速度）。
  `tps_samples` = 参与折算的样本数（0 时界面显示 `-`，不拿 0 冒充"速度为零"；嵌入模型无输出 token 同理）。
  控制台的「输出速度」使用 `output_tokens_per_second`，不是 `output_tps`；后者只作为诊断字段。
- 数据源是**明细汇总行**：超期压缩只清 attempts/error_summary 等细节，**不删行**，
  因此历史耗时/速度样本仍在（聚合表不存耗时与 token 的模型级细分）。

---

### 6.14 渠道实时速度（按渠道聚合）

```bash
curl -s "$PBR/api/channel-speed?from=1789000000&to=1789000900" \
  -H "Authorization: Bearer $ADMIN_KEY"
```

```json
{ "from": 1789000000, "to": 1789000900,
  "items": [ { "channel": "channel-a", "enabled": true,
               "requests": 120, "successes": 118, "failures": 2,
               "success_rate": 0.9833, "p50_total_ms": 620, "p95_total_ms": 4100,
               "avg_ttft_ms": 220, "output_tps": 41.2, "tps_samples": 96,
               "output_tokens_per_second": 46.7, "generation_tokens_per_second": 88.5,
               "tokens_in": 12000,
               "tokens_out": 56000, "tokens_total": 68000, "estimated_cost": 0.12 },
             { "channel": "channel-b", "enabled": true,
               "requests": 0, "successes": 0, "failures": 0,
               "success_rate": 0, "p50_total_ms": 0, "p95_total_ms": 0,
               "avg_ttft_ms": 0, "output_tps": 0, "tps_samples": 0,
               "output_tokens_per_second": 0, "generation_tokens_per_second": 0,
               "tokens_in": 0, "tokens_out": 0, "tokens_total": 0,
               "estimated_cost": 0 } ] }
```

- **用途**：控制台「实时路由」（`/live-routing`）页的成员行与车道行取它的 30s 窗口
  显示各渠道输出速度与合计；不替代渠道状态（§6.12）的 24h/7d 健康诊断。
- **返回范围**：`items` 覆盖当前配置的全部渠道（包括停用、窗口内无请求的渠道），
  因此空闲渠道以 `requests=0` / `output_tokens_per_second=0` 出现，界面显示 `—` 而不是 0；
  `enabled` 表示渠道配置态是否启用。
- **排序**：`output_tokens_per_second` 降序 → `requests` 降序 → `channel` 升序。
- **字段口径与 §6.13 完全一致**（同一份聚合实现）：`success_rate` 0~1；
  `p50_total_ms` / `p95_total_ms` 只取成功请求且样本 <5 时为 0；
  `output_tps` 只算干净样本（成功且 `total_attempts = 1`，流式扣掉首字等待）；
  `output_tokens_per_second = tokens_out / max(to-from, 1)` 是通道整体输出吞吐；
  `generation_tokens_per_second = tokens_out / Σ生成耗时` 是并发合计吐字速度；
  `avg_ttft_ms` 只对流式有样本；`tokens_*` 与 `estimated_cost` 同日志口径。
- `from` / `to` 为 Unix 秒或 RFC3339，**都可省略**（省略 `from` = 最近 15 分钟；
  省略 `to` = 现在）。
- 数据源是**明细汇总行**：超期压缩只清排障细节，不删行，因此历史窗口样本仍可回溯。

---

## 7. AI 调用手册（典型工作流）

> 供 harness / 自动化 AI 直接照抄。**AI 只要知道登录口令，就能自己算出管理密钥**，
> 不需要人工复制任何东西：
>
> ```bash
> ADMIN_KEY=$(printf '%s' '<登录口令>' | openssl dgst -sha256 -binary | openssl base64 -A)
> # 等价 python：base64.b64encode(hashlib.sha256(pw.encode()).digest()).decode()
> ```
>
> 之后所有管理调用带 `-H "Authorization: Bearer $ADMIN_KEY"` 即可。

### 7.1 起步三步

```bash
# 0) 只有首次需要：设置登录口令（响应会带 admin_key，但 AI 也可自行计算）
curl -sf $PBR/api/setup/status
curl -sfX POST $PBR/api/setup -H 'Content-Type: application/json' \
  -d '{"password":"<16 位以上随机口令>"}'      # 响应含 admin_key；浏览器另得到会话 Cookie

# 1) 探活（无需鉴权）
curl -sf $PBR/api/health || echo "gateway down"

# 2) 发现能力（模式、适配器枚举）
curl -sf $PBR/api/capabilities -H "Authorization: Bearer $ADMIN_KEY"

# 3) 拉取 OpenAPI（自描述，供工具注册）
curl -sf $PBR/api/openapi.json -H "Authorization: Bearer $ADMIN_KEY" -o openapi.json
```

### 7.2 新增一条"优先 A 渠道再用 B 渠道"的车道

```bash
# 1) 建两个渠道（key 由运维注入，AI 只填占位符）
curl -sfX PUT $PBR/api/channels/channel-a -H "Authorization: Bearer $ADMIN_KEY" \
  -H 'Content-Type: application/json' \
  -d '{"type":"openai","base_url":"https://a.example/v1","key":"__INJECT_BY_OPERATOR__"}'
curl -sfX PUT $PBR/api/channels/channel-b -H "Authorization: Bearer $ADMIN_KEY" \
  -H 'Content-Type: application/json' \
  -d '{"type":"openai","base_url":"https://b.example/v1","key":"__INJECT_BY_OPERATOR__"}'

# 2) 建车道并排好成员优先级
curl -sfX PUT $PBR/api/lanes/lane-beta -H "Authorization: Bearer $ADMIN_KEY" \
  -H 'Content-Type: application/json' \
  -d '{"enabled":true,"mode":"failover","members":[
        {"channel":"channel-a","model":"model-x","priority":2},
        {"channel":"channel-b","model":"model-y","priority":1}]}'

# 3) 回读确认（写接口自带回读，但首次接入仍建议显式 GET）
curl -sf $PBR/api/lanes/lane-beta -H "Authorization: Bearer $ADMIN_KEY"
```

**临时停用某个成员（不删除它）**：成员链是全量合同，没有单成员 PATCH，必须"取全链 → 改一个字段 → 带回全链"。

```bash
# 1) 取当前成员链（编排器同款读端点，回传 model / enabled / overrides / public_alias）
curl -sf $PBR/api/routes/lane-beta -H "Authorization: Bearer $ADMIN_KEY"

# 2) 把目标成员 enabled 置 false，其余成员按上一步回读结果**原样**带回（含各自 overrides /
#    overrides / public_alias——漏带回即清空），整链 PUT
curl -sfX PUT $PBR/api/lanes/lane-beta/members -H "Authorization: Bearer $ADMIN_KEY" \
  -H 'Content-Type: application/json' \
  -d '{"members":[
        {"channel":"channel-a","model":"model-x","priority":2,"enabled":false},
        {"channel":"channel-b","model":"model-y","priority":1,"enabled":true,
         "overrides":{"member_cooldown_seconds":120}}]}'

# 3) 确认它已不参与选路（enabled=false 且 available=false，与冷却/熔断可区分）
curl -sf $PBR/api/lanes/lane-beta/health -H "Authorization: Bearer $ADMIN_KEY"
```

### 7.3 排障：某车道"断断续续"

```bash
# 1) 看车道当前冷却/熔断/亲和
curl -sf $PBR/api/lanes/<lane>/health -H "Authorization: Bearer $ADMIN_KEY"

# 2) 拉最近失败日志，看 attempts 链定位是哪个成员在挂
curl -sf "$PBR/api/logs?lane=<lane>&success=false&limit=20" \
  -H "Authorization: Bearer $ADMIN_KEY"

# 3) 主动逐成员探活
curl -sfX POST $PBR/api/lanes/<lane>/probe -H "Authorization: Bearer $ADMIN_KEY"

# 4) 确认上游已恢复后，清掉冷却立即复通（正常情况下应等自动半开）
curl -sfX POST $PBR/api/lanes/<lane>/circuits/reset -H "Authorization: Bearer $ADMIN_KEY"
```

### 7.4 配置快照与恢复（不碰文件与数据库）

```bash
curl -sf $PBR/api/export -H "Authorization: Bearer $ADMIN_KEY" -o backup-$(date +%s).json

# 恢复前先 dry-run 看 diff
curl -sfX POST "$PBR/api/import?dry_run=true" -H "Authorization: Bearer $ADMIN_KEY" \
  -H 'Content-Type: application/json' --data-binary @backup.json
# 确认后去掉 dry_run 执行
curl -sfX POST "$PBR/api/import" -H "Authorization: Bearer $ADMIN_KEY" \
  -H 'Content-Type: application/json' --data-binary @backup.json
```

### 7.5 调用约定（给 AI 的硬规则）

- **只走 API**：不读/写 SQLite 文件、不解析前端、不直接编辑配置。
- **写操作必须能判定成功**：以 HTTP 状态 + `error.code` 判定；响应体即最终态，可直接用作断言。
- **先 dry-run 再写**：批量或破坏性变更（`import`、`DELETE`、成员重排）先 `?dry_run=true`。车道侧 diff 是名级的（§5.9），确认"不落库"要靠**回读比对**。
- **成员链是全量合同**：改任一成员（包括只改 `enabled`）必须先 `GET /api/routes/{model}` 取全链，改后**整链带回**——漏发成员 = 删除，漏发成员级字段 = 清空该字段；唯一例外是 `enabled`（省略 = 新建启用 / 既有保留原值，§4.2）。
- **凭据**：只在请求头传 `Bearer`；不把密钥写进日志/输出/提交；客户端密钥明文仅存于网关数据库，不落盘到仓库、导出文件或日志。
- **错误分支**：按 §3 的 `code` 处理。`409 conflict` 先 GET 再决定；`422 lane_has_no_members` 说明车道未配成员；`503 no_available_member` 是模型面语义，不是管理面错误。

---

## 8. 与 UI 的对应关系

控制台每个页面只调用本契约的端点（详见 [`ui-spec-v1.md`](ui-spec-v1.md) §3 的"数据来源"列）。若某页面需要的数据在本契约中缺端点，**先补契约再实现页面**，不许前端直连数据库或自造接口。

---

## 9. 能力边界（AI 稳定契约 vs 控制台内部接口）

§5 是本契约的全部稳定端点。控制台前端另有一批 new-api 基座接口：它们同样用 PBR 管理密钥
（`Authorization: Bearer <管理密钥>`）鉴权，**可以调用、但随控制台实现变动，不属于稳定契约**。

> **信封不再区分两类接口**：稳定端点与控制台内部接口共用 §2.3 的裸资源成功形态与 §3 的错误模型（含真实 HTTP 状态码）；差别只在**字段是否稳定**——稳定端点字段由本文固定，内部接口字段随控制台实现变动。控制台内部接口的"200 + `success:false`"写法已全部移除。

| 能力 | 仍属控制台内部（非稳定契约） |
|---|---|
| 仪表盘/状态聚合视图 | `/api/status`、`/api/status/test`、`/api/console/models/**`（展示聚合与模型目录控制台面）。`/api/status` 不再返回 `api_info` / `api_info_enabled`（API 信息面板已整体删除，见 ui-spec §6.2） |
| 变更审计（控制台视图） | `/api/console/audit` |
| 基座兼容别名（与 §5.3.1 稳定端点等价，参数/响应随控制台变动） | `/api/channel/**` |
| 系统选项/性能/日志文件/系统任务/预填组的基座路径 | `/api/option/*`、`/api/performance/*`、`/api/log/*`、`/api/system-task/*`、`/api/prefill_group/*` |
| 内部性能明细 | `/api/perf-metrics/**` |
| 静态内容 | `/api/about`、`/api/user-agreement`、`/api/privacy-policy`、`/api/home_page_content` |

> 基座 `GET /api/option/` 对 `PBRWebhookTargets` 只回显掩码后的 `secret`（与 `/api/webhooks`
> 同一规则）；`PUT /api/option/` **拒绝**写入该键（`400 validation_failed`）。webhook 目标的
> 唯一写入口是 `PUT /api/webhooks`，它承担 URL/事件白名单校验与"secret 留空 = 保留原值"语义。

> **已提升为稳定契约**（原属本表，现见 §5）：渠道批量启停/标签/复制/上游同步、Codex 与 Ollama
> 渠道专用动作（§5.3.1）；完整系统选项、系统任务、性能与日志文件（§5.3.2）；
> 预填组（§5.3.3）；模型目录同步与缺失检测（§5.3.4）。

**结论**：核心网关能力（渠道、车道与故障转移、客户端密钥、请求日志、统计、路由六键选项、
导出导入、TLS、审计）都在稳定契约 `/api` 内。

**价格/单价无需新端点**：单层化后唯一价格来源是**渠道级上游单价**，已由
`GET/PUT /api/channels/{name}` 的 `prices` 字段（`[{model, input, output, cache_read, cache_write}]`，
人民币/百万 token）读写并回读，属稳定契约。

**模型元数据**已提升：`GET /api/model-metadata`、`PUT /api/model-metadata/{model}`、
`DELETE /api/model-metadata/{model}`（§5.7）。**车道顺序摘要**新增 `GET /api/lane-summaries`（§5.7），
使路由页无需受 `GET /api/lanes` 的 cursor 上限影响。

**运维闭环已完整**：§5 的稳定端点覆盖渠道（含批量与上游同步）、车道、客户端密钥、
请求日志与统计、系统选项（含完整选项）、系统任务、性能与日志文件、预填组、模型目录、
导出导入与 webhook，AI/脚本无需触碰控制台内部路径即可完成全部日常运维。

上表剩余项属控制台展示层与基座兼容别名，随控制台实现变动；要把某一项提升为稳定契约，
先在 §5 补端点再实现。
