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
import type { PBRLaneSummary } from '@/features/routes/api'
/*
渠道状态页「实时路由」的纯逻辑（不依赖 React，便于单测）。

数据口径（routing-spec §5/§6、api-spec §5.7、§6.5）：
- 成员运行态来自 SSE / 健康轮询快照（`LaneMemberHealth`），不是页面自己猜的；
- 成员顺序以快照为准（后端解析成员组后按优先级降序给出）；
- 冷却/熔断倒计时用 `now` 注入，渲染期不调 `Date.now()`（react/purity）。
*/
import dayjs from '@/lib/dayjs'
import type { LaneHealthSnapshot, LaneMemberHealth } from '@/lib/route-events'

/** 成员实时状态。`current` 与故障态可以并存（当前成员也可能正在冷却）。 */
export type MemberLiveKind =
  | 'lane-disabled'
  | 'disabled'
  | 'channel-disabled'
  | 'circuit-open'
  | 'rate-limited'
  | 'cooldown'
  | 'probing'
  | 'half-open'
  /**
   * 连续被上游拒绝（upstream_reject）且仍可被选路。
   *
   * 这是事实陈述，不是配置结论：拒绝可能是内容审查/参数不支持（只针对这一份
   * 请求），也可能是网关没转发上游必需的头（配置问题）。界面只显示「上游拒绝
   * N 次」，是否要改配置由运维结合上游报文判断。
   */
  | 'rejected'
  | 'current'
  | 'ready'
  | 'unavailable'
  | 'waiting'

export interface MemberLiveState {
  kind: MemberLiveKind
  /** 是否为车道当前成员（亲和/粘性选中的成员）。 */
  current: boolean
  /** 冷却/熔断剩余秒数；无截止时间或已到期为 null。 */
  secondsLeft: number | null
  /** 需要脉冲提示（探活占用中）。 */
  pulse: boolean
  /** 连续上游拒绝次数（仅 `rejected` 状态有值；后端恒回）。 */
  streak?: number
}

/** 成员实时状态的输入：与 `LaneMemberHealth` 同形，另加车道/渠道开关。 */
export interface MemberLiveInput {
  enabled?: boolean
  available?: boolean
  circuit?: string
  cooldownUntil?: string | null
  /** 限流减速截止（429 语义；与冷却分开，不影响 available）。 */
  pacedUntil?: string | null
  circuitOpenUntil?: string | null
  probing?: boolean
  current?: boolean
  lastErrorKind?: string
  /** 连续 upstream_reject 次数：>0 说明它在白打，配置大概率有问题。 */
  rejectStreak?: number
  laneEnabled?: boolean
  channelEnabled?: boolean
}

/** RFC3339 → 距 now 的剩余秒数（向上取整）。无效/已到期返回 null。 */
export function secondsUntil(
  value: string | null | undefined,
  now: number
): number | null {
  if (!value) return null
  const target = dayjs(value)
  if (!target.isValid()) return null
  const diff = target.valueOf() - now
  if (!Number.isFinite(diff) || diff <= 0) return null
  return Math.ceil(diff / 1000)
}

/**
 * 单个成员的实时状态（显示优先级）：
 * 车道停用 > 成员停用 > 渠道停用 > 熔断打开 > 冷却/限流 > 探活中 > 半开 > 当前 > 就绪 > 不可用。
 *
 * 熔断打开优先于冷却：熔断是更重的结论，且两者的恢复时间可能不同。
 * `current` 单独保留，即使成员正在冷却，行仍可标记为“当前成员”。
 */
