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
「实时请求」列表（ui-spec-v2 §实时路由，2026-12-02 版式重做）。

只渲染父级传进来的 `items`：取数、轮询与选中态都在 `live-routing-card` 里，
这样列表本身可以被单测直接喂数据，也不与页面其它部分争抢查询键。

行格式对齐 magpie 的观察面：`时间 · 来源 → 渠道/上游模型` + 右侧指标，
成功绿点、失败红点并附 `error_kind`。点击选中，再点取消。
*/
import { Link } from '@tanstack/react-router'
import { ArrowRight, Waypoints } from 'lucide-react'
import { useMemo, useState } from 'react'
import { useTranslation } from 'react-i18next'

import { buttonVariants } from '@/components/ui/button'
import { Skeleton } from '@/components/ui/skeleton'
import { ToggleGroup, ToggleGroupItem } from '@/components/ui/toggle-group'
import type { PBRRequestLogListItem } from '@/features/usage-logs/pbr/pbr-logs-api'
import dayjs from '@/lib/dayjs'
import {
  formatCostYuan,
  formatLatencyMs,
  formatRatioPercent,
} from '@/lib/format'
import { cn } from '@/lib/utils'

import {
  groupRequests,
  LIVE_REQUEST_LIMIT,
  metricValue,
  requestOutcome,
  type LiveRequestGroupBy,
  type LiveRequestScope,
} from '../lib/live-requests'

export interface LiveRequestsListProps {
  items: PBRRequestLogListItem[]
  loading: boolean
  error: unknown
  selectedId: number | null
  onSelect: (id: number | null) => void
  /** 范围由父级持有：它决定 `/api/v1/logs` 的 `since` 与轮询键。 */
  scope: LiveRequestScope
  onScopeChange: (scope: LiveRequestScope) => void
  /** 今天范围的条数（父级用同一查询的 total 或 items 长度给）。 */
  todayCount?: number
  /** 当前时间（由父级的运行态时钟注入）；渲染期不读 Date.now。 */
  nowMs: number
  onRetry?: () => void
}

const SCOPE_OPTIONS: { value: LiveRequestScope; labelKey: string }[] = [
  { value: 'live', labelKey: 'Real time' },
  { value: 'today', labelKey: 'Today' },
]

const GROUP_OPTIONS: { value: LiveRequestGroupBy; labelKey: string }[] = [
  { value: 'request', labelKey: 'By request' },
  { value: 'session', labelKey: 'By session' },
  { value: 'key', labelKey: 'By key' },
]

/** 四个指标同屏显示的列宽（表头与行共用，保证对齐）。 */
const METRIC_COLS =
  'grid shrink-0 grid-cols-[4.25rem_4rem_3.5rem_4.75rem] items-center gap-2 text-right tabular-nums'

/** 单选的紧凑分段控件；复用项目 ToggleGroup（Base UI），不手写 aria-pressed 组。 */
function SegmentGroup<T extends string>(props: {
  options: { value: T; labelKey: string }[]
  value: T
  onChange: (value: T) => void
  ariaLabel: string
}) {
  const { t } = useTranslation()
  return (
    <ToggleGroup
      aria-label={props.ariaLabel}
      value={[props.value]}
      onValueChange={(next) => {
        const picked = next[0] as T | undefined
        if (picked !== undefined) props.onChange(picked)
      }}
      className='border-border/70 bg-muted/30 inline-flex w-fit shrink-0 items-center gap-0.5 rounded-lg border p-0.5'
    >
      {props.options.map((option) => (
        <ToggleGroupItem
          key={option.value}
          value={option.value}
          className={cn(
            'h-auto min-w-0 rounded-md px-2 py-0.5 text-[11px] font-medium text-muted-foreground',
            'hover:text-foreground aria-pressed:bg-card aria-pressed:text-foreground aria-pressed:shadow-sm'
          )}
        >
          {t(option.labelKey)}
        </ToggleGroupItem>
      ))}
    </ToggleGroup>
  )
}

