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
实时路由卡（2026-12-04 精简：渠道卡片网格）。

不再画网关与连线，也不再保留左列车道：一个渠道一张卡，卡片的边框/底色/左条
直接表达运行态（服务中 / 就绪 / 注意 / 故障 / 停用 / 无数据）。同一渠道被多条
车道或多个模型引用时只出现一次，状态按"最可用的一档"聚合。

数据源（全部只读，无后端改动）：
- 车道列表：GET /api/v1/lane-summaries（用于解析成员与探活代表车道）；
- 运行态：SSE /api/v1/route-events + 30s 健康轮询（useLaneRuntime）；
- 渠道速度：GET /api/channel-speed（30s 窗口，5s 刷新）；
- 最近一次请求：GET /api/v1/logs?limit=...（含 attempts 链）。
*/
import { useMutation, useQuery } from '@tanstack/react-query'
import { Link } from '@tanstack/react-router'
import { RefreshCw, Waypoints, Zap } from 'lucide-react'
import { useMemo, useState } from 'react'
import { useTranslation } from 'react-i18next'
import { toast } from 'sonner'

import { Button, buttonVariants } from '@/components/ui/button'
import { Skeleton } from '@/components/ui/skeleton'
import { useChannelSpeed } from '@/features/channel-speed/lib/use-channel-speed'
import { listPBRLaneSummaries, probePBRLane } from '@/features/routes/api'
import { useLaneRuntime } from '@/features/routes/hooks/use-lane-runtime'
import { listPBRRequestLogs } from '@/features/usage-logs/pbr/pbr-logs-api'
import { cn } from '@/lib/utils'

import {
  requestAttribution,
  scopeQuery,
  storyLog,
  type LiveRequestScope,
} from '../lib/live-requests'
import {
  channelCards,
  flattenMembers,
  isRecentlyAttempted,
  laneMemberRows,
} from '../lib/live-routing'
import { LiveRequestsList } from './live-requests-list'
import { LiveRouteStory } from './live-route-story'
import { LiveRoutingChannels } from './live-routing-channels'

const LIVE_QUERY_PREFIX = ['pbr-channel-status-live'] as const

