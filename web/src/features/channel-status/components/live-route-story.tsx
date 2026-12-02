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
「最近一个请求是怎么路由的」故事区（ui-spec-v2 §实时路由，2026-12-02）。

讲清楚三件事：请求从哪来、选了谁、每次尝试发生了什么。全部数据来自
`/api/v1/logs` 的列表项（含 `attempts` 链），不额外请求、不推断后端没有的事实。
缺字段的项不渲染，不用 0 冒充。
*/
import { Check, X } from 'lucide-react'
import { useTranslation } from 'react-i18next'

import { attemptStatusClass } from '@/features/usage-logs/pbr/attempt-status'
import type {
  PBRAttempt,
  PBRRequestLogListItem,
} from '@/features/usage-logs/pbr/pbr-logs-api'
import dayjs from '@/lib/dayjs'
import {
  formatCostYuan,
  formatLatencyMs,
  formatRatioPercent,
} from '@/lib/format'
import { cn } from '@/lib/utils'

import {
  cacheHitRate,
  requestOutcome,
  routeNarrative,
} from '../lib/live-requests'

export interface LiveRouteStoryProps {
  /** 要讲的请求；`pinned` 为真表示是用户固定选中的（不是最新一条）。 */
  log: PBRRequestLogListItem | undefined
  pinned: boolean
  /** 车道模式（manual / failover），用于把选择结论讲成人话。 */
  laneMode: 'manual' | 'failover'
  /**
   * `?log=` 固定的请求已经滑出实时窗口（不在当前列表里）。此时展示的是最新一条，
   * 必须明说，否则用户会以为看到的就是 URL 里那一条。
   */
  pinnedMissing?: boolean
  onBackToLatest?: () => void
}

/** 一次尝试的一行：状态、成员、耗时、失败原因。 */
function AttemptLine(props: { attempt: PBRAttempt }) {
  const { t } = useTranslation()
  const attempt = props.attempt
  const ok = attempt.status === 'success'
  const skipped =
    attempt.status === 'cooldown' ||
    attempt.status === 'circuit_break' ||
    attempt.status === 'skipped' ||
    attempt.status === 'disabled' ||
    attempt.status === 'throttled'
  // 三种终态用图标区分：成功勾、失败叉、被跳过（冷却/熔断/禁用）灰点。
  let marker = (
    <X aria-hidden='true' className='text-destructive size-3.5 shrink-0' />
  )
  if (ok) {
    marker = (
      <Check
        aria-hidden='true'
        className='size-3.5 shrink-0 text-[var(--tone-success-text)]'
      />
    )
  } else if (skipped) {
    marker = (
      <span
        aria-hidden='true'
        className='bg-muted-foreground/40 size-2 shrink-0 rounded-full'
      />
    )
  }
  return (
    <li
      className='flex min-w-0 flex-wrap items-center gap-x-2 gap-y-1'
      data-attempt-member={attempt.member || undefined}
      data-attempt-status={attempt.status}
    >
      {marker}
      <span className='text-muted-foreground shrink-0 text-[10px] tabular-nums'>
        #{attempt.attempt_num}
      </span>
      <span className='truncate font-mono text-[11px]'>{attempt.member}</span>
      <span
        className={cn(
          'shrink-0 rounded px-1 text-[10px] font-medium',
          attemptStatusClass(attempt.status)
        )}
      >
        {t(attempt.status)}
      </span>
      {attempt.duration_ms > 0 && (
        <span className='text-muted-foreground shrink-0 text-[10px] tabular-nums'>
          {formatLatencyMs(attempt.duration_ms)}
        </span>
      )}
      {attempt.error_kind && !ok && (
        <span className='text-muted-foreground shrink-0 text-[10px]'>
          {attempt.error_kind}
        </span>
      )}
      {attempt.msg && !ok && (
        <span
          className='text-muted-foreground min-w-0 flex-1 basis-full truncate text-[10px]'
          title={attempt.msg}
        >
          {attempt.msg.length > 120
            ? `${attempt.msg.slice(0, 120)}…`
            : attempt.msg}
        </span>
      )}
    </li>
  )
}

/**
 * 选择结论：先讲车道是怎么选的（路由键显式命中 / 车道停用），
 * 再讲这条车道内部发生了什么（跳过几个、失败几个、最后谁回答）。
 *
 * 只说 attempts 链里有的东西；亲和命中与优先级排序日志没有标记，不能编。
 */
function laneChoiceText(
  t: (key: string, options?: Record<string, unknown>) => string,
  log: PBRRequestLogListItem,
  mode: 'manual' | 'failover'
): string {
  const narrative = routeNarrative(log, mode)
  const parts: string[] = []
  if (log.route_source === 'explicit') {
    parts.push(
      mode === 'manual'
        ? t('Lane chosen: manual policy pinned this member.')
        : t('Lane chosen: explicit route for this model.')
    )
  } else {
    parts.push(
      t('Lane chosen: {{source}}.', { source: log.route_source || '—' })
    )
  }
  if (narrative.skipped > 0) {
    parts.push(
      t('Skipped {{count}} unavailable members before dispatch.', {
        count: narrative.skipped,
      })
    )
  }
  if (narrative.failedBeforeSuccess > 0) {
    parts.push(
      t('{{count}} members failed before this one answered.', {
        count: narrative.failedBeforeSuccess,
      })
    )
  }
  return parts.join(' ')
}