export function resolveMemberLiveState(
  input: MemberLiveInput,
  now: number
): MemberLiveState {
  const current = Boolean(input.current)
  const base = { current, secondsLeft: null, pulse: false } as const

  if (input.laneEnabled === false) return { ...base, kind: 'lane-disabled' }
  if (input.enabled === false) return { ...base, kind: 'disabled' }
  if (input.channelEnabled === false) {
    return { ...base, kind: 'channel-disabled' }
  }
  if (input.circuit === 'open') {
    return {
      ...base,
      kind: 'circuit-open',
      secondsLeft: secondsUntil(input.circuitOpenUntil, now),
    }
  }

  const cooldownLeft = secondsUntil(input.cooldownUntil, now)
  if (cooldownLeft !== null) {
    return { ...base, kind: 'cooldown', secondsLeft: cooldownLeft }
  }

  // 429 只减速（routing-spec §4.1.1）：成员仍 available，不是冷却/故障。
  // 单独成『限流中』，排障时不会误判成上游挂了。
  const pacedLeft = secondsUntil(input.pacedUntil, now)
  if (pacedLeft !== null) {
    return { ...base, kind: 'rate-limited', secondsLeft: pacedLeft }
  }

  // 连续被上游拒绝：upstream_reject 不计熔断、不写冷却，所以成员仍「就绪」，
  // 但每次请求都会先白打它一次。这里只陈述事实（连续 N 次被拒），不推断配置
  // 过错——内容审查/参数不支持同样会以 400 到达。冷却中的拒绝由上面的 cooldown
  // 分支表达，不重复。
  if (
    (input.rejectStreak ?? 0) > 0 &&
    input.lastErrorKind === 'upstream_reject'
  ) {
    return { ...base, kind: 'rejected', streak: input.rejectStreak }
  }

  if (input.probing) return { ...base, kind: 'probing', pulse: true }
  // 后端常量是 `half_open`；历史注释/前端曾写 `half-open`，两种都认。
  if (input.circuit === 'half-open' || input.circuit === 'half_open') {
    return { ...base, kind: 'half-open' }
  }
  // “当前成员”只在真的可选时成立：当前成员若因未知原因不可用（例如渠道在
  // 组内被停用、摘要里拿不到 channel_enabled），状态文字必须说“不可用”，
  // 不能拿“当前”掩盖故障。
  if (current && input.available) {
    return { ...base, kind: 'current', current: true }
  }
  if (input.available) return { ...base, kind: 'ready' }
  return { ...base, kind: 'unavailable' }
}

/** 把快照成员映射成状态输入（渠道开关来自车道摘要，组内成员可能缺席）。 */
export function memberStateInput(
  member: LaneMemberHealth,
  options: {
    laneEnabled?: boolean
    channelEnabled?: boolean
  } = {}
): MemberLiveInput {
  return {
    enabled: member.enabled,
    available: member.available,
    circuit: member.circuit,
    cooldownUntil: member.cooldown_until,
    pacedUntil: member.paced_until,
    circuitOpenUntil: member.circuit_open_until,
    probing: member.probing,
    current: member.current,
    lastErrorKind: member.last_error_kind,
    rejectStreak: member.reject_streak,
    laneEnabled: options.laneEnabled,
    channelEnabled: options.channelEnabled,
  }
}

/** 一条车道按选路顺序排好的成员行（快照展开后的顺序）。 */
export interface LaneMemberRows {
  lane: string
  rows: LiveMemberRow[]
}

/**
 * 所有车道的成员行：每条车道各自解析运行态与顺序（顺序属于车道）。
 * 快照未到的车道退回摘要顺序，成员组保持单行。
 */
export function laneMemberRows(params: {
  lanes: readonly PBRLaneSummary[]
  snapshots: ReadonlyMap<string, LaneHealthSnapshot>
  now: number
}): LaneMemberRows[] {
  return params.lanes.map((lane) => ({
    lane: lane.name,
    rows: buildMemberRows({
      lane,
      snapshot: params.snapshots.get(lane.name),
      now: params.now,
    }),
  }))
}

/**
 * 平铺成员列表：每个成员（渠道×模型）只出现一次，运行态共用。
 *
 * 页面不做车道切换，所以「当前成员」按**任一**车道正在用它来标：成员在 A 车道
 * 是当前成员、在 B 车道不是时，卡片仍显示「当前成员」（它确实在服务某条车道）。
 * 顺序取「首次出现」的车道顺序，位置稳定。
 *
 * `lastAttemptAtMs` 是运行态事实，按**所有车道里的最新值**合并：同一成员可能被
 * 多条车道引用，脉冲只应由最近一次真实尝试触发，不能因为先出现的那条车道没流量
 * 就丢掉另一条车道的尝试。
 */
export function flattenMembers(
  byLane: readonly LaneMemberRows[]
): LiveMemberRow[] {
  const rows: LiveMemberRow[] = []
  const index = new Map<string, number>()
  for (const lane of byLane) {
    for (const row of lane.rows) {
      const existing = index.get(row.key)
      if (existing === undefined) {
        index.set(row.key, rows.length)
        rows.push(row)
        continue
      }
      const current = rows[existing]
      // 同一成员在别的车道是当前成员：换成带 current 的那份状态。
      const base = row.state.current && !current.state.current ? row : current
      const latestAttempt = Math.max(
        current.lastAttemptAtMs ?? 0,
        row.lastAttemptAtMs ?? 0
      )
      rows[existing] = {
        ...base,
        lastAttemptAtMs: latestAttempt > 0 ? latestAttempt : null,
      }
    }
  }
  return rows
}

