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
实时路由卡（2026-12-03 magpie 同构 map）：车道平铺 + 网关 + 成员平铺。

magpie 的处理逻辑：顺序属于路由组（车道），状态属于 provider（成员）。
PBR 把两者都平铺出来——左列所有车道，右列所有用到的成员（每个只出现一次，
共享运行态与 30s 速度），中间是 PBR；跨网关画全量连线，成员顺序完全相同的
车道合并成一束线（线头用车道色点标记），顺序不同的车道另起一束、在网关出口
错开。切换车道只改强调与故事/请求，不重排成员、不改卡片高度。

数据源（全部只读，无后端改动）：
- 车道列表：GET /api/v1/lane-summaries；
- 运行态：SSE /api/v1/route-events + 30s 健康轮询（useLaneRuntime）；
- 车道策略六键：GET /api/v1/lanes/{name}（失败回落内置默认）；
- 车道窗口统计：GET /api/stats?group_by=lane（小时桶，from/to 在 queryFn 内对齐）；
- 渠道速度：GET /api/channel-speed（30s 窗口，5s 刷新）；
- 最近一次请求：GET /api/v1/logs?lane=...&limit=1（含 attempts 链）。
*/
import { useMutation, useQuery } from '@tanstack/react-query'
import { Link } from '@tanstack/react-router'
import { RefreshCw, Waypoints, Zap } from 'lucide-react'
import { useMemo, useRef, useState } from 'react'
import { useTranslation } from 'react-i18next'
import { toast } from 'sonner'

import { Logo } from '@/assets/logo'
import { Button, buttonVariants } from '@/components/ui/button'
import { Skeleton } from '@/components/ui/skeleton'
import { useChannelSpeed } from '@/features/channel-speed/lib/use-channel-speed'
import { getPBRStats } from '@/features/dashboard/pbr-stats-api'
import {
  getPBRLane,
  listPBRLaneSummaries,
  probePBRLane,
  type PBRLaneSummary,
} from '@/features/routes/api'
import { useLaneRuntime } from '@/features/routes/hooks/use-lane-runtime'
import { listPBRRequestLogs } from '@/features/usage-logs/pbr/pbr-logs-api'
import { getChartColor } from '@/lib/colors'
import { cn } from '@/lib/utils'

import {
  requestAttribution,
  scopeQuery,
  storyLog,
  type LiveRequestScope,
} from '../lib/live-requests'
import {
  flattenMembers,
  laneBundles,
  laneMemberRows,
  laneStatsMap,
  pickDefaultLane,
  resolveLanePolicy,
  sortLanesForRail,
} from '../lib/live-routing'
import { LiveRequestsList } from './live-requests-list'
import { LiveRouteStory } from './live-route-story'
import { LiveRoutingLanes } from './live-routing-lanes'
import { MemberRows } from './live-routing-members'
import { RoutingConnectors } from './routing-connectors'

const LIVE_QUERY_PREFIX = ['pbr-channel-status-live'] as const

/** 实时路由卡的统计窗口；由所在页面（概览 / 渠道状态）注入。 */
export interface LiveRoutingStatsRange {
  from: number
  to: number
  /** 稳定的查询键：窗口变化才换键，避免每秒重取。 */
  key: string
  granularity?: 'hour' | 'day'
}

function LiveRoutingSkeleton() {
  return (
    <div className='grid gap-4 lg:grid-cols-[minmax(220px,260px)_112px_minmax(0,1fr)] lg:gap-8'>
      <div className='flex flex-col gap-2'>
        {['one', 'two', 'three', 'four'].map((key) => (
          <Skeleton key={key} className='h-[52px] rounded-lg' />
        ))}
      </div>
      <div className='hidden items-center justify-center lg:flex'>
        <Skeleton className='size-20 rounded-2xl' />
      </div>
      <div className='flex flex-col gap-2'>
        {['a', 'b', 'c', 'd', 'e', 'f'].map((key) => (
          <Skeleton key={key} className='h-[62px] rounded-lg' />
        ))}
      </div>
    </div>
  )
}

