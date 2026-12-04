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
import dayjs from 'dayjs'
import { describe, expect, it } from 'vitest'

import type { PBRLaneSummary } from '@/features/routes/api'
import type { LaneHealthSnapshot, LaneMemberHealth } from '@/lib/route-events'

import {
  buildMemberRows,
  channelCards,
  channelTone,
  firstAvailableMember,
  flattenMembers,
  formatCountdown,
  isRecentlyAttempted,
  laneMemberRows,
  memberLabel,
  resolveLanePolicy,
  resolveMemberLiveState,
  secondsUntil,
  type LiveMemberRow,
  type MemberLiveKind,
} from '../lib/live-routing'

const NOW = dayjs('2026-11-05T10:00:00Z').valueOf()
const inSeconds = (seconds: number) =>
  dayjs(NOW).add(seconds, 'second').toISOString()

function laneMember(
  overrides: Partial<LaneMemberHealth> = {}
): LaneMemberHealth {
  return {
    member: 'alpha/model',
    channel: 'alpha',
    upstream_model: 'model',
    circuit: 'closed',
    consecutive_failures: 0,
    failure_score: 0,
    rolling_success_rate: 0,
    cooldown_until: null,
    circuit_open_until: null,
    last_error_kind: '',
    current: false,
    probing: false,
    available: true,
    enabled: true,
    ...overrides,
  }
}

function snapshot(
  members: LaneMemberHealth[],
  overrides: Partial<LaneHealthSnapshot> = {}
): LaneHealthSnapshot {
  return {
    lane: 'lane-a',
    current_member: '',
    probe_member: '',
    affinity: null,
    members,
    ...overrides,
  }
}

function lane(overrides: Partial<PBRLaneSummary> = {}): PBRLaneSummary {
  return {
    name: 'lane-a',
    enabled: true,
    mode: 'failover',
    active_member: '',
    orphan_member_count: 0,
    members: [
      {
        channel: 'alpha',
        model: 'model',
        upstream_model: 'model',
        priority: 10,
        enabled: true,
        channel_enabled: true,
      },
      {
        channel: 'beta',
        model: 'model',
        upstream_model: 'model',
        priority: 5,
        enabled: true,
        channel_enabled: true,
      },
    ],
    ...overrides,
  }
}

describe('secondsUntil', () => {
  it('rounds up and ignores expired/invalid values', () => {
    expect(secondsUntil(inSeconds(42), NOW)).toBe(42)
    expect(secondsUntil(inSeconds(1.2), NOW)).toBe(2)
    expect(secondsUntil(inSeconds(-1), NOW)).toBeNull()
    expect(secondsUntil('not-a-date', NOW)).toBeNull()
    expect(secondsUntil(null, NOW)).toBeNull()
  })
})

