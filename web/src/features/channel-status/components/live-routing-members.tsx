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
import { Check, CircleSlash2 } from 'lucide-react'
import { useTranslation } from 'react-i18next'

import type { ChannelSpeedItem } from '@/features/channel-speed/api'
import { formatTokenRate } from '@/lib/format'
import { cn } from '@/lib/utils'

import {
  formatCountdown,
  MEMBER_ROW_GAP,
  MEMBER_ROW_HEIGHT,
  type LiveMemberRow,
  type MemberLiveKind,
} from '../lib/live-routing'
import { ChannelAvatar } from './channel-avatar'

function statusTone(kind: MemberLiveKind): string {
  switch (kind) {
    case 'rate-limited':
    case 'circuit-open':
    case 'unavailable':
      return 'text-[var(--tone-destructive-text)]'
    case 'cooldown':
    case 'half-open':
    case 'rejected':
      return 'text-[var(--tone-warning-text)]'
    case 'probing':
      return 'text-[var(--tone-info-text)]'
    case 'current':
      return 'text-foreground font-medium'
    case 'waiting':
      return 'text-muted-foreground/70'
    default:
      return 'text-muted-foreground'
  }
}

/** 成员卡外观：回答该请求 > 当前成员 > 普通；停用成员整体降透明度。 */
function memberCardClass(state: {
  answered: boolean
  current: boolean
  muted: boolean
}): string {
  if (state.answered) {
    return cn(
      'border-success/50 bg-success/5 shadow-sm',
      state.muted && 'opacity-65'
    )
  }
  if (state.current) {
    return cn(
      'border-foreground/25 bg-card shadow-sm ring-1 ring-foreground/10',
      state.muted && 'opacity-65'
    )
  }
  return cn(
    'border-border/60 bg-card/60 hover:border-foreground/15 hover:bg-card',
    state.muted && 'opacity-65'
  )
}

export interface MemberRowsProps {
  rows: LiveMemberRow[]
  /** 当前车道强调色（用于当前成员描边）。 */
  accent: string
  /** 连线测量锚点：每张成员卡的 DOM 元素。 */
  registerRef: (key: string, el: HTMLDivElement | null) => void
  /**
   * 选中请求的归属（`channel/upstream_model` 形态，与 attempts[].member 同源）：
   * - `answered`：真正回答了这个请求的成员；
   * - `bypassed`：这次请求里被尝试过但没成的成员（失败/冷却/熔断/跳过）。
   *
   * 都为空时只按运行态渲染——不在没有请求可讲时伪造归属。
   */
  answeredMember?: string
  bypassedMembers?: string[]
  /** 渠道名 → 30s 实时速度；成员组没有单一渠道，速度按 `—` 处理。 */
  speedByChannel: ReadonlyMap<string, ChannelSpeedItem>
}

/**
 * 实时路由右栏：成员竖排（magpie 的 accounts 列，2026-12-03）。
 *
 * 每个成员（渠道×模型）只出现一次，共享运行态；成员到网关的连线由
 * `RoutingConnectors` 画，同序车道合并成一条线束。竖排是为了让连线从网关
 * 右侧扇出时互不穿卡。切换车道不重排成员、不改高度。
 *
 * 状态文案与颜色只表达运行态事实：`available=false` 不等于故障，所以
 * 「冷却」「熔断」「探活」「人工停用」「渠道停用」必须分开写，不能合并成
 * 一个“异常”。倒计时由上游注入的 now 驱动（见 useLaneRuntime.nowMs）。
 */
