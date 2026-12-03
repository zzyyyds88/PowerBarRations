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

所有车道各一行：车道名、模式、本车道当前成员、窗口统计，以及一个「立即探活」
图标按钮（恢复动作放在观察页，2026-12-02 裁决）。页面不提供车道切换——所有
车道的使用路径始终同屏显示，顺序由网关到成员的连线表达。
*/
import { Zap } from 'lucide-react'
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
  statsByLane: Map<string, LaneWindowStats>
  speedByChannel: ReadonlyMap<string, ChannelSpeedItem>
  accents: Map<string, string>
  /** 正在探活的车道（按钮转圈，避免重复点）。 */
  probingLane?: string
  onProbe: (lane: string) => void
  /** 连线测量锚点：每条车道行的 DOM 元素。 */
  registerRef: (lane: string, el: HTMLDivElement | null) => void
}

export function LiveRoutingLanes(props: LiveRoutingLanesProps) {
  const { t } = useTranslation()
  const rowsOf = new Map(props.byLane.map((item) => [item.lane, item.rows]))

  return (
    <div className='flex flex-col gap-1.5' aria-label={t('Lanes')}>
      {props.lanes.map((lane) => {
        const rows = rowsOf.get(lane.name) ?? []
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
        let memberSummary: React.ReactNode = `${rows.length} ${t(
          rows.length === 1 ? 'Member' : 'Members'
        )}`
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
        const probing = props.probingLane === lane.name
        return (
          <div
            key={lane.name}
            ref={(el) => props.registerRef(lane.name, el)}
            data-lane-row={lane.name}
            className='border-border/50 bg-card/40 rounded-lg border px-2.5 py-2'
          >
            <div className='flex min-w-0 items-center gap-2'>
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
              <button
                type='button'
                aria-label={t('Probe now')}
                title={t(
                  'Probe every member; a successful probe clears its cooldown and circuit.'
                )}
                disabled={probing}
                onClick={() => props.onProbe(lane.name)}
                className='text-muted-foreground hover:text-foreground focus-visible:ring-ring shrink-0 rounded p-0.5 transition-colors focus-visible:ring-1 focus-visible:outline-none'
              >
                <Zap
                  aria-hidden='true'
                  className={cn('size-3.5', probing && 'animate-pulse')}
                />
              </button>
            </div>
            <div className='mt-1 flex min-w-0 items-center gap-2 text-[11px]'>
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
            </div>
          </div>
        )
      })}
    </div>
  )
}