function LiveBadge(props: { connected: boolean }) {
  const { t } = useTranslation()
  return (
    <span
      className={cn(
        'inline-flex items-center gap-1 rounded-full border px-1.5 py-0.5 text-[10px] font-medium',
        props.connected
          ? 'border-success/30 bg-success/10 text-[var(--tone-success-text)]'
          : 'border-warning/30 bg-warning/10 text-[var(--tone-warning-text)]'
      )}
    >
      <span
        aria-hidden='true'
        className={cn(
          'size-1.5 rounded-full',
          props.connected
            ? 'bg-success motion-safe:animate-pulse'
            : 'bg-warning'
        )}
      />
      {props.connected ? t('Live') : t('Polling')}
    </span>
  )
}

export interface LiveRoutingCardProps {
  /**
   * 显式统计窗口（测试注入）。省略时由卡片按 `nowMs` 对齐整点自行推导——
   * 页面渲染期算一次会冻结在挂载那一刻，空闲时 24h 窗口不再前移。
   */
  range?: LiveRoutingStatsRange
  lane?: string
  onLaneChange?: (lane: string) => void
  /** 深链固定的请求 id（`?log=`）；由页面从 search 传入。 */
  pinnedLogId?: number | null
  onPinnedLogChange?: (id: number | null) => void
}

