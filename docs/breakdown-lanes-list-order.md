# 拆分：路由页车道列表 + 拖动排序落库 + 刷新/探活

> 临时文档：任务闭合后删除（AGENTS.md 大任务流程 ④）。

## 契约（已由 `docs:` 提交定稿）

- `Lane.Priority`（int，默认 0）：车道间**显示顺序**，大者靠前，同值按名称升序，**不参与选路**。
- `PUT /api/lanes/order`：`{names:[...]}` 恰好覆盖全部车道名各一次 → 400 `validation_failed`；按序重写 `N..1`；`{"changed":n}`；`dry_run=true` → preview；审计 `diff.lanes.update(name=order)`。
- `GET /api/lane-summaries`：items 增加 `priority`。
- 前端：路由页由卡片网格改**列表**；行首拖动排序；页头「刷新」；成员行「立即探活」。

## 任务

### T1 后端模型与重排（`model/lane.go`）
- `Lane.Priority int` 字段（`gorm:"not null;default:0"`；不加 index，量级小）。
- `ErrLaneOrderInvalid`；`ValidateLaneOrder(names)`（只校验）；`ReorderLanes(names)`（事务内 `priority = N-i`，返回 changed 数）。
- 校验：缺名 / 重名 / 未知车道 → 该错误。
- `LaneSummary`/`ListLaneSummaries` 返回 `priority`，并按 `priority desc, name asc` 排序（前端不再自行排序）。

### T2 后端端点（`internal/api/lanes.go` + `ops_routes.go`）
- `PUT /api/lanes/order` handler：`dry_run` → preview（`diff.lanes.update`），否则落库 + `writeAudit("update","lane","order",...)`。
- 登记进端点表（漏登记 → 守卫测试失败）。
- 错误映射：`ErrLaneOrderInvalid` → 400 `validation_failed`。

### T3 后端测试
- `model/lane_order_test.go`：合法重排写 `N..1`；缺名/重名/未知 → 错误且不落库；`ValidateLaneOrder` 不写库。
- `internal/api/lanes_order_test.go`：端点 200/400、dry-run 不落库、审计行、端点表守卫。

### T4 前端 API 层（`features/routes/api.ts`）
- `PBRLaneSummary.priority: number`。
- `reorderPBRLanes(names: string[]): Promise<{changed:number}>`。

### T5 前端列表行（新 `components/lane-list-row.tsx`，替代 `lane-card.tsx` 的页面用法）
- 行结构：拖动手柄 / 车道名 + 复制 / 状态徽章 / 成员数（含不可用）/ 成员链（组展开、停用标灰）/ 运行态 / 「立即探活」（每成员）/ 「编辑成员链」/「删除车道」。
- 保留 `manualPinMissing` / `manualPinDisabled` 告警。
- 复用 `LaneRuntimeCell`、`ChannelAvatar`、`StatusBadge`。

### T6 前端路由页（`features/routes/index.tsx`）
- 网格 → `<ul>` 列表；`items` 按 `laneSummary.priority` 排（后端已排，前端不重排）。
- 拖动排序：照 `member-group-panel.tsx` 的原生 DnD（手柄 `draggable`、`onDragOver` 计算 before/after、`onDrop` 调 `reorderPBRLanes`，乐观更新 + 失败回滚 + toast）。
- 页头「刷新」按钮（调既有 `refresh`，加 `isFetching` 旋转）。
- 移除卡片网格相关类名与布局测试，改列表断言。

### T7 前端测试
- 列表渲染：成员顺序、组引用展开、停用标灰、不可用计数。
- 拖动：`dragstart/dragover/drop` 后调用 `reorderPBRLanes` 且顺序正确；失败回滚。
- 刷新按钮触发重取；「立即探活」调用 `POST /api/channels/{name}/test` 并展示 `penalty_cleared`。

### T8 验收
- `go build/vet/test`、relaykit、`pnpm typecheck/lint/test/format/copyright`。
- L2 `ops_runbook.sh`：新增「车道排序写后回读 + dry-run 不落库 + 缺名 400」。
- L3 `user_journey.py`：路由页为列表（`[data-lane-row]`）、页头刷新可点、「立即探活」按钮存在且点击后历史新增。
- 重建 `powerbar-rations:dev` 并重启测试环境。

## 边界

- 不做「强制清除运行态」：绕过探活会把真实故障伪装成健康（ui-spec §路由）。
- 不把车道顺序接进实时路由车道栏（那里按流量排序是有意的）。
- 不改 `GET /api/models` 的排序语义（它服务模型管理页与 `/v1/models`）。
