# 任务拆分：耗尽收尾按证据判定 + 成员配置错误 + 请求级预算

契约：`docs/routing-spec-v1.md` §4.1/§4.1.4/§4.2/§4.5/§6/§7/§8、`docs/api-spec-v1.md` §4.4/§6.5/§6.11、`docs/design-v1.md` §7.4/§7.11。

## T1 `internal/route`（owner：路由运行态）

- `KindConfigInvalid` + `Classify` 标记（400/403/404，模型不在套餐/不存在；优先于 403 hard_auth）。
- `KindRequestTimeout` + `GatewayBudgetError`（504 `request_timeout`，skipRetry，不写成员运行态）。
- `Runtime.CooldownReasons map[MemberKey]ErrorKind`：写入/延长冷却时记录原因；成功、探活清理、prune、stale-key 迁移同步；Health 输出 `cooldown_reason`。
- `recordConfigInvalid`：写 `RejectCooldownSeconds` 冷却（原因 config_invalid），清零 RejectStreak，不计熔断分。
- `State` 新增耗尽证据：`attemptedCalls`、`rejectOnly`、`transientSkipped`、`budgetDeadlineMs`；
  `recordSkipWithStatusLocked` 对 `cooldown/circuit_break/skipped/throttled` 置 transientSkipped；
  `Exhaustion()` 返回 `{Attempted, RejectOnly, TransientSkipped, BudgetExhausted}`。
- panic：候选排除 `CooldownReasons[key] ∈ {upstream_reject, config_invalid, hard_auth, hard_quota}`。
- 预算：`NewState` 写 `budgetDeadlineMs = nowMs()+240s`；`Next` 在选新成员/同成员重试前检查，到期 `abortErr=GatewayBudgetError`。
- 单测：config_invalid 分类与冷却原因、panic 不覆写非瞬态冷却、耗尽三条件矩阵、预算到期中止、health 字段、迁移/清理。

## T2 `controller` / `middleware`（owner：协议收尾）

- `noChannelError` 改读 `state.Exhaustion()`：
  - BudgetExhausted → 504 `GatewayBudgetError`；
  - Attempted && RejectOnly && !TransientSkipped && LastError=upstream_reject → 透传；
  - 其余 → 503，并保留 attempts。
- `PBRNextChannel` 透传 `state.AbortError()`（已存在），确认 504 不被改写成 503。
- `lane_unavailable` 只为 503 登记；504/400 不登记。
- 测试：三条件矩阵、预算 504 文案/状态码、日志 `error_kind=request_timeout`、既有 429 透传回归。

## T3 `web`（owner：展示层）

- 日志/渠道状态类型补 `config_invalid`、`request_timeout`、`cooldown_reason`。
- 7 个 locale 文案同步；无行为逻辑。
- 测试：类型/文案 key 覆盖。

## 验收

- `go build ./... && go vet ./... && go test ./... -count=1`；`cd relaykit && go test ./... -count=1`。
- `cd web && pnpm typecheck && pnpm lint && pnpm test && pnpm format:check && pnpm copyright:check && pnpm build`。
- L2 `verify/e2e-api/ops_runbook.sh`；L3 `verify/e2e-ui/user_journey.py`。
- 针对性用例：config_invalid、panic 冷却原因、耗尽三条件、240s 预算、504 契约。
