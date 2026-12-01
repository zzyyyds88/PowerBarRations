# 重构 v2 任务拆分（ADR 0016）

> 临时文档：M7 收尾后删除。设计依据：`docs/adr/0016-outbound-error-contract-and-truth-layer.md`、`docs/design-v1.md` §19。
> 规则：每个任务单独提交；同一任务的「设计文档 + 代码 + 测试」同批；不同任务的 owner 文件不重叠。

## 依赖关系

```
M0 文档基线（ADR 0016 / design §19 / api-spec 错误矩阵）
  └─ M1 契约与唯一写出点（串行核心）
       ├─ M2 预算单一 owner（可与 M3 并行）
       ├─ M3 真相层（可与 M2 并行）
       ├─ M4 管理面加固（M1 后即可并行）
       └─ M5 数据层删除与索引（依赖 M3）
            └─ M6 前端（依赖 M4 端点形状稳定）
                 └─ M7 物理删除收尾 + 文档索引
```

---

## M0 文档基线

| ID | 任务 | 文件 | 验收 |
|---|---|---|---|
| T0.1 | 错误矩阵写入 api-spec §3；模型面 503 带 `error.code` | `docs/api-spec-v1.md` | 与 ADR 0016 D2 逐行一致 |
| T0.2 | 删除 api-spec / token-spec 中 `status_code_mapping` 契约 | `docs/api-spec-v1.md` | `grep status_code_mapping docs/` 为空 |
| T0.3 | 修正成员写示例（`upstream_model` → `model`） | `README.md`、`docs/api-spec-v1.md`、`docs/hermes-spec-v1.md` | 示例能被 L2 快速开始直接执行 |
| T0.4 | UI 真源收敛：v2 为唯一 IA/页面壳/视觉源，v1 标注失效章节 | `docs/ui-spec-v1.md`、`docs/ui-spec-v2.md`、`AGENTS.md`、`README.md` | 入口数量与命名只出现一套 |

## M1 契约与唯一写出点（阻塞项）

| ID | 任务 | owner 文件 | 依赖 | 验收 |
|---|---|---|---|---|
| T1.1 | 新增 `internal/contract`：`ClientError`、`Code`、状态矩阵、`Project(*types.NewAPIError)` | `internal/contract/**` | T0.1 | 矩阵逐行表驱动测试 |
| T1.2 | `controller.Relay` 收尾改为唯一写出：取消不写、503 带 code、502/504 分流 | `controller/relay.go` | T1.1 | 契约测试 + 手工 curl |
| T1.3 | `noChannelError` 删除裸 `LastError` 透传；`200+error` 投影为 502 | `controller/relay.go` | T1.1 | 假上游 200+error 用例 |
| T1.4 | 显式终态哨兵：已提交失败单独结果；控制器按结果记失败 | `internal/contract/**`、`controller/relay.go` | T1.1 | 流式失败不再记 success |
| T1.5 | 转换型流处理器返回哨兵而非 nil | `relay/channel/claude/relay_responses.go`、`relay/channel/gemini/relay_responses.go`、`relay/channel/openai/responses_via_chat.go` | T1.4 | 三条路径各一例 |
| T1.6 | 其余流式适配器强制消费 `StreamStatus` | `relay/channel/{dify,baidu,xai,qwen,openai}/**` | T1.4 | 每组一例失败流 |
| T1.7 | 中间件快抛路径统一投影（403/429/503） | `middleware/pbr_route.go`、`middleware/pbr_client_auth.go` | T1.1 | 信封一致性测试 |
| T1.8 | 删除 499 对外写出与 `status_code_mapping` 全链路 | `middleware/pbr_route.go`、`service/error.go`、`model/channel.go`、`relay/**` | T1.2 | `grep -rn "499\|status_code_mapping"` 仅剩注释/日志常量 |

## M2 预算单一 owner

| ID | 任务 | owner 文件 | 验收 |
|---|---|---|---|
| T2.1 | 引入请求级 `Deadline`（唯一时钟），成员尝试取 `min(配置, 剩余)` | `internal/gateway/**` 或 `internal/route/**` | 计时测试：预算耗尽即终止 |
| T2.2 | `WaitRetry` 按剩余预算截断，超时直接 `request_timeout` | `internal/route/route.go` | 7 天间隔配置不再挂起 |
| T2.3 | 准入排队 deadline 与预算取 min，`queue_wait_seconds` 加上界 | `middleware/pbr_route.go`、`relaykit/dto/channel_settings.go` | 排队不超过预算 |
| T2.4 | 全成员真实失败统一收敛 503；504 只表示预算到期 | `internal/route/route.go`、`controller/relay.go` | 1 成员 / ≥2 成员同码 |

## M3 真相层