export function LiveRouteStory(props: LiveRouteStoryProps) {
  const { t } = useTranslation()
  const log = props.log

  const heading = props.pinned
    ? t('How the request at {{time}} was routed', {
        time: log ? dayjs(log.ts).format('HH:mm:ss') : '',
      })
    : t('How the last request was routed')

  if (!log) {
    return (
      <section
        aria-label={heading}
        className='border-border/70 bg-card rounded-xl border px-4 py-3'
      >
        <h3 className='text-sm font-semibold'>{heading}</h3>
        <p className='text-muted-foreground mt-2 text-xs'>
          {t('No requests recorded yet')}
        </p>
      </section>
    )
  }

  const outcome = requestOutcome(log)
  const source = log.client_name || log.client || log.key_name || t('Client')
  const upstream = log.upstream_model
    ? `${log.channel}/${log.upstream_model}`
    : log.channel || '—'
  // 上游真名与请求模型不同时才单独说一句，避免同义重复。
  const sentDiffers =
    Boolean(log.upstream_model) && log.upstream_model !== log.request_model
  const cache = cacheHitRate(log)
  const tokens = (log.prompt_tokens ?? 0) + (log.completion_tokens ?? 0)

  return (
    <section
      aria-label={heading}
      className='border-border/70 bg-card rounded-xl border'
    >
      <header className='border-border/60 flex flex-wrap items-center gap-2 border-b px-4 py-2.5'>
        <h3 className='text-sm font-semibold'>{heading}</h3>
        {props.pinnedMissing && (
          <span className='text-[11px] text-[var(--tone-warning-text)]'>
            {t(
              'That request is no longer in the live window; showing the latest.'
            )}
          </span>
        )}
        {props.pinned && props.onBackToLatest && (
          <button
            type='button'
            onClick={props.onBackToLatest}
            className='text-muted-foreground hover:text-foreground ml-auto text-[11px] underline underline-offset-2'
          >
            {t('Back to latest')}
          </button>
        )}
      </header>

      <div className='px-4 py-3'>
        <ol className='flex flex-col gap-1.5 text-[12px]'>
          <li className='flex min-w-0 flex-wrap items-center gap-1'>
            <span className='text-muted-foreground'>{source}</span>
            <span className='text-muted-foreground'>{t('requested')}</span>
            <span className='font-mono text-[11px]'>{log.request_model}</span>
            <span className='text-muted-foreground'>{t('served by')}</span>
            <span className='font-mono text-[11px]'>{log.lane}</span>
            {sentDiffers && (
              <>
                <span className='text-muted-foreground'>
                  {t('and the vendor was asked for')}
                </span>
                <span className='font-mono text-[11px]'>{upstream}</span>
              </>
            )}
          </li>

          <li className='text-muted-foreground flex items-start gap-1.5'>
            <span className='bg-success/70 mt-1.5 size-1.5 shrink-0 rounded-full' />
            <span>{laneChoiceText(t, log, props.laneMode)}</span>
          </li>

          {log.attempts.length > 0 && (
            <li>
              <ol className='mt-1 flex flex-col gap-1'>
                {log.attempts.map((attempt) => (
                  <AttemptLine
                    key={`${attempt.attempt_num}-${attempt.member}-${attempt.status}`}
                    attempt={attempt}
                  />
                ))}
              </ol>
            </li>
          )}

          <li className='border-border/60 mt-1 flex min-w-0 flex-wrap items-center gap-x-2 gap-y-1 border-t pt-2 text-[11px]'>
            <span
              className={cn(
                'rounded px-1 text-[10px] font-medium',
                outcome === 'success' &&
                  'bg-success/15 text-[var(--tone-success-text)]',
                outcome === 'degraded' &&
                  'bg-warning/15 text-[var(--tone-warning-text)]',
                outcome === 'failed' &&
                  'bg-destructive/15 text-[var(--tone-destructive-text)]'
              )}
            >
              {outcome === 'success' && t('completed')}
              {outcome === 'degraded' && t('Completed with an upstream error')}
              {outcome === 'failed' && t('ended')}
            </span>
            {outcome !== 'success' && log.http_status > 0 && (
              <span className='text-muted-foreground tabular-nums'>
                {log.http_status}
              </span>
            )}
            {outcome !== 'success' && log.error_kind && (
              <span className='text-muted-foreground'>{log.error_kind}</span>
            )}
            {log.ttft_ms > 0 && (
              <span className='text-muted-foreground'>
                {t('First token')} {formatLatencyMs(log.ttft_ms)}
              </span>
            )}
            {log.total_ms > 0 && (
              <span className='text-muted-foreground'>
                {t('Total')} {formatLatencyMs(log.total_ms)}
              </span>
            )}
            {tokens > 0 && (
              <span className='text-muted-foreground tabular-nums'>
                {Intl.NumberFormat(undefined, {
                  notation: 'compact',
                }).format(tokens)}{' '}
                {t('Tokens')}
              </span>
            )}
            {cache !== null && (
              <span className='text-muted-foreground'>
                {t('Cache hit')} {formatRatioPercent(cache, 1)}
              </span>
            )}
            {log.estimated_cost > 0 && (
              <span className='text-muted-foreground tabular-nums'>
                {formatCostYuan(log.estimated_cost)}
              </span>
            )}
            {outcome === 'success' && log.total_attempts > 1 && (
              <span className='text-muted-foreground'>
                {t('{{count}} attempts', { count: log.total_attempts })}
              </span>
            )}
            {outcome !== 'success' && log.error_summary && (
              <span
                className='text-muted-foreground min-w-0 flex-1 basis-full truncate text-[10px]'
                title={log.error_summary}
              >
                {log.error_summary.length > 120
                  ? `${log.error_summary.slice(0, 120)}…`
                  : log.error_summary}
              </span>
            )}
          </li>
        </ol>
      </div>
    </section>
  )
}
