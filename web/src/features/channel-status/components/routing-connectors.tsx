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
网关 → 成员的静态连线（2026-12-04 简化，取代 12-03 的车道线束）。

连线只表达「网关能到哪些成员」：每个成员（渠道×模型）一条线，不再画车道→网关的线，
不合并线束、不排名次。运行态用线型编码（实线/疏虚线/点线/灰色），不靠持续动画。

动效只有一个来源：成员在最近 2 秒内被选路选中并开始转发（`last_attempt_at`）时，
该成员的线做一次**有限**脉冲（CSS `animation-iteration-count: 2`），随后静止。
这里刻意不使用 SVG 滤镜（`feGaussianBlur` / `drop-shadow`）和 SMIL `animateMotion`：
它们每帧重新栅格化，是此前拓扑卡顿的主因。

几何位置全部由 DOM 测量；测量只依赖成员集合与容器尺寸，不依赖每秒心跳，
避免 SSE 1s 帧触发 `getBoundingClientRect` 抖动。
*/
import { memo, useLayoutEffect, useState, type RefObject } from 'react'

import { cn } from '@/lib/utils'

import type { MemberLiveKind } from '../lib/live-routing'

interface Point {
  key: string
  x: number
  y: number
}

interface ConnectorGeometry {
  hubRight: number
  hubY: number
  members: Map<string, Point>
}

export interface RoutingConnectorsProps {
  containerRef: RefObject<HTMLDivElement | null>
  hubRef: RefObject<HTMLDivElement | null>
  memberRefs: RefObject<Map<string, HTMLDivElement>>
  /** 成员列的行 key（与 `MemberRows` 的 `row.key` 一致）。 */
  memberKeys: string[]
  /** 成员 key → 运行态大类（决定线型）。 */
  memberStates: ReadonlyMap<string, MemberLiveKind>
  /**
   * 成员 key → 最近一次尝试时间（Unix ms），只包含 2 秒窗口内的条目。
   * 值参与 React key：每次真实尝试都会重挂该线，让有限脉冲重新播放；
   * 空闲时 map 为空且身份稳定，不触发重绘。
   */
  pulseTokens: ReadonlyMap<string, number>
}

/** 连线色系：只表达运行态，不表达车道归属。 */
type WireTone = 'ready' | 'rest' | 'alert' | 'off' | 'idle'

function wireTone(kind: MemberLiveKind): WireTone {
  switch (kind) {
    case 'current':
    case 'ready':
    case 'probing':
      return 'ready'
    case 'cooldown':
    case 'rate-limited':
      return 'rest'
    case 'circuit-open':
    case 'half-open':
    case 'unavailable':
    case 'rejected':
      return 'alert'
    case 'disabled':
    case 'channel-disabled':
    case 'lane-disabled':
      return 'off'
    default:
      return 'idle'
  }
}

const bezier = (fromX: number, fromY: number, toX: number, toY: number) => {
  const mid = Math.max(28, Math.abs(toX - fromX) / 2)
  return `M ${fromX} ${fromY} C ${fromX + mid} ${fromY}, ${toX - mid} ${toY}, ${toX} ${toY}`
}

function RoutingConnectorsImpl(props: RoutingConnectorsProps) {
  const [geometry, setGeometry] = useState<ConnectorGeometry | null>(null)
  // ref 挂载完成后再触发一次 effect：ref 对象本身不会变，不能只靠它做依赖。
  const [mountTick, setMountTick] = useState(0)
  const memberKey = props.memberKeys.join('\n')

  useLayoutEffect(() => {
    const container = props.containerRef.current
    const hub = props.hubRef.current
    if (!container || !hub) {
      if (mountTick < 20) {
        const raf = requestAnimationFrame(() => setMountTick((n) => n + 1))
        return () => cancelAnimationFrame(raf)
      }
      return
    }
    const media =
      typeof window.matchMedia === 'function'
        ? window.matchMedia('(min-width: 1024px)')
        : null

    const memberNames = memberKey === '' ? [] : memberKey.split('\n')

    const measure = () => {
      if (media && !media.matches) {
        setGeometry(null)
        return
      }
      const containerRect = container.getBoundingClientRect()
      const hubRect = hub.getBoundingClientRect()
      if (containerRect.width === 0 || hubRect.width === 0) {
        setGeometry(null)
        return
      }
      const members = new Map<string, Point>()
      for (const key of memberNames) {
        const el = props.memberRefs.current?.get(key)
        if (!el) continue
        const rect = el.getBoundingClientRect()
        members.set(key, {
          key,
          x: rect.left - containerRect.left,
          y: rect.top - containerRect.top + rect.height / 2,
        })
      }
      setGeometry({
        hubRight: hubRect.right - containerRect.left,
        hubY: hubRect.top - containerRect.top + hubRect.height / 2,
        members,
      })
    }

    // 首次测量可能早于布局稳定：逐帧重试到拿到非零尺寸（有界，最多 20 帧）。
    let raf = 0
    let tries = 0
    const settle = () => {
      measure()
      tries += 1
      const containerRect = container.getBoundingClientRect()
      const hubRect = hub.getBoundingClientRect()
      const ready =
        containerRect.width > 0 &&
        hubRect.width > 0 &&
        (!media || media.matches)
      if (!ready && tries < 20) raf = requestAnimationFrame(settle)
    }
    settle()

    const observer =
      typeof ResizeObserver === 'function' ? new ResizeObserver(measure) : null
    observer?.observe(container)
    observer?.observe(hub)
    for (const el of props.memberRefs.current?.values() ?? []) {
      observer?.observe(el)
    }
    window.addEventListener('resize', measure)
    media?.addEventListener('change', measure)
    return () => {
      if (raf) cancelAnimationFrame(raf)
      observer?.disconnect()
      window.removeEventListener('resize', measure)
      media?.removeEventListener('change', measure)
    }
    // 测量只随成员集合/挂载变化；脉冲与每秒心跳都不重测。
    // eslint-disable-next-line react-hooks/exhaustive-deps -- 见上
  }, [memberKey, mountTick])

  if (!geometry) return null

  return (
    <svg
      aria-hidden='true'
      className='pointer-events-none absolute inset-0 z-0 hidden h-full w-full lg:block'
    >
      {props.memberKeys.map((key) => {
        const member = geometry.members.get(key)
        if (!member) return null
        const tone = wireTone(props.memberStates.get(key) ?? 'waiting')
        const token = props.pulseTokens.get(key)
        const pulsing = token !== undefined
        return (
          <path
            // token 进入 key：每次新的真实尝试都重挂路径，让有限脉冲重新播放。
            key={pulsing ? `${key}\u0001${token}` : key}
            d={bezier(geometry.hubRight, geometry.hubY, member.x, member.y)}
            className={cn(
              'pbr-wire',
              `pbr-wire-${tone}`,
              pulsing && 'pbr-wire-pulse'
            )}
            data-member-wire={key}
            data-wire-tone={tone}
            data-active={pulsing || undefined}
          />
        )
      })}
    </svg>
  )
}

/**
 * 只按 props 浅比较重渲染：卡片每秒会重建 `memberStates` / `pulsingKeys`，
 * 但调用方用稳定签名 memo 过它们，空闲时这里不会跟着 1s 心跳重绘。
 */
export const RoutingConnectors = memo(RoutingConnectorsImpl)
