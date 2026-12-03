# 任务拆分：流内错误帧按上游状态码分类（ADR 0017）

> 临时拆分文档，实现完成并验收后删除。

## 边界

- 只改「提交前流内错误帧」的分类入口；不改 `reject_streak` 机制、熔断三态、冷却默认值。
- 不改 dify / tencent / coze / baidu / openai-image 等使用协议业务码的适配器（它们没有 HTTP 状态码语义，维持现状）。

## 任务

| # | 范围 | 产出 |
|---|---|---|
| 1 | `relay/helper/stream_reject.go` | `IsUpstreamErrorFrameWithStatus` 提取上游状态码；`NewUpstreamStreamError(msg, status)`；旧函数保留为无状态码包装 |
| 2 | `internal/route/route.go` | `Classify` 对 `ErrorCodeUpstreamReject` 先按状态码分流：429→`soft_rate_limit`，408/5xx→`soft_transient`，其余→`upstream_reject` |
| 3 | `relay/channel/{openai,claude,gemini,xai}` 8 个调用点 | 改用带状态码的判定与构造 |
| 4 | 测试 | helper 状态码提取（结构化字段 / message 前缀 / 无状态码回落）；route 分类（429/500/400）与 `reject_streak` 回归 |
| 5 | `docs/routing-spec-v1.md` §4.1 / §4.1.3 / §4.4 | 补充流内帧按上游状态码分类的契约 |

## 验收

- `go build ./... && go vet ./... && go test ./... -count=1`
- 生产观察：流内 429/5xx 不再产生 `reject_cooldown`。