/**
 * 成员最近一次尝试是否落在脉冲窗口内（默认 2 秒）。
 *
 * 只用于「网关 → 成员」连线的有限脉冲；不是"在途"判定（在途看 inflight）。
 * `lastAttemptAtMs` 为 null（从未尝试）永远返回 false。
 */
export function isRecentlyAttempted(
  lastAttemptAtMs: number | null,
  nowMs: number,
  windowMs = 2000
): boolean {
  if (lastAttemptAtMs === null || !Number.isFinite(lastAttemptAtMs)) {
    return false
  }
  const delta = nowMs - lastAttemptAtMs
  return delta >= 0 && delta <= windowMs
}

/**
 * 渠道卡的视觉分档（2026-12-04 用户裁决：不画网关/连线，用卡片样式区分状态）。
 *
 * 运行态有 13 种，但卡片样式只分 6 档——太多颜色等于没有区分：
 * - `serving`：正在服务（当前成员），强调色描边 + 浅底；
 * - `ready`：就绪，普通卡片；
 * - `warning`：冷却/限流/上游连拒/探活/半开，琥珀色左条；
 * - `fault`：熔断打开/不可用，红色左条；
 * - `off`：车道/成员/渠道停用，灰色虚线；
 * - `unknown`：快照未到（等待运行数据），中性虚线。
 */
export type ChannelCardTone =
  | 'serving'
  | 'ready'
  | 'warning'
  | 'fault'
  | 'off'
  | 'unknown'

export function channelTone(kind: MemberLiveKind): ChannelCardTone {
  switch (kind) {
    case 'current':
      return 'serving'
    case 'ready':
      return 'ready'
    case 'cooldown':
    case 'rate-limited':
    case 'rejected':
    case 'probing':
    case 'half-open':
      return 'warning'
    case 'circuit-open':
    case 'unavailable':
      return 'fault'
    case 'disabled':
    case 'channel-disabled':
    case 'lane-disabled':
      return 'off'
    default:
      return 'unknown'
  }
}

/**
 * 一个渠道的聚合运行态（同一渠道被多条车道/多个模型引用时只出现一张卡）。
 *
 * 聚合规则是"取最可用的一档"：任一模型在服务就是 `current`，任一就绪就是
 * `ready`，全都不可用才显示阻塞原因。这样一张卡回答的是"这个渠道现在还能不能用"，
 * 而不是把某条车道的局部故障误报成整渠道故障。
 */
/** 渠道卡内的一行：模型 + 该模型的运行态。 */
export interface ChannelModelState {
  /** 上游模型名（渠道实际收到的模型）。 */
  model: string
  kind: MemberLiveKind
  /** 是否为某条车道的当前成员。 */
  current: boolean
  /** 冷却/限流/熔断剩余秒数。 */
  secondsLeft: number | null
  /** 连续上游拒绝次数（仅 kind=rejected）。 */
  streak?: number
}

export interface ChannelCard {
  channel: string
  /** 该渠道下的模型（按上游模型去重，首次出现顺序）。 */
  models: ChannelModelState[]
  /** 聚合后的运行态（最可用的一档）。 */
  kind: MemberLiveKind
  /** 视觉分档（由 `kind` 映射）。 */
  tone: ChannelCardTone
  /** 冷却/限流/熔断的剩余秒数（同类取最大值；其它为 null）。 */
  secondsLeft: number | null
  /** 连续上游拒绝次数（仅 kind=rejected）。 */
  streak?: number
  /** 最近一次真实尝试（Unix ms，取所有模型最大值）。 */
  lastAttemptAtMs: number | null
}

/** 状态优先级：数字越小越"可用"。 */
const CHANNEL_STATE_RANK: Record<MemberLiveKind, number> = {
  current: 0,
  ready: 1,
  probing: 2,
  'half-open': 3,
  rejected: 4,
  'rate-limited': 5,
  cooldown: 6,
  'circuit-open': 7,
  unavailable: 8,
  'lane-disabled': 9,
  disabled: 10,
  'channel-disabled': 11,
  waiting: 12,
}

