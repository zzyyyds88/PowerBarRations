# 实时路由二次重做（breakdown）

> 一次性拆分文档：实现完成、验收通过后删除（AGENTS「功能变更流程」大任务第 ④ 步）。
> 规范真源：`docs/ui-spec-v2.md` §实时路由 / §10 / §13.4、`docs/routing-spec-v1.md` §5.2。

## 目标（用户 2026-12-02 裁决）

1. 渠道速度并进拓扑：成员行显示该渠道 30s 输出速度，车道行显示本车道合计；
   删除独立「渠道速度」面板与空闲折叠。
2. 路由故事移到拓扑统计行正下方、全宽纯文本（magpie 式），不再与请求列表分栏；
   请求列表回到全宽。
3. 顶部收口：全局顶栏的游乐场/搜索图标化；实时路由页取消页面级标题块。
4. 状态话术统一为短标签 + 紧凑时长（`熔断 1m20s`，不再「· 还剩 8 分 32 秒」）。
5. 熔断回避上限默认 1800 → 120 秒（退避 60→120 封顶）。

## 任务与文件所有权（子代理不重叠）

### T1 后端：熔断默认上限（`internal/route/runtime.go` + 本包测试）

- `DefaultCircuitSettings().MaxOpenSeconds` 1800 → 120。
- 补/改单测：重复打开退避序列 `60 → 120 → 120`（而不是 240/480）。
- 验收：`go test ./internal/route/... -count=1`；`go build ./...`。

### T2 壳：顶栏图标化 + ConsolePage headerless（`web/src/components/**`）

- `console-actions.tsx`：游乐场按钮只留图标，文字进 `aria-label` + `title`（保留可访问名）。
- `app-header.tsx` / `search.tsx`：搜索按钮始终图标化（不再在 sm 以上展开成输入框外观），
  保留 `aria-label` 与 `⌘K` 提示（可留在 `title`）。
- `console-page.tsx`：新增 `headerless?: boolean`——不渲染标题块（title/description/actions
  区块），但保留 `Main`、滚动区与 `PageFooterProvider`（分页 portal 不能丢）。
- 验收：`pnpm typecheck`、`pnpm lint`、相关组件测试；L3 顶栏断言仍通过。

### T3 页面：速度入拓扑 + 故事归位 + 话术（`web/src/features/channel-status/**`、`web/src/i18n/**`）

- 抽 `useChannelSpeed()`（30s 窗口、5s 刷新、页面隐藏暂停）供本页使用；
  `ChannelSpeedPanel` 及其测试删除，`features/channel-speed` 只保留 `api.ts`（若测试随之迁移）。
- `live-routing-page.tsx`：`ConsolePage headerless`；卡片 `hideTitle` 取消（标题在卡头出现一次）；
  页内不再渲染速度面板。
- 车道行：`可用/总数` 右侧加本车道合计速度；成员行：状态右侧加该渠道速度（`—` 表示无流量）。
- 故事区：移到统计行下方、请求列表上方，全宽；去掉独立卡片边框（`inline` 变体）。
- 话术：`live-routing-members.tsx` 与 `live-requests.ts` 的时长格式统一为 `45s/1m20s/2h5m`；
  状态短标签见 ui-spec §实时路由；7 个 locale 同步，删除旧键。
- 验收：`pnpm test`（channel-status + channel-speed 相关）、`pnpm typecheck`、`pnpm lint`。

### T4 验收（主 agent）

- 单测：T3 的布局守卫改为「故事在统计行下方、请求列表全宽、无速度面板、成员行有速度」。
- L3：更新实时路由段断言（故事位置、无面板、成员行速度、headerless），保持 0 FAIL。
- 真机：量卡片高度、截图三档宽度；确认连线在拓扑内滚后仍对齐。

## 停止条件

- 任一规范与实现冲突：先报告，不自行改规范偏就实现。
- 后端测试红、或 L3 红：不合并，回到 owner 修复。
- 需要新增后端端点或改选路算法（除 T1 默认值）时停止并询问。