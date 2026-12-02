/*
Copyright (C) 2023-2026 QuantumNous

This program is free software: you can redistribute it and/or modify
it under the terms of the GNU Affero General Public License as
published by the Free Software Foundation, either version 3 of the
License, or (at your option) any later version.

This program is distributed in the hope that it will be useful,
but WITHOUT ANY WARRANTY; without even the implied warranty of
MERCHANTABILITY or FITNESS FOR A PARTICULAR PURPOSE. See the
GNU Affero General Public License for more details.

You should have received a copy of the GNU Affero General Public License
along with this program. If not, see <https://www.gnu.org/licenses/>.

For commercial licensing, please contact support@quantumnous.com
*/
/*
实时路由页「实时请求」列表的纯逻辑（ui-spec-v2 §实时路由，2026-12-02）。

不依赖 React / DOM / 网络，便于单测。数据源是 `/api/v1/logs`（含 attempts 链）。

范围口径：
- `live`：网关保留的最近 N 条（后端游标列表的天然顺序），不做时间过滤；
- `today`：本地当日 00:00 起（`since` 用本地时区换算成 Unix 秒），到此刻。

分组口径：按请求（不分组）/ 按会话（`session_key || session_id`）/ 按密钥（`key_name`）。
缺省值必须落进显式分组，不能静默丢行。
*/
import type { PBRRequestLogListItem } from '@/features/usage-logs/pbr/pbr-logs-api'

export type LiveRequestScope = 'live' | 'today'
export type LiveRequestGroupBy = 'request' | 'session' | 'key'
export type LiveRequestMetric = 'latency' | 'tokens' | 'cache' | 'cost'

/** 实时列表一次取多少条：既是「实时」窗口大小，也是网关保留上限的展示值。 */
export const LIVE_REQUEST_LIMIT = 10

/** 本地当日 00:00 的 Unix 秒。`now` 注入便于单测。 */
export function startOfLocalDaySeconds(now: number): number {
  const date = new Date(now)
  date.setHours(0, 0, 0, 0)
  return Math.floor(date.getTime() / 1000)
}

/** 范围 → `/api/v1/logs` 查询参数（`since` 只在 today 生效）。 */
export function scopeQuery(
  scope: LiveRequestScope,
  now: number
): { limit: number; since?: number } {
  if (scope === 'today') {
    return { limit: LIVE_REQUEST_LIMIT, since: startOfLocalDaySeconds(now) }
  }
  return { limit: LIVE_REQUEST_LIMIT }
}

/** 会话分组键：会话键优先，其次会话 id；都没有归入空串（「无会话」组）。 */
export function sessionGroupKey(log: PBRRequestLogListItem): string {
  const key = (log.session_key || '').trim()
  if (key) return key
  const id = (log.session_id || '').trim()
  return id
}

/** 密钥分组键：`key_name`，缺失归入空串（「无密钥」组）。 */
export function keyGroupKey(log: PBRRequestLogListItem): string {
  return (log.key_name || '').trim()
}

export interface LiveRequestGroup {
  /** 分组键；空串表示缺省组（无会话 / 无密钥）。 */
  key: string
  /** 组内请求数。 */
  count: number
  items: PBRRequestLogListItem[]
}

/**
 * 按所选维度分组。组顺序 = 组内最新请求的时间顺序（列表本身已是倒序），
 * 组内保持原顺序（时间倒序），不重排。
 */
export function groupRequests(
  items: PBRRequestLogListItem[],
  groupBy: LiveRequestGroupBy
): LiveRequestGroup[] {
  if (groupBy === 'request') {
    return items.length > 0 ? [{ key: '', count: items.length, items }] : []
  }
  const pick = groupBy === 'session' ? sessionGroupKey : keyGroupKey
  const order: string[] = []
  const buckets = new Map<string, PBRRequestLogListItem[]>()
  for (const item of items) {
    const key = pick(item)
    const bucket = buckets.get(key)
    if (bucket) {
      bucket.push(item)
    } else {
      buckets.set(key, [item])
      order.push(key)
    }
  }
  return order.map((key) => {
    const groupItems = buckets.get(key) ?? []
    return { key, count: groupItems.length, items: groupItems }
  })
}

/**
 * 请求最终结果三态。
 *
 * `success=true` 不等于"干净成功"：流式请求提交后收到的流内 error 帧，传输层记
 * `success=true` + 200，但 `error_kind=upstream_reject`、`error_summary` 记上游报文
 * （api-spec §4.4、ADR 0013）。把它当纯成功会掩盖真实失败，所以单列 `degraded`。
 */
export type RequestOutcome = 'success' | 'degraded' | 'failed'

export function requestOutcome(log: PBRRequestLogListItem): RequestOutcome {
  if (log.success !== true) return 'failed'
  return (log.error_kind || '').trim() !== '' ? 'degraded' : 'success'
}