/** Token 数的紧凑写法（1.2M / 842）。 */
function formatCompactTokens(value: number | null): string {
  return value === null
    ? '—'
    : Intl.NumberFormat(undefined, { notation: 'compact' }).format(value)
}

/** 时间列：当天只给时分秒，跨天补上日期；无效时间显示 `—`。 */
function requestTimeLabel(ts: string, nowMs: number): string {
  const time = dayjs(ts)
  if (!time.isValid()) return '—'
  return time.isSame(dayjs(nowMs), 'day')
    ? time.format('HH:mm:ss')
    : time.format('MM-DD HH:mm')
}

function RequestRow(props: {
  log: PBRRequestLogListItem
  active: boolean
  nowMs: number
  onSelect: (id: number | null) => void
}) {
  const { t } = useTranslation()
  const log = props.log
  const source = log.client_name || log.client || log.key_name || t('Client')
  const target = log.channel
    ? `${log.channel}${log.upstream_model ? `/${log.upstream_model}` : ''}`
    : '—'
  const outcome = requestOutcome(log)
  const timeLabel = requestTimeLabel(log.ts, props.nowMs)

  return (
    <button
      type='button'
      aria-pressed={props.active}
      // 稳定钩子：行选择的可观测标识（范围/分组/指标那三组也是 aria-pressed 按钮，
      // 只有行带这个属性，验收脚本据此定位，不靠文案或 DOM 顺序）。
      data-request-id={log.id}
      onClick={() => props.onSelect(props.active ? null : log.id)}
      className={cn(
        'hover:bg-muted/50 grid w-full grid-cols-[4.75rem_minmax(0,1fr)_auto] items-center gap-3 rounded-lg px-2 py-1.5 text-left text-[12px] transition-colors',
        props.active && 'bg-muted/70 ring-border/70 ring-1'
      )}
    >
      <span className='text-muted-foreground flex items-center gap-1.5 tabular-nums'>
        <span
          aria-hidden='true'
          className={cn(
            'size-1.5 shrink-0 rounded-full',
            outcome === 'success' && 'bg-success',
            outcome === 'degraded' && 'bg-warning',
            outcome === 'failed' && 'bg-destructive'
          )}
        />
        {timeLabel}
      </span>
      <span className='flex min-w-0 items-center gap-1.5'>
        <span className='text-muted-foreground max-w-[9rem] truncate'>
          {source}
        </span>
        <ArrowRight
          aria-hidden='true'
          className='text-muted-foreground/50 size-3 shrink-0'
        />
        <span className='truncate font-mono text-[11px]'>{target}</span>
        {outcome !== 'success' && log.error_kind && (
          <span
            className={cn(
              'shrink-0 rounded px-1 text-[10px]',
              outcome === 'degraded'
                ? 'bg-warning/15 text-[var(--tone-warning-text)]'
                : 'text-destructive/80 bg-destructive/10'
            )}
          >
            {log.error_kind}
          </span>
        )}
      </span>
      {/* 四个指标同时显示（2026-12-03 用户裁决）：不再做单指标筛选项。 */}
      <span className='text-muted-foreground shrink-0 text-[11px]'>
        <span className={METRIC_COLS}>
          <span>{formatLatencyMs(metricValue(log, 'latency'))}</span>
          <span>{formatCompactTokens(metricValue(log, 'tokens'))}</span>
          <span>{formatRatioPercent(metricValue(log, 'cache'), 1)}</span>
          <span>
            {metricValue(log, 'cost') === null
              ? '—'
              : formatCostYuan(metricValue(log, 'cost') ?? 0)}
          </span>
        </span>
      </span>
    </button>
  )
}

