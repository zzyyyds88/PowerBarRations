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
车道平铺区（2026-12-03 magpie 同构 map 的左列）。

每条车道一行，只放车道自身的信息（名称、模式、本车道当前成员、窗口统计）。
成员顺序不在这里重复——它由网关到成员卡的连线表达（同序车道合并成线束），
这样车道和渠道各自只出现一次，顺序差异仍然看得见。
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
} from '../lib/live-routing'

function memberChipLabel(row: LiveMemberRow): string {
  return row.group ?? row.label ?? ''
}

export interface LiveRoutingLanesProps {
  lanes: PBRLaneSummary[]
  /** 每条车道按选路顺序解析好的成员行（用于当前成员与车道速度）。 */
  byLane: LaneMemberRows[]
  selectedLane: string
  statsByLane: Map<string, LaneWindowStats>
  speedByChannel: ReadonlyMap<string, ChannelSpeedItem>
  accents: Map<string, string>
  onSelect: (lane: string) => void
  /** 连线测量锚点：每条车道行的 DOM 元素。 */
  registerRef: (lane: string, el: HTMLButtonElement | null) => void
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
        const current = rows.find((row) => row.state.current)
        // 车道速度 = 本车道涉及渠道的 30s 输出速度合计（组没有单一渠道，跳过）。
        const channels = [
          ...new Set(
            rows.filter((row) => !row.group).map((row) => row.channel)
          ),
        ]
        const laneSpeed = sumChannelSpeed(channels, props.speedByChannel)
        // 没有 current 标记时退回成员数，不写一句被截断的「暂无可用成员」。
        let memberSummary: React.ReactNode = `${rows.length} ${t('Members')}`
        if (rows.length === 0) {
          memberSummary = t('No members in this lane')
        } else if (current) {
          memberSummary = (
            <>
              {t('Current member')}:{' '}
              <span className='text-foreground font-mono'>
                {memberChipLabel(current)}
              </span>
            </>
          )
        }
        return (
          <button
            key={lane.name}
            type='button'
            ref={(el) => props.registerRef(lane.name, el)}
            data-lane-row={lane.name}
            data-lane-selected={selected || undefined}
            aria-pressed={selected}
            onClick={() => props.onSelect(lane.name)}
            className={cn(
              'w-full rounded-lg border px-2.5 py-2 text-left transition-colors',
              selected
                ? 'border-primary/40 bg-primary/[0.04]'
                : 'border-border/50 hover:bg-muted/30'
            )}
          >
            <span className='flex min-w-0 items-center gap-2'>
              <span
                aria-hidden='true'
                className='size-2 shrink-0 rounded-full'
                style={{ backgroundColor: props.accents.get(lane.name) }}
              />
              <span
                className={cn(
                  'min-w-0 flex-1 truncate text-sm font-medium',
                  lane.enabled === false &&
                    'text-muted-foreground line-through decoration-1'
                )}
              >
                {lane.name}
              </span>
              {lane.mode === 'manual' && (
                <span className='border-border text-muted-foreground shrink-0 rounded border px-1 py-0.5 text-[10px]'>
                  {t('Manual')}
                </span>
              )}
            </span>
            <span className='mt-1 flex min-w-0 items-center gap-2 text-[11px]'>
              <span className='text-muted-foreground min-w-0 flex-1 truncate'>
                {memberSummary}
              </span>
              <span className='text-muted-foreground shrink-0 tabular-nums'>
                {stats?.requests ?? 0} {t('Requests')}
                <span aria-hidden='true' className='text-muted-foreground/40'>
                  {' · '}
                </span>
                {formatSuccessRate(stats?.successRate ?? null)}
                {laneSpeed > 0 && (
                  <>
                    <span
                      aria-hidden='true'
                      className='text-muted-foreground/40'
                    >
                      {' · '}
                    </span>
                    <span title={t('Output speed')}>
                      {formatTokenRate(laneSpeed)}
                    </span>
                  </>
                )}
              </span>
            </span>
          </button>
        )
      })}
    </div>
  )
}
