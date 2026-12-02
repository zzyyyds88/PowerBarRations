# 控制台 IA 收敛（breakdown）

> 一次性拆分文档：实现与验收完成后删除（AGENTS 大任务第 ④ 步）。
> 真源：`docs/ui-spec-v2.md` §10 / §13.4 / §实时路由（2026-12-02 二次裁决）。

## 目标（用户 2026-12-02 裁决）

1. 删除「渠道状态」页（与实时路由重复、基本不用）。
2. 删除「用量分析」下的「会话」「上下文」页（请求详情已含）。
3. 「模型目录」移入系统设置（模型与路由域内新增 catalog 节）。
4. 「渠道与模型」只剩渠道管理 → 渠道管理提为一级入口。
5. 「请求」提为一级入口，改名「使用日志」。
6. 实时路由拓扑**不封顶、不内部滚动**（封顶会裁掉成员行）。
7. 侧边栏 15rem → 13rem。
8. 实时请求列表 50 → 10 条。

## 任务与文件所有权

### T1 主 agent：IA 与壳

- `web/src/hooks/use-sidebar-data.ts`：控制中心 = 实时路由 / 数据概览 / 路由管理 / 渠道管理 / 使用日志 / API 密钥；系统组不变。
- `web/src/config/routes.ts`：删除 health/sessions/context 常量；catalog 新增 settings 路径常量。
- `web/src/config/workspaces.ts`：connections 只留 channels；logs 只留 requests/masking/audit/tasks。
- `web/src/components/ui/sidebar.tsx`：`SIDEBAR_WIDTH` 15rem → 13rem。
- `web/src/lib/legacy-route.ts`：为被删路径加 302（health → /live-routing、sessions/context → /logs/requests、catalog → 设置内 catalog）。
- 模型目录入设置：`features/models` 增 `embedded`，`system-settings/models/section-registry.tsx` 增 `catalog` 节。
- i18n：导航标签与设置分节名（7 locale）。

### T2 子代理：删除三个页面

- 删 `routes/_authenticated/connections/health.tsx`、`logs/sessions.tsx`、`logs/context.tsx`。
- 删 `features/channel-status/index.tsx` + `__tests__/channel-status-page.test.tsx`（**保留** live-routing 系列）。
- 删 `features/usage-logs/sessions/**`、`features/usage-logs/contexts/**`。
- 清理仅被这些页面使用的 import/导出；**不改** `use-sidebar-data.ts`、`config/**`、locales。
- 跑 typecheck + 受影响测试，报告残留引用。

### T3 子代理：实时路由不封顶 + 10 条

- `live-routing-card.tsx`：去掉 `[data-topology-scroll]` 包裹与 `lg:max-h/overflow`，拓扑自然展开。
- `live-requests.ts`：`LIVE_REQUEST_LIMIT` 50 → 10。
- 单测同步（布局守卫去掉 max-h 断言、limit 相关断言）。
- 不改 L3（主 agent 负责）。

### T4 主 agent：验收

- L3 旅程：删除渠道状态/会话/上下文段落，更新 IA 与列表条数断言；补「渠道管理/使用日志为一级入口」「无渠道状态页」。
- 全量闸口：go、pnpm、L2/L3/L4；真机截图量高。

## 停止条件

- 删除页面若有独占信息（详情抽屉里没有）→ 先报告，不删。
- 拓扑不封顶后 1440×900 下连线错位或滚动异常 → 停下报告。
- 设置内嵌模型目录若破坏设置页保存语义 → 改用设置内独立子项并报告。