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
渠道卡片网格（2026-12-04：去掉网关/连线，卡内列出模型）。

一个渠道一张卡（同一渠道被多条车道引用时只出现一次）。卡头是渠道名 + **6 档
状态徽章**（服务中/就绪/注意/故障/停用/无数据），卡内按模型列出该渠道下的每个
上游模型及其运行态（当前成员/就绪/冷却/限流/熔断/停用/…），卡尾是 30s 输出速度。

卡片的边框/底色/左条同样按状态分档，扫视时先看颜色再看徽章文字。唯一动效是
「最近 2 秒真实尝试」的有限脉冲（2 次后停止），由 `last_attempt_at` 驱动。
*/
import { Check } from 'lucide-react'
import { useTranslation } from 'react-i18next'

import type { ChannelSpeedItem } from '@/features/channel-speed/api'
import { formatTokenRate } from '@/lib/format'
import { cn } from '@/lib/utils'

import {
  channelTone,
  formatCountdown,
  type ChannelCard,
  type ChannelCardTone,
  type ChannelModelState,
  type MemberLiveKind,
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

const TONE_BADGE: Record<ChannelCardTone, string> = {
  serving: 'border-primary/30 bg-primary/10 text-primary',
  ready: 'border-success/30 bg-success/10 text-[var(--tone-success-text)]',
  warning: 'border-warning/30 bg-warning/10 text-[var(--tone-warning-text)]',
  fault:
    'border-destructive/30 bg-destructive/10 text-[var(--tone-destructive-text)]',
  off: 'border-border/60 bg-muted/40 text-muted-foreground',
  unknown: 'border-border/60 bg-muted/30 text-muted-foreground',
}

/** 6 档徽章的短标签：卡头只回答"渠道现在处于哪一档"。 */
const TONE_LABEL_KEY: Record<ChannelCardTone, string> = {
  serving: 'Serving',
  ready: 'Ready',
  warning: 'Attention',
  fault: 'Fault',
  off: 'Disabled',
  unknown: 'No data',
}

function statusLabel(
  t: (key: string, options?: Record<string, unknown>) => string,
  state: { kind: MemberLiveKind; streak?: number }
): string {
  switch (state.kind) {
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

function statusCountdown(state: {
  kind: MemberLiveKind
  secondsLeft: number | null
}): string | null {
  if (
    state.kind !== 'cooldown' &&
    state.kind !== 'rate-limited' &&
    state.kind !== 'circuit-open'
  ) {
    return null
  }
  if (state.secondsLeft === null) return null
  return formatCountdown(state.secondsLeft)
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

  const modelTone = (model: ChannelModelState): ChannelCardTone =>
    channelTone(model.kind)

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
              <span
                data-channel-status={card.tone}
                title={statusLabel(t, card)}
                className={cn(
                  'inline-flex shrink-0 items-center gap-1 rounded-full border px-1.5 py-0.5 text-[10px] font-medium',
                  TONE_BADGE[card.tone]
                )}
              >
                <span
                  aria-hidden='true'
                  className={cn('size-1.5 rounded-full', TONE_DOT[card.tone])}
                />
                {t(TONE_LABEL_KEY[card.tone])}
                {countdown && <span className='tabular-nums'>{countdown}</span>}
              </span>
              {answered && (
                <Check
                  className='text-success size-3.5 shrink-0'
                  aria-label={t('Answered this request')}
                />
              )}
            </div>

            <ul className='mt-1.5 flex flex-col gap-0.5'>
              {card.models.map((model) => {
                const tone = modelTone(model)
                const modelCountdown = statusCountdown(model)
                const isCurrent = model.current || model.kind === 'current'
                return (
                  <li
                    key={model.model}
                    data-channel-model={model.model}
                    data-model-kind={model.kind}
                    className='flex min-w-0 items-center justify-between gap-2 text-[11px] leading-5'
                  >
                    <span className='inline-flex min-w-0 items-center gap-1.5'>
                      <span
                        aria-hidden='true'
                        className={cn(
                          'size-1.5 shrink-0 rounded-full',
                          TONE_DOT[tone]
                        )}
                      />
                      <span
                        className={cn(
                          'truncate font-mono',
                          isCurrent
                            ? 'text-foreground font-medium'
                            : 'text-muted-foreground'
                        )}
                        title={model.model}
                      >
                        {model.model}
                      </span>
                    </span>
                    <span
                      className={cn('shrink-0 tabular-nums', TONE_TEXT[tone])}
                    >
                      {statusLabel(t, model)}
                      {modelCountdown && (
                        <span className='ms-1'>{modelCountdown}</span>
                      )}
                    </span>
                  </li>
                )
              })}
            </ul>

            <div className='text-muted-foreground mt-1 text-right text-[11px] tabular-nums'>
              <span
                title={t('Output speed')}
                data-channel-speed={formatTokenRate(speed)}
              >
                {formatTokenRate(speed)}
              </span>
            </div>
          </div>
        )
      })}
    </div>
  )
}