/** 同一模型在多个车道里出现时合并：取更可用的一档，同类取更长倒计时/更大连拒。 */
function mergeModelState(
  existing: ChannelModelState,
  incoming: ChannelModelState
): void {
  const incomingRank = CHANNEL_STATE_RANK[incoming.kind]
  const currentRank = CHANNEL_STATE_RANK[existing.kind]
  if (incomingRank < currentRank) {
    existing.kind = incoming.kind
    existing.secondsLeft = incoming.secondsLeft
    existing.streak = incoming.streak
  } else if (incoming.kind === existing.kind) {
    if ((incoming.secondsLeft ?? 0) > (existing.secondsLeft ?? 0)) {
      existing.secondsLeft = incoming.secondsLeft
    }
    if ((incoming.streak ?? 0) > (existing.streak ?? 0)) {
      existing.streak = incoming.streak
    }
  }
  existing.current = existing.current || incoming.current
}

export function channelCards(rows: readonly LiveMemberRow[]): ChannelCard[] {
  const byChannel = new Map<string, ChannelCard>()
  const modelsByChannel = new Map<string, Map<string, ChannelModelState>>()

  for (const row of rows) {
    // 成员组不是渠道：快照未到时组行按等待态展示，不冒充真实渠道。
    if (row.group) continue
    const model = row.upstreamModel || row.label.split('/').pop() || row.channel
    let card = byChannel.get(row.channel)
    let modelIndex = modelsByChannel.get(row.channel)
    if (!card || !modelIndex) {
      card = {
        channel: row.channel,
        models: [],
        kind: row.state.kind,
        tone: channelTone(row.state.kind),
        secondsLeft: null,
        lastAttemptAtMs: null,
      }
      modelIndex = new Map()
      byChannel.set(row.channel, card)
      modelsByChannel.set(row.channel, modelIndex)
    }
    const incoming: ChannelModelState = {
      model,
      kind: row.state.kind,
      current: row.state.current,
      secondsLeft: row.state.secondsLeft,
      streak: row.state.streak,
    }
    const existingModel = modelIndex.get(model)
    if (existingModel) {
      mergeModelState(existingModel, incoming)
    } else {
      modelIndex.set(model, incoming)
      card.models.push(incoming)
    }
    if (
      row.lastAttemptAtMs !== null &&
      (card.lastAttemptAtMs === null ||
        row.lastAttemptAtMs > card.lastAttemptAtMs)
    ) {
      card.lastAttemptAtMs = row.lastAttemptAtMs
    }
  }

  // 渠道聚合从模型行重新计算，避免同一行在多个车道重复时把倒计时叠错。
  for (const card of byChannel.values()) {
    if (card.models.length === 0) continue
    let best = card.models[0]
    for (const model of card.models) {
      if (
        CHANNEL_STATE_RANK[model.kind] < CHANNEL_STATE_RANK[best.kind] ||
        (model.kind === best.kind &&
          (model.secondsLeft ?? 0) > (best.secondsLeft ?? 0))
      ) {
        best = model
      }
    }
    card.kind = best.kind
    card.tone = channelTone(best.kind)
    card.secondsLeft = best.secondsLeft
    card.streak = best.streak
  }
  return [...byChannel.values()]
}

/** 当前首选（failover 下第一个可用成员；manual 下 available 只对点名成员为真）。 */
export function firstAvailableMember(
  snapshot: LaneHealthSnapshot | undefined
): LaneMemberHealth | null {
  if (!snapshot) return null
  return (
    snapshot.members.find(
      (member) => member.enabled !== false && member.available
    ) ?? null
  )
}

/** 成员展示标签（渠道/上游真名），与后端 `memberLabel` 同形。 */
export function memberLabel(member: {
  channel: string
  upstream_model: string
}): string {
  return `${member.channel}/${member.upstream_model}`
}

/** 车道策略六键（缺省回落内置默认值；与后端 `BuiltinLaneRelayConfig` 一致）。 */
export interface LanePolicy {
  mode: 'failover' | 'manual'
  cooldownSeconds: number
  maxAttempts: number
  affinitySeconds: number
}

export const LANE_POLICY_DEFAULTS = {
  cooldownSeconds: 60,
  maxAttempts: 3,
  affinitySeconds: 0,
} as const

function positiveNumber(raw: number | undefined, fallback: number): number {
  return typeof raw === 'number' && Number.isFinite(raw) && raw >= 0
    ? raw
    : fallback
}