| ID | 任务 | owner 文件 | 验收 |
|---|---|---|---|
| T3.1 | 新增 `internal/observe`：日志/指标/用量聚合/审计单出口 | `internal/observe/**` | 一次 settle 只写一次 |
| T3.2 | success 由终态对象驱动，禁止 nil 判定 | `controller/relay.go`、`internal/observe/**` | 已提交失败记失败 |
| T3.3 | 审计只在真实执行后写；dry-run 与执行分表/分字段 | `internal/api/audit.go`、`internal/api/ops*.go` | 真实路径有审计，预览不冒充 |
| T3.4 | 统计读取错误上抛 `stats_unavailable` | `internal/api/model_status.go`、`internal/api/channel_speed.go` | DB 故障返回 503 |
| T3.5 | 上游错误文本过隐私脱敏后落库/导出 | `internal/observe/**`、`relay/async/**` | 含 prompt 的回显被清洗 |
| T3.6 | 取消/本地拒绝独立维度 | `model/pbr_request_log.go`、`model/pbr_stats_hourly.go` | 成功率不再被取消拉低 |

## M4 管理面加固

| ID | 任务 | owner 文件 | 验收 |
|---|---|---|---|
| T4.1 | `/api/status` 等 5 端点补 `PBRAuth`；`/api/version` 去 `db_path` | `router/api-router.go`、`internal/api/system.go` | 未鉴权 401 |
| T4.2 | SSRF 校验：base_url/proxy/webhook/fetch-models | `internal/api/**`、`internal/webhook/**` | 内网地址被拒 |
| T4.3 | 保留名校验（`disabled`/`export`/`status` 等） | `internal/api/channels.go`、`keys.go`、`member_groups.go` | DELETE /channels/disabled 不再批量删 |
| T4.4 | 导入上限与 413 错误体；options 批量事务 | `router/pbr-router.go`、`internal/api/system_options.go` | 导出→导入闭环 |
| T4.5 | 信封与错误码统一（含 503/404 专用码） | `internal/apiresp/**`、`internal/api/ops_routes.go` | 契约测试 |

## M5 数据层

| ID | 任务 | owner 文件 | 验收 |
|---|---|---|---|
| T5.1 | 删除 `audit_logs` 旧表、写点、读端点；统一 `pbr_audit_logs` | `model/audit_log.go`、`controller/audit.go`、`router/api-router.go` | 单一审计来源 |
| T5.2 | 删除基座 `logs` 读端点与 AutoMigrate | `router/api-router.go`、`model/log.go` | 旧端点 404 |
| T5.3 | 删除多用户/计费字段与迁移分支 | `model/channel.go`、`model/pricing.go`、`model/*migration*.go` | schema 无残留列 |
| T5.4 | 索引与保留期；无界扫描加窗口/样本上限 | `model/pbr_request_log.go`、`internal/api/**` | 查询计划命中索引 |
| T5.5 | rebuild 分批提交；webhook 清理纳入每日任务、4xx 不重试 | `model/stats_rebuild.go`、`internal/webhook/**` | 大库 rebuild 不丢日志 |

## M6 前端

| ID | 任务 | owner 文件 | 验收 |
|---|---|---|---|
| T6.1 | 密钥列表 cursor 分页；playground/chat 选密钥同源 | `web/src/features/keys/api.ts`、`features/playground/**`、`features/chat/hooks/**` | >50 条不丢数据 |
| T6.2 | `transient_error` 展示可重试错误页，不跳登录 | `web/src/routes/_authenticated/route.tsx` | 断网/5xx 保留深链 |
| T6.3 | 删除 chat 预设与 `/chat*` 路由 | `web/src/features/chat/**`、`web/src/routes/_authenticated/chat*.tsx` | 路由不存在 |
| T6.4 | 错误态/空态/自动刷新/格式化统一 | `web/src/features/**`、`web/src/lib/format*` | 失败不渲染为空态 |
| T6.5 | 健康状态只读后端字段 | `web/src/features/channel-status/index.tsx` | 前端无成功率阈值 |
| T6.6 | 术语与 i18n 补翻；删除多用户/计费残留 | `web/src/i18n/**`、`features/system-settings/**`、`features/home/**` | 7 locale 值同步 |

## M7 收尾

| ID | 任务 | 验收 |
|---|---|---|
| T7.1 | 删除 auto-disable 状态机，只保留熔断 | 配置项删除、测试更新 |
| T7.2 | `privacy/` 改为显式模型目录 + 发布前置校验 | 干净 clone 可构建 |
| T7.3 | 删除过程残留：`breakdown/`、`.breakdown-*`、`tool-parity/`、`routing-fixture.*` | 工作区干净 |
| T7.4 | 文档索引与 CHANGELOG 破坏性变更 | 索引完整 |

## 并行建议

- M1 的 T1.1 → T1.2/T1.3 串行；T1.5/T1.6 在 T1.4 完成后按适配器分组并行。
- M2、M3、M4 在 M1 合入后可三路并行，文件 owner 不重叠。
- M5 依赖 M3（真相层决定日志字段）；M6 依赖 M4（端点形状稳定）。
- 每个里程碑结束时跑 `docs/test-spec-v1.md` §8 对应闸口，不得跨里程碑提前清理。