describe('resolveMemberLiveState', () => {
  it('treats lane/member/channel switches before runtime failures', () => {
    expect(
      resolveMemberLiveState({ laneEnabled: false, available: false }, NOW).kind
    ).toBe('lane-disabled')
    expect(
      resolveMemberLiveState({ enabled: false, available: false }, NOW).kind
    ).toBe('disabled')
    expect(
      resolveMemberLiveState({ channelEnabled: false, available: false }, NOW)
        .kind
    ).toBe('channel-disabled')
  })

  it('distinguishes rate limits from generic cooldowns', () => {
    const rateLimited = resolveMemberLiveState(
      {
        available: true,
        pacedUntil: inSeconds(30),
        lastErrorKind: 'soft_rate_limit',
      },
      NOW
    )
    expect(rateLimited.kind).toBe('rate-limited')
    expect(rateLimited.secondsLeft).toBe(30)

    const cooldown = resolveMemberLiveState(
      { cooldownUntil: inSeconds(60), lastErrorKind: 'soft_transient' },
      NOW
    )
    expect(cooldown.kind).toBe('cooldown')
    expect(cooldown.secondsLeft).toBe(60)
  })

  it('keeps current flag while the member is cooling down', () => {
    const state = resolveMemberLiveState(
      { current: true, cooldownUntil: inSeconds(10) },
      NOW
    )
    expect(state.kind).toBe('cooldown')
    expect(state.current).toBe(true)
  })

  it('prefers circuit-open over cooldown and accepts both half-open spellings', () => {
    const open = resolveMemberLiveState(
      {
        circuit: 'open',
        circuitOpenUntil: inSeconds(120),
        cooldownUntil: inSeconds(5),
      },
      NOW
    )
    expect(open.kind).toBe('circuit-open')
    expect(open.secondsLeft).toBe(120)
    expect(resolveMemberLiveState({ circuit: 'half_open' }, NOW).kind).toBe(
      'half-open'
    )
    expect(resolveMemberLiveState({ circuit: 'half-open' }, NOW).kind).toBe(
      'half-open'
    )
  })

  it('falls through probing, current, ready and unavailable', () => {
    expect(resolveMemberLiveState({ probing: true }, NOW).kind).toBe('probing')
    expect(resolveMemberLiveState({ probing: true }, NOW).pulse).toBe(true)
    expect(
      resolveMemberLiveState({ current: true, available: true }, NOW).kind
    ).toBe('current')
    expect(resolveMemberLiveState({ available: true }, NOW).kind).toBe('ready')
    expect(resolveMemberLiveState({ available: false }, NOW).kind).toBe(
      'unavailable'
    )
    // 当前成员但已不可用：行仍可高亮为当前，文字必须是“不可用”。
    const staleCurrent = resolveMemberLiveState(
      { current: true, available: false },
      NOW
    )
    expect(staleCurrent.kind).toBe('unavailable')
    expect(staleCurrent.current).toBe(true)
  })

  it('surfaces a member that keeps getting rejected as "rejected"', () => {
    // upstream_reject 不计冷却、不写熔断，所以 available 仍为 true。若不单独
    // 标记，界面会显示「就绪」，而真实行为是每次请求都先白打它一次。
    // 文案只陈述连续拒绝次数，不推断配置过错（内容审查/参数不支持也是 400）。
    const state = resolveMemberLiveState(
      {
        available: true,
        lastErrorKind: 'upstream_reject',
        rejectStreak: 3,
      },
      NOW
    )
    expect(state.kind).toBe('rejected')
    expect(state.streak).toBe(3)
  })

  it('keeps cooldown wording when a rejected member is resting', () => {
    const state = resolveMemberLiveState(
      {
        available: false,
        lastErrorKind: 'upstream_reject',
        rejectStreak: 5,
        cooldownUntil: inSeconds(120),
      },
      NOW
    )
    expect(state.kind).toBe('cooldown')
    expect(state.secondsLeft).toBe(120)
  })

  it('does not mark a member rejected without a streak', () => {
    expect(
      resolveMemberLiveState(
        { available: true, lastErrorKind: 'upstream_reject' },
        NOW
      ).kind
    ).toBe('ready')
  })
})

describe('member rows and first available', () => {
  it('uses snapshot order and the channel-enabled map', () => {
    const live = snapshot([
      laneMember({ member: 'alpha/model' }),
      laneMember({
        member: 'beta/model',
        channel: 'beta',
        available: false,
        enabled: false,
      }),
    ])
    const rows = buildMemberRows({ lane: lane(), snapshot: live, now: NOW })
    expect(rows.map((row) => row.channel)).toEqual(['alpha', 'beta'])
    expect(rows[0].state.kind).toBe('ready')
    expect(rows[1].state.kind).toBe('disabled')
    expect(firstAvailableMember(live)?.channel).toBe('alpha')
    expect(memberLabel(live.members[0])).toBe('alpha/model')
  })

  it('member label uses the selected model, not the mapped upstream name', () => {
    // 渠道配了 model_mapping 时 upstream_model != model。归属徽章必须按
    // `channel/所选模型` 比对（与后端 attempts[].member 同源），否则静默失配。
    const live = snapshot([
      laneMember({
        member: 'alpha/alias',
        channel: 'alpha',
        upstream_model: 'real-name',
      }),
    ])
    const rows = buildMemberRows({ lane: lane(), snapshot: live, now: NOW })
    expect(rows[0].label).toBe('alpha/alias')
    expect(rows[0].upstreamModel).toBe('real-name')
  })

  it('member label from summary also uses the selected model', () => {
    const rows = buildMemberRows({
      lane: lane({
        members: [
          {
            channel: 'alpha',
            model: 'alias',
            upstream_model: 'real-name',
            priority: 10,
            enabled: true,
            channel_enabled: true,
          },
        ],
      }),
      now: NOW,
    })
    expect(rows[0].label).toBe('alpha/alias')
  })

  it('renders waiting rows from summary while runtime is cold', () => {
    const rows = buildMemberRows({ lane: lane(), now: NOW })
    expect(rows).toHaveLength(2)
    expect(rows.every((row) => row.state.kind === 'waiting')).toBe(true)
  })

  it('skips disabled members when choosing the first available', () => {
    const live = snapshot([
      laneMember({ enabled: false, available: false }),
      laneMember({ member: 'beta/model', channel: 'beta' }),
    ])
    expect(firstAvailableMember(live)?.channel).toBe('beta')
  })
})