export function resolveLanePolicy(
  mode: string | undefined,
  config: Record<string, number> | null | undefined
): LanePolicy {
  return {
    mode: mode === 'manual' ? 'manual' : 'failover',
    cooldownSeconds: positiveNumber(
      config?.member_cooldown_seconds,
      LANE_POLICY_DEFAULTS.cooldownSeconds
    ),
    maxAttempts: positiveNumber(
      config?.member_max_attempts,
      LANE_POLICY_DEFAULTS.maxAttempts
    ),
    affinitySeconds: positiveNumber(
      config?.member_affinity_seconds,
      LANE_POLICY_DEFAULTS.affinitySeconds
    ),
  }
}

/**
 * 紧凑倒计时：`45s` / `1m20s` / `2h5m`（ui-spec-v2 §实时路由，2026-12-02）。
 *
 * 剩余时长只作为状态短标签的附加信息，不再拼成「· 还剩 N 分 N 秒」的句子；
 * 整分/整时不补零，避免 `1m0s` 这类噪声。
 */
export function formatCountdown(totalSeconds: number): string {
  const safe = Math.max(0, Math.floor(totalSeconds))
  if (safe < 60) return `${safe}s`
  if (safe < 3600) {
    const minutes = Math.floor(safe / 60)
    const seconds = safe % 60
    return seconds > 0 ? `${minutes}m${seconds}s` : `${minutes}m`
  }
  const hours = Math.floor(safe / 3600)
  const minutes = Math.floor((safe % 3600) / 60)
  return minutes > 0 ? `${hours}h${minutes}m` : `${hours}h`
}

/** 实时路由右栏的一行：快照优先；无快照时用车道摘要（组引用不展开）。 */
export interface LiveMemberRow {
  key: string
  channel: string
  upstreamModel: string
  /**
   * 与后端 `attempts[].member` 同源的标签：`channel/所选模型`（memberLabel）。
   * **不是** `channel/上游真名`——配了 `model_mapping` 时两者不同，用真名比对会静默失配。
   */
  label: string
  group?: string
  groupMemberCount?: number
  /**
   * 最近一次被选路选中、开始转发的时间（Unix ms；从未尝试为 null）。
   * 只驱动连线短脉冲，不参与状态判定；合并规则见 `flattenMembers`。
   */
  lastAttemptAtMs: number | null
  state: MemberLiveState
}

/** RFC3339 → Unix ms；无效/缺席返回 null（不把坏时间当成"刚刚服务"）。 */
function attemptAtMs(value: string | null | undefined): number | null {
  if (!value) return null
  const parsed = dayjs(value)
  return parsed.isValid() ? parsed.valueOf() : null
}

export function buildMemberRows(params: {
  lane: PBRLaneSummary
  snapshot?: LaneHealthSnapshot
  now: number
}): LiveMemberRow[] {
  const channelEnabled = new Map<string, boolean>()
  for (const member of params.lane.members) {
    if (!member.group && member.channel) {
      channelEnabled.set(
        `${member.channel}\u0000${member.upstream_model}`,
        member.channel_enabled !== false
      )
    }
  }

  if (params.snapshot) {
    return params.snapshot.members.map((member) => ({
      key: `${member.member}\u0000${member.upstream_model}`,
      channel: member.channel,
      upstreamModel: member.upstream_model,
      // 快照里的 `member` 就是后端 memberLabel（channel/所选模型），直接用。
      label: member.member,
      lastAttemptAtMs: attemptAtMs(member.last_attempt_at),
      state: resolveMemberLiveState(
        memberStateInput(member, {
          laneEnabled: params.lane.enabled,
          channelEnabled: channelEnabled.get(
            `${member.channel}\u0000${member.upstream_model}`
          ),
        }),
        params.now
      ),
    }))
  }

  return params.lane.members.map((member) => {
    if (member.group) {
      return {
        key: `group:${member.group}:${member.priority ?? ''}`,
        channel: member.group,
        upstreamModel: '',
        label: '',
        group: member.group,
        groupMemberCount: member.group_member_count,
        lastAttemptAtMs: null,
        state: {
          kind: 'waiting' as const,
          current: false,
          secondsLeft: null,
          pulse: false,
        },
      }
    }
    return {
      key: `${member.channel}\u0000${member.upstream_model}`,
      channel: member.channel,
      upstreamModel: member.upstream_model,
      label: `${member.channel}/${member.model}`,
      lastAttemptAtMs: null,
      state: {
        kind: 'waiting' as const,
        current: false,
        secondsLeft: null,
        pulse: false,
      },
    }
  })
}
