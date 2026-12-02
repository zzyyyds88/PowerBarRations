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
import { ChevronRight } from 'lucide-react'
import { useTranslation } from 'react-i18next'

import type { ChannelSpeedItem } from '@/features/channel-speed/api'
import type { PBRLaneSummary } from '@/features/routes/api'
import { formatTokenRate } from '@/lib/format'
import type { LaneHealthSnapshot } from '@/lib/route-events'
import { cn } from '@/lib/utils'

import {
  laneAvailability,
  laneChannelNames,
  sumChannelSpeed,
} from '../lib/live-routing'

/** 可用/总数文本的颜色：只在「有不可用成员」时才上色，健康车道保持中性。 */
function availabilityTone(
  health: ReturnType<typeof laneAvailability>['health']
): string {
  if (health === 'unavailable') return 'text-[var(--tone-destructive-text)]'
  if (health === 'degraded') return 'text-[var(--tone-warning-text)]'
  return 'text-muted-foreground'
}

export interface LaneRailProps {
  lanes: PBRLaneSummary[]
  selectedLane: string
  snapshots: ReadonlyMap<string, LaneHealthSnapshot>
  /** 车道名 → SVG/圆点强调色（按车道稳定分配）。 */
  accents: ReadonlyMap<string, string>
  /** 渠道名 → 30s 实时速度；车道行展示本车道成员渠道的合计。 */
  speedByChannel: ReadonlyMap<string, ChannelSpeedItem>
  onSelect: (lane: string) => void
  /** 连线锚点注册（父组件持有 ref Map）。 */
  registerRef: (lane: string, el: HTMLButtonElement | null) => void
}

/**
 * 实时路由左栏：一条车道一行，展示运行态可用成员数与模式。
 *
 * 2026-12-02 压缩为**单行**：强调色圆点（与连线同色）+ 车道名 + `可用/总数`。
 * 原来每张卡三行（名字、可用数、进度条），5 条车道就吃掉近 400px；信息量与
 * 单行等价，可用数按健康状态着色，进度条不再重复表达同一件事。
 * 移动端横向滚动（每张卡固定宽度），桌面端纵向排列；选中态用强调色左边条，
 * 与中间的连线颜色一致，用户不需要读图例就知道线属于哪条车道。
 */
export function LaneRail(props: LaneRailProps) {
  const { t } = useTranslation()

  return (
    <div
      className='flex gap-2 overflow-x-auto pb-1 lg:flex-col lg:overflow-visible lg:pb-0'
      role='list'
      aria-label={t('Lanes')}
    >
      {props.lanes.map((lane) => {
        const selected = lane.name === props.selectedLane
        const accent = props.accents.get(lane.name) ?? 'var(--chart-1)'
        const availability = laneAvailability(
          lane,
          props.snapshots.get(lane.name)
        )
        const off = lane.enabled === false
        const mode = lane.mode === 'manual' ? t('Manual') : t('Failover')
        const laneSpeed = sumChannelSpeed(
          laneChannelNames(lane, props.snapshots.get(lane.name)),
          props.speedByChannel
        )

        return (
          <div
            key={lane.name}
            role='listitem'
            className='w-[196px] shrink-0 lg:w-auto'
          >
            <button
              ref={(el) => props.registerRef(lane.name, el)}
              type='button'
              aria-pressed={selected}
              aria-label={`${lane.name} · ${mode} · ${availability.available}/${availability.total} ${t('Available')}`}
              title={off ? `${lane.name} · ${t('Lane disabled')}` : lane.name}
              onClick={() => props.onSelect(lane.name)}
              className={cn(
                'group flex w-full items-center gap-2 rounded-lg border px-2.5 py-1.5 text-left transition-colors',
                selected
                  ? 'border-foreground/25 bg-card shadow-sm'
                  : 'border-border/60 bg-muted/20 hover:border-border hover:bg-muted/40',
                off && 'opacity-60'
              )}
              style={
                selected
                  ? { boxShadow: `inset 2px 0 0 0 ${accent}` }
                  : undefined
              }
            >
              <span
                aria-hidden='true'
                className='size-2.5 shrink-0 rounded-full'
                style={{ backgroundColor: accent }}
              />
              <span
                className={cn(
                  'min-w-0 flex-1 truncate text-[13px] font-medium',
                  off && 'text-muted-foreground line-through decoration-1'
                )}
              >
                {lane.name}
              </span>
              {lane.mode === 'manual' && (
                <span className='text-muted-foreground shrink-0 text-[10px]'>
                  {mode}
                </span>
              )}
              <span
                className={cn(
                  'shrink-0 text-[11px] tabular-nums',
                  availabilityTone(availability.health)
                )}
              >
                {availability.available}/{availability.total}
              </span>
              {laneSpeed > 0 && (
                <span
                  className='text-muted-foreground shrink-0 text-[10px] tabular-nums'
                  title={t('Output speed')}
                >
                  {formatTokenRate(laneSpeed)}
                </span>
              )}
              <ChevronRight
                aria-hidden='true'
                className={cn(
                  'size-3.5 shrink-0 transition-transform',
                  selected
                    ? 'text-foreground'
                    : 'text-muted-foreground/50 group-hover:translate-x-0.5'
                )}
              />
            </button>
          </div>
        )
      })}
    </div>
  )
}