describe('lane policy', () => {
  it('falls back to built-in policy values and normalizes the mode', () => {
    expect(resolveLanePolicy(undefined, null)).toEqual({
      mode: 'failover',
      cooldownSeconds: 60,
      maxAttempts: 3,
      affinitySeconds: 0,
    })
    expect(
      resolveLanePolicy('manual', {
        member_cooldown_seconds: 90,
        member_max_attempts: 3,
        member_affinity_seconds: 30,
      })
    ).toEqual({
      mode: 'manual',
      cooldownSeconds: 90,
      maxAttempts: 3,
      affinitySeconds: 30,
    })
  })

  it('formats countdowns compactly', () => {
    expect(formatCountdown(45)).toBe('45s')
    expect(formatCountdown(80)).toBe('1m20s')
    expect(formatCountdown(7500)).toBe('2h5m')
  })
})

describe('flat member list', () => {
  const alpha = lane().members[0]
  const beta = lane().members[1]

  it('lists every member once in first-appearance order', () => {
    const lanes = [
      lane({ name: 'a' }),
      lane({ name: 'b', members: [beta, alpha] }),
    ]
    const byLane = laneMemberRows({ lanes, snapshots: new Map(), now: NOW })
    expect(byLane.map((item) => item.lane)).toEqual(['a', 'b'])
    // 车道顺序各自保留：b 的链是 beta→alpha。
    expect(byLane[1].rows.map((row) => row.label)).toEqual([
      'beta/model',
      'alpha/model',
    ])

    const flat = flattenMembers(byLane)
    // 每个成员只出现一次，顺序取首次出现的车道（a）。
    expect(flat.map((row) => row.label)).toEqual(['alpha/model', 'beta/model'])
  })

  it('keeps the latest last_attempt_at when a member appears in several lanes', () => {
    const row = (
      lastAttemptAtMs: number | null,
      current = false
    ): LiveMemberRow => ({
      key: 'alpha\u0000model',
      channel: 'alpha',
      upstreamModel: 'model',
      label: 'alpha/model',
      lastAttemptAtMs,
      state: {
        kind: current ? 'current' : 'ready',
        current,
        secondsLeft: null,
        pulse: false,
      },
    })
    const flat = flattenMembers([
      { lane: 'a', rows: [row(1000)] },
      { lane: 'b', rows: [row(5000)] },
    ])
    expect(flat).toHaveLength(1)
    // 运行态按渠道共享：脉冲应由最近一次真实尝试触发，不能被先出现的车道盖掉。
    expect(flat[0].lastAttemptAtMs).toBe(5000)
  })

  it('pulses only inside the 2s window and never for future timestamps', () => {
    expect(isRecentlyAttempted(null, NOW)).toBe(false)
    expect(isRecentlyAttempted(NOW - 1999, NOW)).toBe(true)
    expect(isRecentlyAttempted(NOW - 2000, NOW)).toBe(true)
    expect(isRecentlyAttempted(NOW - 2001, NOW)).toBe(false)
    // 时钟漂移导致 last_attempt_at 在未来时不能变成永久脉冲。
    expect(isRecentlyAttempted(NOW + 1000, NOW)).toBe(false)
  })

  it('marks a member current when any lane is serving it', () => {
    const lanes = [
      lane({ name: 'a' }),
      lane({
        name: 'b',
        members: [
          {
            channel: 'gamma',
            model: 'model',
            upstream_model: 'model',
            priority: 10,
            enabled: true,
            channel_enabled: true,
          },
        ],
      }),
    ]
    const snapshot = (
      laneName: string,
      member: string
    ): LaneHealthSnapshot => ({
      lane: laneName,
      source: 'explicit',
      mode: 'failover',
      current_member: member,
      probe_member: '',
      affinity: null,
      members: [
        laneMember({ member, channel: member.split('/')[0], current: true }),
      ],
    })
    const snapshots = new Map<string, LaneHealthSnapshot>([
      ['a', snapshot('a', 'alpha/model')],
      ['b', snapshot('b', 'gamma/model')],
    ])
    const byLane = laneMemberRows({ lanes, snapshots, now: NOW })
    const flat = flattenMembers(byLane)
    const alphaRow = flat.find((row) => row.label === 'alpha/model')
    const gammaRow = flat.find((row) => row.label === 'gamma/model')
    // 不做车道切换：两条车道各自的当前成员都保留「当前」结论。
    expect(gammaRow?.state.current).toBe(true)
    expect(alphaRow?.state.current).toBe(true)
    expect(alphaRow?.state.kind).toBe('current')
  })
})

