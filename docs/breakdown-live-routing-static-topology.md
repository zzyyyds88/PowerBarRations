# 任务拆分：实时路由静态拓扑 + last_attempt_at

> 临时文档，实现完成并验收后删除（`chore:`）。

## 目标

1. 实时路由拓扑简化为「网关 → 每个成员一条静态线」，删除车道→网关线、线束合并、名次标签。
2. 动效只表达真实请求：成员最近 2 秒内被选中转发（`last_attempt_at`）时做一次有限脉冲，
   空闲时零持续动画。
3. 删除 SVG 滤镜（`feGaussianBlur`）、SMIL `animateMotion`、无限 `stroke-dashoffset` 动画。
4. 生图聚合不写代码：确认后端已支持 `/v1/images/*` 走车道选路，给出渠道+车道配置与验证命令。

## 契约

- `api-spec §6.5` 成员健康快照新增 `last_attempt_at`（RFC3339|null）：
  最近一次被选路选中、开始向上游发起请求的时间；不代表成功，也不代表在途。
- `routing-spec §7`、`ui-spec-v2 §实时路由`、`test-spec 7d` 已同步（docs 提交 `0a5de32`）。

## 任务

### T1 后端运行态（internal/route）

- [ ] `Runtime` 新增 `LastAttempt map[MemberKey]int64`，`newRuntime` 初始化。
- [ ] `markCurrentLocked` 写入 `LastAttempt[key] = nowMs()`。
- [ ] `Reset` 清空；`pruneStaleLocked` 删除不在 `valid` 的键。
- [ ] `MemberHealth` 新增 `LastAttemptAt *string json:"last_attempt_at"`，`Health()` 投影。
- [ ] 测试：快照含字段、Reset 清零、prune 删除、从未尝试为 null。

### T2 前端数据层

- [ ] `route-events.ts` 的 `LaneMemberHealth` 新增 `last_attempt_at`。
- [ ] `live-routing.ts`：`LiveMemberRow` 新增 `lastAttemptAtMs: number | null`；
      `flattenMembers` 合并时取较新的 `lastAttemptAtMs`；
      新增 `isRecentlyAttempted(ms, now, windowMs)`；
      删除 `laneBundles` / `LaneBundle`。
- [ ] 测试：合并取较新值、脉冲窗口边界、删除 `laneBundles` 相关用例。

### T3 拓扑组件

- [ ] `routing-connectors.tsx` 重写：只画网关→成员静态线；无 filter、无 SMIL；
      `pulsingKeys` 命中时加有限脉冲 class；测量依赖只含成员集合/尺寸，不含 `nowMs`。
- [ ] `live-routing-card.tsx`：删除 `laneRefs`/`bundles`/`active`；
      计算 `pulsingKeys` 与 `memberStates`；传新 props。
- [ ] `live-routing-lanes.tsx`：删除 `registerRef`。
- [ ] `styles/index.css`：删除 `.pbr-wire-spark`、`.pbr-wire-packet`、
      `@keyframes pbr-wire-flow` 与无限动画；新增有限 `pbr-wire-pulse`；
      `prefers-reduced-motion` 下禁用。

### T4 验收

- [ ] `go build ./... && go vet ./... && go test ./... -count=1`
- [ ] `cd relaykit && go test ./... -count=1`
- [ ] `cd web && pnpm typecheck && pnpm lint && pnpm test && pnpm format:check && pnpm copyright:check && pnpm build`
- [ ] L3：`python3 verify/e2e-ui/user_journey.py`（真实浏览器）
- [ ] 手工确认：空闲车道无动画；有请求时对应成员线脉冲一次后静止。

### T5 生图聚合（无代码）

- [ ] 确认 `router/relay-router.go` 已注册 `/v1/images/generations|edits|variations`。
- [ ] 给出渠道配置（OpenAI 兼容，base_url `https://llm.lyzm.xyz/v1`）+ 同名车道 + curl 验证命令。
- [ ] 说明真实 key 需由运维在本机 `.env` / 控制台配置，仓库不留凭据。

## 禁止

- 不引入新的无限动画、SVG 滤镜或 SMIL。
- 不为脉冲新增每秒重测几何。
- 不改车道选路、冷却、熔断语义。