export function LiveRoutingCard(props: LiveRoutingCardProps) {
  const { t } = useTranslation()
  const containerRef = useRef<HTMLDivElement>(null)
  const hubRef = useRef<HTMLDivElement>(null)
  const laneRefs = useRef(new Map<string, HTMLButtonElement>())
  const memberRefs = useRef(new Map<string, HTMLDivElement>())

  const lanesQuery = useQuery({
    queryKey: [...LIVE_QUERY_PREFIX, 'lanes'],
    queryFn: listPBRLaneSummaries,
    staleTime: 60 * 1000,
    meta: { errorToast: false },
  })
  const lanes = useMemo(
    () => sortLanesForRail(lanesQuery.data ?? []),
    [lanesQuery.data]
  )
  const laneNames = useMemo(() => lanes.map((lane) => lane.name), [lanes])
  // 30s 渠道输出速度：成员行显示单渠道，车道行显示本车道合计。
  const speed = useChannelSpeed()
  // `sseDriven` 比“连接已建立”更准确：SSE 连上但帧过期时仍按轮询展示。
  const { runtime, nowMs } = useLaneRuntime(laneNames)

  // 统计窗口：优先用注入值；否则按 nowMs 对齐整点推导（nowMs 每秒更新，
  // 跨整点自动换 queryKey 前移窗口）。nowMs 尚未就绪时 to=0，查询不发起。
  const statsRange = useMemo<LiveRoutingStatsRange>(() => {
    if (props.range) return props.range
    const to = Math.floor(nowMs / 1000 / 3600) * 3600
    return {
      from: to - 24 * 3600,
      to,
      key: `live-24h:${to}`,
      granularity: 'hour',
    }
  }, [props.range, nowMs])
  const statsQuery = useQuery({
    queryKey: [...LIVE_QUERY_PREFIX, 'lane-stats', statsRange.key],
    queryFn: async () => {
      const res = await getPBRStats({
        granularity: statsRange.granularity ?? 'hour',
        from: statsRange.from,
        to: statsRange.to,
        groupBy: 'lane',
      })
      return res.items
    },
    enabled: statsRange.to > 0,
    staleTime: 30 * 1000,
    refetchInterval: 60 * 1000,
    meta: { errorToast: false },
  })

  const statsByLane = useMemo(
    () => laneStatsMap(statsQuery.data ?? []),
    [statsQuery.data]
  )

  const selectedLane = useMemo(() => {
    if (props.lane && lanes.some((lane) => lane.name === props.lane)) {
      return props.lane
    }
    return pickDefaultLane(lanes, statsByLane) ?? ''
  }, [props.lane, lanes, statsByLane])
  const selectedSummary: PBRLaneSummary | undefined = lanes.find(
    (lane) => lane.name === selectedLane
  )
  // 车道平铺：每条车道各自按顺序解析成员（顺序属于车道）。
  const laneRows = useMemo(
    () => laneMemberRows({ lanes, snapshots: runtime.byLane, now: nowMs }),
    [lanes, runtime.byLane, nowMs]
  )
  // 成员平铺：每个成员只出现一次，状态共享。
  const flatRows = useMemo(
    () => flattenMembers(laneRows, selectedLane),
    [laneRows, selectedLane]
  )
  // 同序车道合并的线束；成员状态供连线选择线型。
  const bundles = useMemo(() => laneBundles(laneRows), [laneRows])
  const memberStates = useMemo(
    () => new Map(flatRows.map((row) => [row.key, row.state.kind])),
    [flatRows]
  )
  const selectedCurrent = laneRows
    .find((item) => item.lane === selectedLane)
    ?.rows.find((row) => row.state.current)
  const laneBusy = Boolean(
    selectedCurrent &&
    (selectedCurrent.state.kind === 'current' ||
      selectedCurrent.state.kind === 'ready')
  )
  const accents = useMemo(
    () =>
      new Map(lanes.map((lane, index) => [lane.name, getChartColor(index)])),
    [lanes]
  )
  const laneAccent = (lane: string) => accents.get(lane) ?? getChartColor(0)

  const laneConfigQuery = useQuery({
    queryKey: [...LIVE_QUERY_PREFIX, 'lane-config', selectedLane],
    queryFn: () => getPBRLane(selectedLane),
    enabled: selectedLane !== '',
    staleTime: 2 * 60 * 1000,
    meta: { errorToast: false },
  })
  const [requestScope, setRequestScope] = useState<LiveRequestScope>('live')
  // 「今天」的查询键按本地日界变化，跨过午夜自动换键重取。
  const todayKey = useMemo(() => {
    const date = new Date(nowMs)
    date.setHours(0, 0, 0, 0)
    return Math.floor(date.getTime() / 1000)
  }, [nowMs])
  // 每 5s 刷新一次列表；范围切换只改查询参数，不重建组件。
  const requestsQuery = useQuery({
    queryKey: [
      ...LIVE_QUERY_PREFIX,
      'requests',
      selectedLane,
      requestScope,
      requestScope === 'today' ? todayKey : 'live',
    ],
    queryFn: async () => {
      const scope = scopeQuery(requestScope, Date.now())
      const res = await listPBRRequestLogs({
        lane: selectedLane,
        limit: scope.limit,
        since: scope.since,
      })
      return res.items
    },
    enabled: selectedLane !== '',
    refetchInterval: 5 * 1000,
    meta: { errorToast: false },
  })

  // 拓扑归属跟着「故事区讲的那条请求」走：固定了就用固定的，否则用最新一条。
  // 这样点选列表行时，成员徽章与下方叙事始终是同一个请求，不会各说各话。
  const story = storyLog(requestsQuery.data ?? [], props.pinnedLogId ?? null)
  const attribution = useMemo(() => requestAttribution(story), [story])
  // 固定了 id 但它已不在当前窗口：故事区展示的是最新一条，必须明说。
  const pinnedMissing =
    props.pinnedLogId != null &&
    requestsQuery.data != null &&
    !requestsQuery.data.some((item) => item.id === props.pinnedLogId)

  const policy = resolveLanePolicy(
    selectedSummary?.mode ?? laneConfigQuery.data?.mode,
    laneConfigQuery.data?.config
  )
  const modeLabel = policy.mode === 'manual' ? t('Manual') : t('Failover')

  // 恢复动作只有一个入口（2026-12-02 用户裁决）：探活成功后按 routing-spec §5.4
  // 自动清冷却/熔断，所以不再单独提供「清除冷却熔断」按钮，也不把它留在路由管理页。
  const probe = useMutation({
    mutationFn: (lane: string) => probePBRLane(lane),
    onSuccess: async (result) => {
      const cleared = result.penalty_cleared?.members ?? 0
      toast.success(
        t('Probed {{probed}} members; cleared penalties on {{cleared}}.', {
          probed: result.probed,
          cleared,
        })
      )
      await lanesQuery.refetch()
    },
    onError: (error: unknown) => {
      toast.error(error instanceof Error ? error.message : String(error))
    },
  })

  const registerLaneRef = (lane: string, el: HTMLButtonElement | null) => {
    if (el) laneRefs.current.set(lane, el)
    else laneRefs.current.delete(lane)
  }
  const registerMemberRef = (key: string, el: HTMLDivElement | null) => {
    if (el) memberRefs.current.set(key, el)
    else memberRefs.current.delete(key)
  }
  const refresh = () => {
    void lanesQuery.refetch()
    void statsQuery.refetch()
    void requestsQuery.refetch()
    speed.refetch()
    if (selectedLane) {
      void laneConfigQuery.refetch()
    }
  }

  return (
    <section
      aria-label={t('Live routing')}
      className='border-border/70 bg-card shadow-control overflow-hidden rounded-xl border'
    >
      <header className='border-border/60 flex flex-col gap-2 border-b px-4 py-3'>
        <div className='flex flex-wrap items-center gap-2'>
          <Waypoints className='text-primary size-4' aria-hidden='true' />
          <h2 className='text-sm font-semibold'>{t('Live routing')}</h2>
          <LiveBadge connected={runtime.sseDriven} />
          {lanes.length > 0 && (
            <span className='text-muted-foreground text-[11px]'>
              {lanes.length} {lanes.length === 1 ? t('Lane') : t('Lanes')}
            </span>
          )}
          <span className='ml-auto' />
          {selectedSummary && (
            <Button
              type='button'
              size='sm'
              variant='outline'
              disabled={probe.isPending}
              title={t(
                'Probe every member; a successful probe clears its cooldown and circuit.'
              )}
              onClick={() => probe.mutate(selectedSummary.name)}
            >
              <Zap
                className={cn('size-3.5', probe.isPending && 'animate-pulse')}
              />
              {t('Probe now')}
            </Button>
          )}
          {selectedSummary && (
            <span className='text-muted-foreground inline-flex items-center gap-1.5 text-[11px]'>
              <span className='text-foreground font-mono'>
                {selectedSummary.name}
              </span>
              <span className='border-border rounded border px-1 py-0.5'>
                {modeLabel}
              </span>
            </span>
          )}
        </div>
        {selectedSummary && laneConfigQuery.isError && (
          <p className='text-xs text-[var(--tone-warning-text)]'>
            {t('Lane policy is unavailable right now.')}
          </p>
        )}
      </header>

      <div className='px-4 py-4'>
        {lanesQuery.isPending && <LiveRoutingSkeleton />}

        {lanesQuery.isError && (
          <div className='border-destructive/30 bg-destructive/5 flex flex-wrap items-center justify-between gap-2 rounded-lg border px-3 py-2'>
            <span className='text-xs'>{t('Live routing is unavailable')}</span>
            <Button type='button' size='sm' variant='outline' onClick={refresh}>
              <RefreshCw className='size-3.5' />
              {t('Retry')}
            </Button>
          </div>
        )}

        {lanesQuery.isSuccess && lanes.length === 0 && (
          <div className='flex flex-col items-center gap-2 py-8 text-center'>
            <Waypoints className='text-muted-foreground size-6' />
            <p className='text-sm font-medium'>{t('No lanes yet')}</p>
            <Link
              to='/routes'
              className={buttonVariants({ variant: 'outline', size: 'sm' })}
            >
              {t('Open routing')}
            </Link>
          </div>
        )}

        {lanes.length > 0 && (
          /*
           * magpie 同构 map：车道（全平铺）→ PBR → 成员（全平铺）。
           * 成员顺序完全相同的车道合并成一束线；顺序不同的线束在网关出口错开。
           * 成员列是单列，连线从网关右侧扇出时不会穿过相邻卡片。
           */
          <div
            ref={containerRef}
            className='relative grid gap-4 lg:grid-cols-[minmax(220px,260px)_112px_minmax(0,1fr)] lg:items-center lg:gap-8'
          >
            <div className='relative z-10 min-w-0 lg:self-center'>
              <LiveRoutingLanes
                lanes={lanes}
                byLane={laneRows}
                selectedLane={selectedLane}
                statsByLane={statsByLane}
                speedByChannel={speed.byChannel}
                accents={accents}
                onSelect={(lane) => props.onLaneChange?.(lane)}
                registerRef={registerLaneRef}
              />
            </div>

            <div className='relative z-10 hidden justify-center lg:flex'>
              <div
                ref={hubRef}
                className='border-border/70 bg-card relative flex flex-col items-center gap-1 rounded-2xl border px-4 py-3 shadow-sm'
              >
                <span
                  aria-hidden='true'
                  className='bg-success absolute top-2 right-2 size-1.5 rounded-full motion-safe:animate-pulse'
                />
                <span className='bg-primary/10 text-primary flex size-10 items-center justify-center rounded-xl'>
                  <Logo className='size-6' />
                </span>
                <span className='text-[11px] font-medium'>PBR</span>
                <span className='text-muted-foreground text-[10px]'>
                  {t('Gateway')}
                </span>
              </div>
            </div>

            <div className='relative z-10 min-w-0'>
              <div className='mb-2 flex items-center justify-between gap-2'>
                <span className='text-muted-foreground text-[11px]'>
                  {flatRows.length} {t('Members')}
                </span>
                <span className='text-muted-foreground text-[11px]'>
                  {runtime.sseDriven
                    ? t('Live updates via SSE')
                    : t('Falling back to polling')}
                </span>
              </div>
              <MemberRows
                rows={flatRows}
                accent={laneAccent(selectedLane)}
                registerRef={registerMemberRef}
                answeredMember={attribution.answered}
                bypassedMembers={attribution.bypassed}
                speedByChannel={speed.byChannel}
              />
            </div>

            <RoutingConnectors
              containerRef={containerRef}
              hubRef={hubRef}
              laneRefs={laneRefs}
              memberRefs={memberRefs}
              laneKeys={lanes.map((lane) => lane.name)}
              bundles={bundles}
              selectedLane={selectedLane}
              laneBusy={laneBusy}
              currentMemberKey={selectedCurrent?.key}
              memberStates={memberStates}
              laneAccent={laneAccent}
            />
          </div>
        )}
      </div>

      {lanes.length > 0 && (
        <div className='flex flex-col'>
          {/*
           * 路由故事在车道/成员两区之后、请求列表之上，全宽纯文本（magpie 式）。
           * 顺序固定为「车道平铺 → 成员平铺 → 故事 → 请求」。
           */}
          {/* 与请求列表同一 16px 内缩：两段左边缘对齐（分隔线仍由 story 自己画满宽）。 */}
          <div className='px-4'>
            <LiveRouteStory
              log={story}
              pinned={Boolean(props.pinnedLogId)}
              laneMode={policy.mode}
              pinnedMissing={pinnedMissing}
              onBackToLatest={() => props.onPinnedLogChange?.(null)}
            />
          </div>

          <div className='px-4 pt-3 pb-4'>
            <LiveRequestsList
              items={requestsQuery.data ?? []}
              loading={requestsQuery.isPending}
              error={requestsQuery.error}
              selectedId={props.pinnedLogId ?? null}
              onSelect={(id) => props.onPinnedLogChange?.(id)}
              scope={requestScope}
              onScopeChange={setRequestScope}
              todayCount={
                requestScope === 'today' ? (requestsQuery.data?.length ?? 0) : 0
              }
              nowMs={nowMs}
              onRetry={() => void requestsQuery.refetch()}
            />
          </div>
        </div>
      )}
    </section>
  )
}
