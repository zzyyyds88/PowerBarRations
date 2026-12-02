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
import { useTranslation } from 'react-i18next'

import { cn } from '@/lib/utils'

import {
  remainingParts,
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
  /** 当前车道强调色（用于选中排位与当前成员描边）。 */
  accent: string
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
}

/**
 * 实时路由右栏：按路由顺序列出成员，右侧是运行态结论。
 *
 * 状态文案与颜色只表达运行态事实：`available=false` 不等于故障，所以
 * 「冷却」「熔断」「探活」「人工停用」「渠道停用」必须分开写，不能合并成
 * 一个“异常”。倒计时由上游注入的 now 驱动（见 useLaneRuntime.nowMs）。
 */
export function MemberRows(props: MemberRowsProps) {
  const { t } = useTranslation()

  const remaining = (seconds: number): string => {
    const parts = remainingParts(seconds)
    if (parts.hours > 0) {
      return t('{{hours}}h {{minutes}}m', {
        hours: parts.hours,
        minutes: parts.minutes,
      })
    }
    if (parts.minutes > 0) {
      return t('{{minutes}}m {{seconds}}s', {
        minutes: parts.minutes,
        seconds: parts.seconds,
      })
    }
    return t('{{value}}s', { value: parts.seconds })
  }

  const statusText = (row: LiveMemberRow): string => {
    const state = row.state
    const time = state.secondsLeft !== null ? remaining(state.secondsLeft) : ''
    switch (state.kind) {
      case 'lane-disabled':
        return t('Lane disabled')
      case 'disabled':
        return t('Manually disabled')
      case 'channel-disabled':
        return t('Channel disabled')
      case 'circuit-open':
        return state.secondsLeft !== null
          ? t('Circuit open · {{time}} left', { time })
          : t('Circuit open')
      case 'rate-limited':
        return t('Rate limited · {{time}} left', { time })
      case 'cooldown':
        return t('Cooling down · {{time}} left', { time })
      case 'probing':
        return t('Probing…')
      case 'half-open':
        return t('Half-open · waiting for recovery')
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

  if (props.rows.length === 0) {
    return (
      <p className='text-muted-foreground rounded-lg border border-dashed px-3 py-6 text-center text-xs'>
        {t('No members in this lane')}
      </p>
    )
  }

  return (
    <div className='flex flex-col gap-2' role='list'>
      {props.rows.map((row, index) => {
        const current = row.state.current
        const muted =
          row.state.kind === 'disabled' ||
          row.state.kind === 'channel-disabled' ||
          row.state.kind === 'lane-disabled'
        // attempts[].member 是 `channel/upstream_model`；成员组没有单一上游模型，
        // 不参与归属判定（避免把整组错标成"回答了"）。
        const memberLabel =
          row.group || !row.channel ? '' : `${row.channel}/${row.upstreamModel}`
        const answered =
          memberLabel !== '' && memberLabel === props.answeredMember
        const bypassed =
          !answered &&
          memberLabel !== '' &&
          (props.bypassedMembers ?? []).includes(memberLabel)
        return (
          <div
            key={row.key}
            role='listitem'
            ref={(el) => props.registerRef(row.key, el)}
            data-current={current || undefined}
            data-answered={answered || undefined}
            data-bypassed={bypassed || undefined}
            className={cn(
              'rounded-lg border px-3 py-2.5 transition-colors',
              memberCardClass({ answered, current, muted })
            )}
          >
            <div className='flex min-w-0 items-center gap-2.5'>
              <span
                aria-hidden='true'
                className='border-border/70 text-muted-foreground flex size-6 shrink-0 items-center justify-center rounded-full border text-[11px] tabular-nums'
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
                <span className='block truncate text-sm font-medium'>
                  {row.channel}
                </span>
                <span
                  className='text-muted-foreground block truncate font-mono text-[11px]'
                  title={row.upstreamModel}
                >
                  {row.group
                    ? `${t('Member group')} · ${row.groupMemberCount ?? 0} ${t('Members')}`
                    : row.upstreamModel || '-'}
                </span>
              </span>
              <span className='flex shrink-0 flex-col items-end gap-1'>
                <span
                  className={cn(
                    'text-right text-xs whitespace-nowrap',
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
                  {statusText(row)}
                </span>
                {answered && (
                  <span className='border-success/40 bg-success/15 rounded-full border px-1.5 py-0.5 text-[10px] font-medium text-[var(--tone-success-text)]'>
                    {t('Answered this request')}
                  </span>
                )}
                {bypassed && (
                  <span className='border-border/70 text-muted-foreground rounded-full border px-1.5 py-0.5 text-[10px]'>
                    {t('Bypassed')}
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
