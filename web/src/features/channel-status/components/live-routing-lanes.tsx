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
车道平铺区（2026-12-02 magpie 同构重做）。

每条车道一行：车道名 + 模式 + 按选路顺序排列的成员 chip + 本车道窗口统计。
顺序属于车道（不同车道可以给同一成员不同的名次），状态属于成员卡片区；
这里只画 chip 的状态点，详细运行态在下方成员卡里各出现一次。
*/
import { useTranslation } from 'react-i18next'

import type { ChannelSpeedItem } from '@/features/channel-speed/api'
import { formatSuccessRate } from '@/features/channels/lib/channel-status-display'
import type { PBRLaneSummary } from '@/features/routes/api'
import { formatTokenRate } from '@/lib/format'
import { cn } from '@/lib/utils'

import {
  sumChannelSpeed,
  type LaneMemberRows,
  type LaneWindowStats,
  type LiveMemberRow,
  type MemberLiveKind,
} from '../lib/live-routing'

/** chip 状态点：只表达运行态大类，详细文案留给成员卡。 */
function chipDotClass(kind: MemberLiveKind): string {
  switch (kind) {
    case 'circuit-open':
    case 'unavailable':
      return 'bg-destructive'
    case 'cooldown':
    case 'rate-limited':
    case 'half-open':
    case 'probing':
    case 'rejected':
      return 'bg-warning'
    case 'disabled':
    case 'channel-disabled':
    case 'lane-disabled':
    case 'waiting':
      return 'bg-muted-foreground/40'
    default:
      return 'bg-success'
  }
}

function memberChipLabel(row: LiveMemberRow): string {
  return row.group ?? row.label ?? ''
}

export interface LiveRoutingLanesProps {
  lanes: PBRLaneSummary[]
  /** 每条车道按选路顺序解析好的成员行。 */
  byLane: LaneMemberRows[]
  selectedLane: string
  statsByLane: Map<string, LaneWindowStats>
  speedByChannel: ReadonlyMap<string, ChannelSpeedItem>
  accents: Map<string, string>
  onSelect: (lane: string) => void
}

export function LiveRoutingLanes(props: LiveRoutingLanesProps) {
  const { t } = useTranslation()
  const rowsOf = new Map(props.byLane.map((item) => [item.lane, item.rows]))

  return (
    <div className='flex flex-col gap-1.5' aria-label={t('Lanes')}>
      {props.lanes.map((lane) => {
        const rows = rowsOf.get(lane.name) ?? []
        const selected = lane.name === props.selectedLane
        const stats = props.statsByLane.get(lane.name)
        // 车道速度 = 本车道涉及渠道的 30s 输出速度合计（组没有单一渠道，跳过）。
        const channels = [
          ...new Set(
            rows.filter((row) => !row.group).map((row) => row.channel)
          ),
        ]
        const laneSpeed = sumChannelSpeed(channels, props.speedByChannel)
        return (
          <button
            key={lane.name}
            type='button'
            data-lane-row={lane.name}
            data-lane-selected={selected || undefined}
            aria-pressed={selected}
            onClick={() => props.onSelect(lane.name)}
            className={cn(
              'flex w-full flex-wrap items-center gap-x-2 gap-y-1 rounded-lg border px-2.5 py-1.5 text-left transition-colors',
              selected
                ? 'border-primary/40 bg-primary/[0.04]'
                : 'border-border/50 hover:bg-muted/30'
            )}
          >
            <span
              aria-hidden='true'
              className='size-2 shrink-0 rounded-full'
              style={{
                backgroundColor: props.accents.get(lane.name),
              }}
            />
            <span
              className={cn(
                'text-sm font-medium',
                lane.enabled === false &&
                  'text-muted-foreground line-through decoration-1'
              )}
            >
              {lane.name}
            </span>
            {lane.mode === 'manual' && (
              <span className='border-border text-muted-foreground rounded border px-1 py-0.5 text-[10px]'>
                {t('Manual')}
              </span>
            )}

            <span className='flex min-w-0 flex-wrap items-center gap-1'>
              {rows.length === 0 && (
                <span className='text-muted-foreground text-[11px]'>
                  {t('No members in this lane')}
                </span>
              )}
              {rows.map((row, index) => {
                const label = memberChipLabel(row)
                return (
                  <span
                    key={row.key}
                    data-lane-member={label || undefined}
                    data-lane-order={index + 1}
                    title={label}
                    className='border-border/60 bg-muted/20 inline-flex max-w-[14rem] min-w-0 items-center gap-1 rounded-md border px-1.5 py-0.5 text-[11px]'
                  >
                    <span className='text-muted-foreground shrink-0 tabular-nums'>
                      {index + 1}
                    </span>
                    <span
                      aria-hidden='true'
                      className={cn(
                        'size-1.5 shrink-0 rounded-full',
                        chipDotClass(row.state.kind)
                      )}
                    />
                    <span
                      className={cn(
                        'truncate font-mono',
                        row.state.current && 'font-semibold'
                      )}
                    >
                      {label || '—'}
                    </span>
                  </span>
                )
              })}
            </span>

            <span className='text-muted-foreground ml-auto flex shrink-0 items-center gap-2 text-[11px] tabular-nums'>
              <span>
                {stats?.requests ?? 0} {t('Requests')}
              </span>
              <span aria-hidden='true' className='text-muted-foreground/40'>
                ·
              </span>
              <span>{formatSuccessRate(stats?.successRate ?? null)}</span>
              {laneSpeed > 0 && (
                <>
                  <span aria-hidden='true' className='text-muted-foreground/40'>
                    ·
                  </span>
                  <span title={t('Output speed')}>
                    {formatTokenRate(laneSpeed)}
                  </span>
                </>
              )}
            </span>
          </button>
        )
      })}
    </div>
  )
}