export function MemberRows(props: MemberRowsProps) {
  const { t } = useTranslation()

  /**
   * 短标签 + 独立时长（2026-12-02）：不再拼「熔断 · 还剩 8 分 32 秒」，
   * 时长只在冷却/限流/熔断三态出现，并由 `formatCountdown` 压成 `1m20s`。
   */
  const statusLabel = (row: LiveMemberRow): string => {
    const state = row.state
    switch (state.kind) {
      case 'lane-disabled':
        return t('Lane disabled')
      case 'disabled':
        return t('Manually disabled')
      case 'channel-disabled':
        return t('Channel disabled')
      case 'circuit-open':
        return t('Circuit open')
      case 'rate-limited':
        return t('Rate limited')
      case 'cooldown':
        return t('Cooldown')
      case 'probing':
        return t('Probing')
      case 'half-open':
        return t('Half-open')
      case 'rejected':
        return t('Upstream rejected · {{count}} in a row', {
          count: state.streak ?? 0,
        })
      case 'current':
        return t('Current member')
      case 'ready':
        return t('Ready')
      case 'waiting':
        return t('Waiting for runtime data')
      default:
        return t('Unavailable')
    }
  }

  const statusCountdown = (row: LiveMemberRow): number | null => {
    const kind = row.state.kind
    if (
      kind !== 'cooldown' &&
      kind !== 'rate-limited' &&
      kind !== 'circuit-open'
    ) {
      return null
    }
    return row.state.secondsLeft
  }

  if (props.rows.length === 0) {
    return (
      <p className='text-muted-foreground rounded-lg border border-dashed px-3 py-6 text-center text-xs'>
        {t('No members in this lane')}
      </p>
    )
  }

  return (
    // 成员竖排（lg 单列）供连线扇出；窄屏 2 列省高度。
    <div
      className='grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-1'
      style={{ gap: MEMBER_ROW_GAP }}
      role='list'
    >
      {props.rows.map((row, index) => {
        const current = row.state.current
        const muted =
          row.state.kind === 'disabled' ||
          row.state.kind === 'channel-disabled' ||
          row.state.kind === 'lane-disabled'
        // 归属标记与后端 `attempts[].member` 同源（`channel/所选模型`）；
        // 成员组没有单一所选模型，不参与判定（避免把整组错标成"回答了"）。
        const answered = row.label !== '' && row.label === props.answeredMember
        const bypassed =
          !answered &&
          row.label !== '' &&
          (props.bypassedMembers ?? []).includes(row.label)
        const countdown = statusCountdown(row)
        // 成员组没有单一渠道，无法对应 `/api/channel-speed` 的条目。
        const speed = row.group
          ? 0
          : (props.speedByChannel.get(row.channel)?.output_tokens_per_second ??
            0)
        return (
          <div
            key={row.key}
            role='listitem'
            ref={(el) => props.registerRef(row.key, el)}
            data-current={current || undefined}
            data-answered={answered || undefined}
            data-bypassed={bypassed || undefined}
            data-member={row.label || undefined}
            // 稳定钩子：该成员的 30s 输出速度（验收脚本据此断言速度已内联；组行为空）。
            data-member-speed={row.group ? '' : formatTokenRate(speed)}
            style={{ minHeight: MEMBER_ROW_HEIGHT }}
            className={cn(
              'flex flex-col justify-center rounded-lg border px-2.5 py-2 transition-colors',
              memberCardClass({ answered, current, muted })
            )}
          >
            <div className='flex min-w-0 items-center gap-2'>
              <span
                aria-hidden='true'
                className='border-border/70 text-muted-foreground flex size-5 shrink-0 items-center justify-center rounded-full border text-[10px] tabular-nums'
                style={
                  current
                    ? { borderColor: props.accent, color: props.accent }
                    : undefined
                }
              >
                {index + 1}
              </span>
              <ChannelAvatar name={row.channel} />
              <span className='min-w-0 flex-1'>
                <span className='flex min-w-0 items-center gap-1'>
                  <span className='truncate text-sm font-medium'>
                    {row.channel}
                  </span>
                  {/*
                   * 归属徽章收成图标（横排卡只有 ~300px，长文案会把状态挤出卡片）；
                   * 文案保留在 aria-label/title，读屏与悬浮都能拿到。
                   */}
                  {answered && (
                    <Check
                      role='img'
                      aria-label={t('Answered this request')}
                      className='size-3 shrink-0 text-[var(--tone-success-text)]'
                    />
                  )}
                  {bypassed && (
                    <CircleSlash2
                      role='img'
                      aria-label={t('Bypassed')}
                      className='text-muted-foreground size-3 shrink-0'
                    />
                  )}
                </span>
                <span
                  className='text-muted-foreground block truncate font-mono text-[10px]'
                  title={row.upstreamModel}
                >
                  {row.group
                    ? `${t('Member group')} · ${row.groupMemberCount ?? 0} ${t('Members')}`
                    : row.upstreamModel || '-'}
                </span>
              </span>
              <span className='flex shrink-0 flex-col items-end gap-0.5 text-[11px]'>
                <span
                  className={cn(
                    'text-right whitespace-nowrap',
                    statusTone(row.state.kind)
                  )}
                  title={
                    row.state.kind === 'rejected'
                      ? t(
                          'Upstream rejected the request (not a channel fault).'
                        )
                      : undefined
                  }
                >
                  {statusLabel(row)}
                  {countdown !== null && (
                    <span className='ml-1 tabular-nums'>
                      {formatCountdown(countdown)}
                    </span>
                  )}
                </span>
                {speed > 0 && (
                  <span
                    className='text-muted-foreground text-[10px] tabular-nums'
                    title={t('Output speed')}
                  >
                    {formatTokenRate(speed)}
                  </span>
                )}
              </span>
            </div>
          </div>
        )
      })}
    </div>
  )
}