function LiveRoutingSkeleton() {
  return (
    <div className='grid gap-2 sm:grid-cols-2 xl:grid-cols-3 2xl:grid-cols-4'>
      {['a', 'b', 'c', 'd', 'e', 'f', 'g', 'h'].map((key) => (
        <Skeleton key={key} className='h-[74px] rounded-lg' />
      ))}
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
  /** 深链固定的请求 id（`?log=`）；由页面从 search 传入。 */
  pinnedLogId?: number | null
  onPinnedLogChange?: (id: number | null) => void
}

export function LiveRoutingCard(props: LiveRoutingCardProps) {
  const { t } = useTranslation()

  const lanesQuery = useQuery({
    queryKey: [...LIVE_QUERY_PREFIX, 'lanes'],
    queryFn: listPBRLaneSummaries,
    staleTime: 60 * 1000,
    meta: { errorToast: false },
  })
  const lanes = useMemo(() => lanesQuery.data ?? [], [lanesQuery.data])
  const laneNames = useMemo(() => lanes.map((lane) => lane.name), [lanes])
  // 30s 渠道输出速度：每张渠道卡显示自己的速度。
  const speed = useChannelSpeed()
  // `sseDriven` 比"连接已建立"更准确：SSE 连上但帧过期时仍按轮询展示。
  const { runtime, nowMs } = useLaneRuntime(laneNames)

  // 每条车道按顺序解析成员（顺序属于车道），再平铺成成员行。
  const laneRows = useMemo(
    () => laneMemberRows({ lanes, snapshots: runtime.byLane, now: nowMs }),
    [lanes, runtime.byLane, nowMs]
  )
  const flatRows = useMemo(() => flattenMembers(laneRows), [laneRows])
  // 同一渠道只保留一张卡；状态取"最可用的一档"。
  const cards = useMemo(() => channelCards(flatRows), [flatRows])

  // 脉冲只由真实尝试驱动：最近 2 秒内被选路选中过的渠道。
  const pulseSig = useMemo(
    () =>
      cards
        .filter((card) => isRecentlyAttempted(card.lastAttemptAtMs, nowMs))
        .map((card) => `${card.channel}\u0001${card.lastAttemptAtMs ?? ''}`)
        .join('\n'),
    [cards, nowMs]
  )
  const pulseTokens = useMemo(() => {
    const map = new Map<string, number>()
    for (const entry of pulseSig === '' ? [] : pulseSig.split('\n')) {
      const split = entry.lastIndexOf('\u0001')
      if (split < 0) continue
      const at = Number(entry.slice(split + 1))
      if (Number.isFinite(at)) map.set(entry.slice(0, split), at)
    }
    return map
  }, [pulseSig])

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
      requestScope,
      requestScope === 'today' ? todayKey : 'live',
    ],
    queryFn: async () => {
      const scope = scopeQuery(requestScope, Date.now())
      const res = await listPBRRequestLogs({
        limit: scope.limit,
        since: scope.since,
      })
      return res.items
    },
    refetchInterval: 5 * 1000,
    meta: { errorToast: false },
  })

  // 卡片归属跟着「故事区讲的那条请求」走：固定了就用固定的，否则用最新一条。
  const story = storyLog(requestsQuery.data ?? [], props.pinnedLogId ?? null)
  const attribution = useMemo(() => requestAttribution(story), [story])
  // 回答了这个请求的渠道：优先按成员标签精确匹配，匹配不到时按 `channel/model` 前缀。
  const answeredChannel = useMemo(() => {
    const answered = attribution.answered
    if (!answered) return null
    const row = flatRows.find((item) => item.label === answered)
    if (row) return row.channel
    const split = answered.lastIndexOf('/')
    return split > 0 ? answered.slice(0, split) : null
  }, [flatRows, attribution.answered])
  // 固定了 id 但它已不在当前窗口：故事区展示的是最新一条，必须明说。
  const pinnedMissing =
    props.pinnedLogId != null &&
    requestsQuery.data != null &&
    !requestsQuery.data.some((item) => item.id === props.pinnedLogId)

  // 故事只讲请求本身；车道模式取自该请求所属车道（不引入页面级选择）。
  const storyLaneMode =
    lanes.find((lane) => lane.name === story?.lane)?.mode === 'manual'
      ? 'manual'
      : 'failover'

  // 恢复动作只有一个入口（2026-12-02 用户裁决）：探活成功后按 routing-spec §5.4
  // 自动清冷却/熔断，所以不再单独提供「清除冷却熔断」按钮，也不把它留在路由管理页。
  const probe = useMutation({
    // 运行态按渠道共享（2026-12-03 用户裁决）：探活是全局动作，按钮只放一次。
    // 成员集合相同的车道共用同一批渠道，只派一条代表车道探活，避免重复打上游。
    mutationFn: async () => {
      const probedSets = new Set<string>()
      const busy = new Set<string>()
      let probed = 0
      let cleared = 0
      for (const lane of laneRows) {
        const setKey = lane.rows
          .map((row) => row.key)
          .sort()
          .join('\u001f')
        if (probedSets.has(setKey)) continue
        probedSets.add(setKey)
        const result = await probePBRLane(lane.lane)
        probed += result.probed
        cleared += result.penalty_cleared?.members ?? 0
        for (const name of result.penalty_cleared?.probe_busy_lanes ?? []) {
          busy.add(name)
        }
      }
      return { probed, cleared, busy: [...busy] }
    },
    onSuccess: async (result) => {
      toast.success(
        t('Probed {{probed}} members; cleared penalties on {{cleared}}.', {
          probed: result.probed,
          cleared: result.cleared,
        })
      )
      if (result.busy.length > 0) {
        toast.warning(
          t('{{count}} lane(s) were already probing and were skipped.', {
            count: result.busy.length,
          })
        )
      }
      await lanesQuery.refetch()
    },
    onError: (error: unknown) => {
      toast.error(error instanceof Error ? error.message : String(error))
    },
  })

  const refresh = () => {
    void lanesQuery.refetch()
    void requestsQuery.refetch()
    speed.refetch()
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
              {lanes.length} {lanes.length === 1 ? t('Lane') : t('Lanes')} ·{' '}
              {cards.length} {cards.length === 1 ? t('Channel') : t('Channels')}
            </span>
          )}
          {lanes.length > 0 && (
            <Button
              type='button'
              size='sm'
              variant='outline'
              className='ms-auto'
              disabled={probe.isPending}
              title={t(
                'Probe every member; a successful probe clears its cooldown and circuit.'
              )}
              onClick={() => probe.mutate()}
            >
              <Zap
                className={cn('size-3.5', probe.isPending && 'animate-pulse')}
              />
              {t('Probe now')}
            </Button>
          )}
        </div>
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
          <LiveRoutingChannels
            cards={cards}
            speedByChannel={speed.byChannel}
            answeredChannel={answeredChannel}
            pulseTokens={pulseTokens}
          />
        )}
      </div>

      {lanes.length > 0 && (
        <div className='flex flex-col'>
          {/*
           * 路由故事在渠道网格之后、请求列表之上，全宽纯文本。
           * 顺序固定为「渠道卡片 → 故事 → 请求」。
           */}
          <div className='px-4'>
            <LiveRouteStory
              log={story}
              pinned={Boolean(props.pinnedLogId)}
              laneMode={storyLaneMode}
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