describe('channel cards', () => {
  const row = (
    channel: string,
    model: string,
    kind: MemberLiveKind,
    overrides: Partial<LiveMemberRow> = {}
  ): LiveMemberRow => ({
    key: `${channel}\u0000${model}`,
    channel,
    upstreamModel: model,
    label: `${channel}/${model}`,
    lastAttemptAtMs: null,
    state: {
      kind,
      current: kind === 'current',
      secondsLeft: null,
      pulse: false,
    },
    ...overrides,
  })

  it('dedupes by channel and keeps the most usable state', () => {
    const cards = channelCards([
      row('alpha', 'm1', 'cooldown', {
        state: {
          kind: 'cooldown',
          current: false,
          secondsLeft: 30,
          pulse: false,
        },
      }),
      row('alpha', 'm2', 'ready'),
      row('beta', 'm1', 'circuit-open'),
      row('beta', 'm2', 'disabled'),
    ])
    expect(cards.map((card) => card.channel)).toEqual(['alpha', 'beta'])
    // 卡内按模型列出各自状态：alpha 的 m1 冷却、m2 就绪。
    expect(cards[0].models.map((model) => model.model)).toEqual(['m1', 'm2'])
    expect(cards[0].models.map((model) => model.kind)).toEqual([
      'cooldown',
      'ready',
    ])
    expect(cards[0].kind).toBe('ready')
    expect(cards[0].tone).toBe('ready')
    // 同渠道全部不可用时取较轻的阻塞态：熔断优先于人工停用。
    expect(cards[1].kind).toBe('circuit-open')
    expect(cards[1].tone).toBe('fault')
  })

  it('keeps the latest attempt and the longest countdown across models', () => {
    const cards = channelCards([
      row('alpha', 'm1', 'cooldown', {
        lastAttemptAtMs: 1000,
        state: {
          kind: 'cooldown',
          current: false,
          secondsLeft: 10,
          pulse: false,
        },
      }),
      row('alpha', 'm2', 'cooldown', {
        lastAttemptAtMs: 5000,
        state: {
          kind: 'cooldown',
          current: false,
          secondsLeft: 40,
          pulse: false,
        },
      }),
    ])
    expect(cards).toHaveLength(1)
    expect(cards[0].lastAttemptAtMs).toBe(5000)
    expect(cards[0].secondsLeft).toBe(40)
  })

  it('merges the same model referenced by several lanes and keeps current', () => {
    const cards = channelCards([
      row('alpha', 'm1', 'cooldown', {
        state: {
          kind: 'cooldown',
          current: false,
          secondsLeft: 30,
          pulse: false,
        },
      }),
      row('alpha', 'm1', 'current', {
        state: {
          kind: 'current',
          current: true,
          secondsLeft: null,
          pulse: false,
        },
      }),
    ])
    expect(cards).toHaveLength(1)
    expect(cards[0].models).toHaveLength(1)
    expect(cards[0].models[0].kind).toBe('current')
    expect(cards[0].models[0].current).toBe(true)
    expect(cards[0].kind).toBe('current')
    expect(cards[0].tone).toBe('serving')
  })

  it('ignores member-group rows and maps every runtime kind to a card tone', () => {
    expect(
      channelCards([row('group-a', '', 'waiting', { group: 'group-a' })])
    ).toEqual([])
    expect(channelTone('current')).toBe('serving')
    expect(channelTone('ready')).toBe('ready')
    expect(channelTone('cooldown')).toBe('warning')
    expect(channelTone('rate-limited')).toBe('warning')
    expect(channelTone('rejected')).toBe('warning')
    expect(channelTone('probing')).toBe('warning')
    expect(channelTone('half-open')).toBe('warning')
    expect(channelTone('circuit-open')).toBe('fault')
    expect(channelTone('unavailable')).toBe('fault')
    expect(channelTone('disabled')).toBe('off')
    expect(channelTone('channel-disabled')).toBe('off')
    expect(channelTone('lane-disabled')).toBe('off')
    expect(channelTone('waiting')).toBe('unknown')
  })
})
