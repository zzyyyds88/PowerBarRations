# ADR 0017: 流内错误帧按上游状态码分类（待实施）

- 状态：已记录，待实施（2026-12-03）
- 关联：[routing-spec §4.1 / §4.1.3 / §4.4](../routing-spec-v1.md)、[ADR 0016](0016-outbound-error-contract-and-truth-layer.md)
- 触发：2026-12-03 生产排障——某成员的上游在流内返回 500 transient 与 429 限流，被统一记为 `upstream_reject` 并累计 `reject_streak`，连续 5 次后写 120s 冷却，导致该成员在冷却窗口内被整条车道跳过。

## 问题

1. **流内错误帧丢失上游状态码。** 提交前的 SSE `error` 帧统一经 `relay/helper` 的 `NewUpstreamStreamRejectError` 包装成 `upstream_reject` + HTTP 400，帧内上游自己的状态码（500、429）与语义（transient、rate limit）不再参与分类。
2. **错误分类错位。** 上游 5xx 表示"该成员此刻处理不了"，429 表示"该成员要求放慢"，两者都不是"这份请求被该成员拒绝"。现在它们都被当成成员级拒绝，进入 `reject_streak` 的"配置可疑"计数。
3. **后果被放大。** `reject_streak` 达到阈值（默认 5）后写 `reject_cooldown_seconds`（生产 120s）冷却；冷却期内该成员在 attempts 链里直接显示 `cooldown`，请求跳过它换下一成员。功能上请求仍成功，但第一梯队被周期性跳过，前 4 次失败还会白打上游。
4. **可观测性被污染。** 健康快照把上游临时故障记成 `upstream_reject`（"配置可疑"），排障时会被误导为渠道配置问题。

## 被否方案

- **只把 `transient` / 限流文案加入 `requestScopedRejectMarkers`。** 治文案不治语义：上游换一种措辞就再次漏判；5xx 仍被记成 `upstream_reject`，健康态继续失真。
- **调大 `reject_streak_threshold` 或调小 `reject_cooldown_seconds`。** 配置绕过，不解决分类；真配置错误仍会被误计，临时抖动仍会触发长冷却。
- **删除 `reject_streak` 机制。** 会让真配置错误（模型不存在、缺必需 header、账号无权限）在每个请求上都白打一次；该机制对持续性 4xx 仍有价值。
- **流内错误一律按 `soft_transient`。** 会把内容审查、参数不支持等请求级拒绝也当成员故障冷却，误伤健康成员，违反 routing-spec §4.1.2。
- **在各流式 handler 里各自判断状态码。** 违反单一真源，四条入站流式路径会漂移出不同语义。

## 决策

### D1 流内错误帧必须保留上游状态码

提交前的流内 `error` 帧不得再无条件降级为 `upstream_reject` + 400。包装错误必须携带可识别的上游状态码与语义，供 `internal/route` 分类使用。

### D2 分类矩阵（提交前流内错误帧）

| 上游信号 | 分类 | 换成员 | 冷却 / 计数 |
|---|---|---|---|
| 429 | `soft_rate_limit` | 是 | 设 `paced_until`；不写 `cooldown_until`、不计熔断分、不进 `reject_streak` |
| 5xx / 408 | `soft_transient` | 是 | 写 `member_cooldown_seconds` 冷却、计熔断分；不进 `reject_streak` |
| 400 / 422 / 413 / 424 / 451，且命中请求级标记 | `upstream_reject` | 是 | 不冷却、不计熔断分、不进 `reject_streak`（沿用 §4.1.3） |
| 400 / 422 等无法归因到单次请求 | `upstream_reject` | 是 | 计入 `reject_streak`（沿用现状） |
| 无状态码 / 无法识别 | `upstream_reject` | 是 | 保持现状（保守），计入 `reject_streak` |

### D3 状态码提取顺序

1. 帧内结构化字段：`status` / `status_code` / `code` 为 100–599 的整数或三位数字符串；
2. 错误报文的 `^\s*(\d{3})\s*:` 前缀（上游把状态码写进 message 的形态）；
3. 都取不到时按"无状态码"回落 D2 末行。

只认 100–599；其余值视为不可识别，不得据此改变分类。

### D4 单一 owner

状态码提取与分类沿用现有边界：`relay/helper` 负责从原始帧提取并构造携带状态码的错误，`internal/route` 的 `Classify` / `IsRequestScopedUpstreamReject` 负责分类。四条入站流式路径只传原始帧，不各自判断。

### D5 `reject_streak` 保留，只收窄入口

不删除"连续配置可疑拒绝"机制，仅将其入口限定为"持续、可归因到配置或成员的 4xx 拒绝"。临时故障与限流不得进入该计数。

## 后果

- **代码改动点**：`relay/helper/stream_reject.go` 增加携带状态码的构造（保留旧构造给确实无法提取的路径）；`internal/route/route.go` 的 `Classify` 与 `IsRequestScopedUpstreamReject` 识别流内帧状态码；四个入站流式 handler 的调用点改为传入原始帧或提取后的状态码。
- **spec 更新**：routing-spec §4.1 `upstream_reject` 行、§4.1.3、§4.4 补充"流内错误帧按上游状态码分类"；§7 健康快照字段语义不变。
- **测试**：新增流内 429 / 500 / 400 分类单测；回归"请求级 400 不计数""连续 4xx 仍计数""429 中断 `reject_streak`""无状态码回落现状"。
- **不改**：`reject_streak` 阈值与冷却默认值、manual 车道不写冷却、熔断三态语义。
- **验收**：`go build ./... && go vet ./... && go test ./... -count=1`；生产观察上游流内 5xx / 429 不再触发 `reject_cooldown`。