/** 缓存命中率（`cache_read / (cache_read + prompt)`）；分母为 0 时返回 null。 */
export function cacheHitRate(log: PBRRequestLogListItem): number | null {
  const read = Number(log.cache_read_tokens ?? 0)
  const prompt = Number(log.prompt_tokens ?? 0)
  const total = read + prompt
  if (!Number.isFinite(total) || total <= 0) return null
  return read / total
}

/** 该请求的总 token（输入 + 输出）。 */
export function totalTokens(log: PBRRequestLogListItem): number {
  return Number(log.prompt_tokens ?? 0) + Number(log.completion_tokens ?? 0)
}

/**
 * 行指标取值：缺字段返回 null（渲染成 `—`，不用 0 冒充）。
 * 单位由调用方决定，这里只给数值。
 */
export function metricValue(
  log: PBRRequestLogListItem,
  metric: LiveRequestMetric
): number | null {
  switch (metric) {
    case 'latency':
      return Number.isFinite(log.total_ms) && log.total_ms > 0
        ? log.total_ms
        : null
    case 'tokens':
      return totalTokens(log) > 0 ? totalTokens(log) : null
    case 'cache':
      return cacheHitRate(log)
    case 'cost':
      return Number.isFinite(log.estimated_cost) ? log.estimated_cost : null
    default:
      return null
  }
}

/** 选中行的解析：固定 id 在列表里找不到（已被淘汰）时返回 null。 */
export function resolveSelectedLog(
  items: PBRRequestLogListItem[],
  selectedId: number | null
): PBRRequestLogListItem | undefined {
  if (selectedId === null) return undefined
  return items.find((item) => item.id === selectedId)
}

/**
 * 故事区要讲的那条请求：
 * 固定了 id 就用它（找不到则回落到最新一条），否则用最新一条。
 */
export function storyLog(
  items: PBRRequestLogListItem[],
  selectedId: number | null
): PBRRequestLogListItem | undefined {
  return resolveSelectedLog(items, selectedId) ?? items[0]
}

/**
 * 选中请求在拓扑上的归属：谁真正回答了它、谁被尝试后绕过。
 *
 * 口径直接取 `attempts[]`（routing-spec §9）：`success` 的那次是「回答了这个请求」，
 * 其余（`failed`/`cooldown`/`circuit_break`/`skipped`/`disabled`/`throttled`）都算绕过。
 * 没有 attempts 链（历史行或未落链）时两者都为空——不按运行态猜归属。
 */
export function requestAttribution(log: PBRRequestLogListItem | undefined): {
  answered?: string
  bypassed: string[]
} {
  if (!log || log.attempts.length === 0) return { bypassed: [] }
  const bypassed: string[] = []
  let answered: string | undefined
  for (const attempt of log.attempts) {
    const member = (attempt.member || '').trim()
    if (!member) continue
    if (attempt.status === 'success') {
      answered = member
    } else if (!bypassed.includes(member)) {
      bypassed.push(member)
    }
  }
  // 成功的成员不会同时算绕过（同成员先失败后成功时，仍以"回答了"为准）。
  return {
    answered,
    bypassed: answered ? bypassed.filter((m) => m !== answered) : bypassed,
  }
}

/** 尝试链里「被跳过、没真正发往上游」的状态（routing-spec §9）。 */
const SKIPPED_ATTEMPT_STATUSES = new Set([
  'cooldown',
  'circuit_break',
  'skipped',
  'disabled',
  'throttled',
])

export interface RouteNarrative {
  /** 车道模式（manual / failover），来自车道配置。 */
  mode: 'manual' | 'failover'
  /** 真正发往上游的尝试数（`success` + `failed`）。 */
  upstreamAttempts: number
  /** 被跳过的成员数（冷却/熔断/限流/停用），没有真正打上游。 */
  skipped: number
  /** 成功之前失败的成员数。 */
  failedBeforeSuccess: number
  /** 最终回答的成员（`channel/upstream_model`）；失败请求为 undefined。 */
  answered?: string
}

/**
 * 把 attempts 链归纳成一句可解释的选择结论。
 *
 * 只陈述日志里确实有的事实：车道模式、跳过数、失败数、最终由谁回答。
 * 不推断亲和命中或优先级排序——日志没有这两个标记，编出来就是假话。
 */
export function routeNarrative(
  log: PBRRequestLogListItem | undefined,
  mode: 'manual' | 'failover'
): RouteNarrative {
  const attempts = log?.attempts ?? []
  let skipped = 0
  let failedBeforeSuccess = 0
  let answered: string | undefined
  for (const attempt of attempts) {
    if (attempt.status === 'success') {
      answered = (attempt.member || '').trim() || undefined
      break
    }
    if (SKIPPED_ATTEMPT_STATUSES.has(attempt.status)) skipped += 1
    else if (attempt.status === 'failed') failedBeforeSuccess += 1
  }
  const upstreamAttempts = attempts.filter(
    (a) => a.status === 'success' || a.status === 'failed'
  ).length
  return { mode, upstreamAttempts, skipped, failedBeforeSuccess, answered }
}