export function LiveRequestsList(props: LiveRequestsListProps) {
  const { t } = useTranslation()
  const [groupBy, setGroupBy] = useState<LiveRequestGroupBy>('request')

  const groups = useMemo(
    () => groupRequests(props.items, groupBy),
    [props.items, groupBy]
  )

  return (
    <section
      aria-label={t('Requests')}
      className='border-border/70 bg-card overflow-hidden rounded-xl border'
    >
      <div className='border-border/60 flex flex-wrap items-center gap-2 border-b px-4 py-2.5 md:flex-nowrap'>
        <SegmentGroup
          ariaLabel={t('Range')}
          options={SCOPE_OPTIONS}
          value={props.scope}
          onChange={props.onScopeChange}
        />
        {props.scope === 'today' && (
          <span className='text-muted-foreground text-[11px] tabular-nums'>
            {(props.todayCount ?? 0) >= LIVE_REQUEST_LIMIT
              ? t('{{count}}+ today', { count: props.todayCount ?? 0 })
              : t('{{count}} today', { count: props.todayCount ?? 0 })}
          </span>
        )}
        <span className='ml-auto' />
        <SegmentGroup
          ariaLabel={t('Group by')}
          options={GROUP_OPTIONS}
          value={groupBy}
          onChange={setGroupBy}
        />
      </div>

      <div className='max-h-[17rem] overflow-y-auto px-2 py-2'>
        {props.loading && (
          <div className='flex flex-col gap-1.5 px-2 py-1'>
            {['a', 'b', 'c', 'd'].map((key) => (
              <Skeleton key={key} className='h-7 rounded-md' />
            ))}
          </div>
        )}

        {!props.loading && Boolean(props.error) && (
          <div className='flex flex-wrap items-center justify-between gap-2 px-2 py-3'>
            <span className='text-destructive text-xs'>
              {t('Failed to load requests')}
            </span>
            {props.onRetry && (
              <button
                type='button'
                onClick={props.onRetry}
                className={buttonVariants({ variant: 'outline', size: 'sm' })}
              >
                {t('Retry')}
              </button>
            )}
          </div>
        )}

        {!props.loading && !props.error && props.items.length === 0 && (
          <div className='flex flex-col items-center gap-2 py-8 text-center'>
            <Waypoints className='text-muted-foreground size-5' />
            <p className='text-xs'>{t('No requests on this lane yet')}</p>
            <Link
              to='/routes'
              className={buttonVariants({ variant: 'outline', size: 'sm' })}
            >
              {t('Go to routing')}
            </Link>
          </div>
        )}

        {!props.loading && !props.error && props.items.length > 0 && (
          <div className='text-muted-foreground flex items-center gap-3 px-2 pb-1 text-[10px]'>
            <span className='w-[4.75rem] shrink-0' />
            <span className='min-w-0 flex-1' />
            <span className={METRIC_COLS}>
              <span>{t('Latency')}</span>
              <span>{t('Tokens')}</span>
              <span>{t('Cache hit')}</span>
              <span>{t('Cost')}</span>
            </span>
          </div>
        )}

        {!props.loading &&
          !props.error &&
          groups.map((group) => (
            <div key={group.key || 'all'} className='mb-1'>
              {groupBy !== 'request' && (
                <div className='text-muted-foreground flex items-center gap-2 px-2 pt-2 pb-1 text-[11px]'>
                  <span className='truncate font-medium'>
                    {group.key ||
                      (groupBy === 'session' ? t('No session') : t('No key'))}
                  </span>
                  <span className='tabular-nums'>
                    {t('{{count}} requests', { count: group.count })}
                  </span>
                </div>
              )}
              {group.items.map((log) => (
                <RequestRow
                  key={log.id}
                  log={log}
                  nowMs={props.nowMs}
                  active={props.selectedId === log.id}
                  onSelect={props.onSelect}
                />
              ))}
            </div>
          ))}

        {!props.loading && !props.error && props.items.length > 0 && (
          <p className='text-muted-foreground px-2 pt-2 pb-1 text-[10px]'>
            {props.items.length === 1
              ? t('Showing the latest request')
              : t('Showing the latest {{count}} requests', {
                  count: Math.min(props.items.length, LIVE_REQUEST_LIMIT),
                })}
          </p>
        )}
      </div>
    </section>
  )
}
