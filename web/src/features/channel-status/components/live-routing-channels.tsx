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
渠道卡片网格（2026-12-04 用户裁决：去掉网关与连线，用卡片样式区分状态）。

一个渠道一张卡（同一渠道被多条车道/多个模型引用时只出现一次），卡内只显示
聚合状态、模型数与 30s 输出速度。状态用**卡片样式**表达，而不是再堆一行行小字：

- `serving` 服务中：强调色描边 + 浅底，右上角「当前成员」；
- `ready`   就绪：普通卡片；
- `warning` 注意：琥珀色左条（冷却 / 限流 / 上游连拒 / 探活 / 半开）；
- `fault`   故障：红色左条（熔断打开 / 不可用）；
- `off`     停用：灰色虚线（车道 / 成员 / 渠道停用）；
- `unknown` 无数据：中性虚线（快照未到）。

唯一动效是「最近 2 秒真实尝试」的有限脉冲（2 次后停止），由 `last_attempt_at`
驱动；空闲时没有任何持续动画。
*/
import { Check } from 'lucide-react'
import { useTranslation } from 'react-i18next'

import type { ChannelSpeedItem } from '@/features/channel-speed/api'
import { formatTokenRate } from '@/lib/format'
import { cn } from '@/lib/utils'

import {
  formatCountdown,
  type ChannelCard,
  type ChannelCardTone,
} from '../lib/live-routing'
import { ChannelAvatar } from './channel-avatar'

/** 卡片外观：只按视觉分档取样式，不在组件里重复判断 13 种运行态。 */
const TONE_CARD: Record<ChannelCardTone, string> = {
  serving: 'border-primary/50 bg-primary/[0.04] ring-1 ring-primary/20',
  ready: 'border-border/60 bg-card/60',
  warning: 'border-warning/40 border-l-warning border-l-2 bg-warning/[0.04]',
  fault:
    'border-destructive/40 border-l-destructive border-l-2 bg-destructive/[0.04]',
  off: 'border-border/50 border-dashed bg-muted/20 opacity-70',
  unknown: 'border-border/50 border-dashed bg-card/30',
}

const TONE_DOT: Record<ChannelCardTone, string> = {
  serving: 'bg-primary',
  ready: 'bg-success',
  warning: 'bg-warning',
  fault: 'bg-destructive',
  off: 'bg-muted-foreground/40',
  unknown: 'bg-muted-foreground/40',
}

const TONE_TEXT: Record<ChannelCardTone, string> = {
  serving: 'text-foreground font-medium',
  ready: 'text-muted-foreground',
  warning: 'text-[var(--tone-warning-text)]',
  fault: 'text-[var(--tone-destructive-text)]',
  off: 'text-muted-foreground/70',
  unknown: 'text-muted-foreground/70',
}

function statusLabel(
  t: (key: string, options?: Record<string, unknown>) => string,
  card: ChannelCard
): string {
  switch (card.kind) {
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
        count: card.streak ?? 0,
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

function statusCountdown(card: ChannelCard): string | null {
  if (
    card.kind !== 'cooldown' &&
    card.kind !== 'rate-limited' &&
    card.kind !== 'circuit-open'
  ) {
    return null
  }
  if (card.secondsLeft === null) return null
  return formatCountdown(card.secondsLeft)
}

export interface LiveRoutingChannelsProps {
  cards: ChannelCard[]
  /** 渠道名 → 30s 实时输出速度。 */
  speedByChannel: ReadonlyMap<string, ChannelSpeedItem>
  /** 回答/绕过了当前故事请求的渠道（用于一张卡片的轻量标记）。 */
  answeredChannel?: string | null
  /** 渠道名 → 最近一次尝试时间（Unix ms），只含 2 秒窗口内的条目。 */
  pulseTokens: ReadonlyMap<string, number>
}

export function LiveRoutingChannels(props: LiveRoutingChannelsProps) {
  const { t } = useTranslation()

  if (props.cards.length === 0) {
    return (
      <p className='text-muted-foreground rounded-lg border border-dashed px-3 py-8 text-center text-xs'>
        {t('No channels in use')}
      </p>
    )
  }

  return (
    <div
      className='grid gap-2 sm:grid-cols-2 xl:grid-cols-3 2xl:grid-cols-4'
      role='list'
      aria-label={t('Channels')}
    >
      {props.cards.map((card) => {
        const speed =
          props.speedByChannel.get(card.channel)?.output_tokens_per_second ?? 0
        const answered = card.channel === props.answeredChannel
        const pulseToken = props.pulseTokens.get(card.channel)
        const countdown = statusCountdown(card)
        return (
          <div
            key={card.channel}
            role='listitem'
            data-channel-card={card.channel}
            data-channel-kind={card.kind}
            data-channel-tone={card.tone}
            data-channel-answered={answered || undefined}
            className={cn(
              'relative overflow-hidden rounded-lg border px-3 py-2.5 transition-colors',
              TONE_CARD[card.tone],
              answered && 'border-success/50 ring-1 ring-success/30'
            )}
          >
            {pulseToken !== undefined && (
              // token 进 key：每次新的真实尝试都重挂脉冲层，让有限动画重新播放。
              <span
                key={pulseToken}
                aria-hidden='true'
                className='pbr-channel-pulse'
              />
            )}
            <div className='flex min-w-0 items-center gap-2'>
              <ChannelAvatar name={card.channel} />
              <span className='min-w-0 flex-1 truncate text-sm font-medium'>
                {card.channel}
              </span>
              {answered && (
                <Check
                  className='text-success size-3.5 shrink-0'
                  aria-label={t('Answered this request')}
                />
              )}
            </div>
            <div className='mt-1.5 flex min-w-0 items-center justify-between gap-2 text-[11px]'>
              <span
                className={cn(
                  'inline-flex min-w-0 items-center gap-1.5',
                  TONE_TEXT[card.tone]
                )}
              >
                <span
                  aria-hidden='true'
                  className={cn(
                    'size-1.5 shrink-0 rounded-full',
                    TONE_DOT[card.tone]
                  )}
                />
                <span className='truncate'>{statusLabel(t, card)}</span>
                {countdown && (
                  <span className='shrink-0 tabular-nums'>{countdown}</span>
                )}
              </span>
              <span className='text-muted-foreground shrink-0 tabular-nums'>
                {/* 单模型是常态，不再显示「1 models」；多模型才报数量。 */}
                {card.models.length > 1 && (
                  <>
                    {t('{{count}} models', { count: card.models.length })}
                    <span
                      aria-hidden='true'
                      className='text-muted-foreground/40'
                    >
                      {' · '}
                    </span>
                  </>
                )}
                <span
                  title={t('Output speed')}
                  data-channel-speed={formatTokenRate(speed)}
                >
                  {formatTokenRate(speed)}
                </span>
              </span>
            </div>
          </div>
        )
      })}
    </div>
  )
}
