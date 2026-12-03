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
车道 → 网关 → 成员的全量连线（2026-12-03 magpie 同构 map）。

同一组「成员顺序完全相同」的车道共用一条线束：网关右侧每条成员线只画一次，
线头用各车道强调色的小圆点标记，线上标该顺序的名次。顺序不同的车道另起一束，
彼此在网关出口错开少许。这样 5 条车道 × 8 个成员不会叠成一团。

位置由真实 DOM 测量（车道行、网关、成员卡），不按行高猜；`lg` 以下布局为单列，
整层由 CSS 隐藏。
*/
import { useLayoutEffect, useState, type RefObject } from 'react'

import type { MemberLiveKind } from '../lib/live-routing'

interface Point {
  key: string
  x: number
  y: number
}

interface ConnectorGeometry {
  hubLeft: number
  hubRight: number
  hubY: number
  lanes: Point[]
  members: Map<string, Point>
}

export interface ConnectorBundle {
  lanes: string[]
  keys: string[]
}

export interface RoutingConnectorsProps {
  containerRef: RefObject<HTMLDivElement | null>
  hubRef: RefObject<HTMLDivElement | null>
  laneRefs: RefObject<Map<string, HTMLButtonElement>>
  memberRefs: RefObject<Map<string, HTMLDivElement>>
  laneKeys: string[]
  bundles: ConnectorBundle[]
  selectedLane: string
  /** 选中车道是否真的有流量（当前成员在服务）。 */
  laneBusy: boolean
  /** 选中车道的当前成员 key。 */
  currentMemberKey?: string
  /** 成员 key → 运行态大类（共享状态，用于线型）。 */
  memberStates: ReadonlyMap<string, MemberLiveKind>
  laneAccent: (lane: string) => string
}

const bezier = (fromX: number, fromY: number, toX: number, toY: number) => {
  const mid = Math.max(28, Math.abs(toX - fromX) / 2)
  return `M ${fromX} ${fromY} C ${fromX + mid} ${fromY}, ${toX - mid} ${toY}, ${toX} ${toY}`
}

/** 贝塞尔上 t 处的点（用于把名次放在网关出口附近，避免多束标签叠在一起）。 */
function pointAt(
  fromX: number,
  fromY: number,
  toX: number,
  toY: number,
  t: number
): { x: number; y: number } {
  const mid = Math.max(28, Math.abs(toX - fromX) / 2)
  const c1x = fromX + mid
  const c1y = fromY
  const c2x = toX - mid
  const c2y = toY
  const mt = 1 - t
  return {
    x:
      mt * mt * mt * fromX +
      3 * mt * mt * t * c1x +
      3 * mt * t * t * c2x +
      t * t * t * toX,
    y:
      mt * mt * mt * fromY +
      3 * mt * mt * t * c1y +
      3 * mt * t * t * c2y +
      t * t * t * toY,
  }
}

function restingKind(kind: MemberLiveKind): boolean {
  return [
    'cooldown',
    'rate-limited',
    'circuit-open',
    'rejected',
    'unavailable',
  ].includes(kind)
}

export function RoutingConnectors(props: RoutingConnectorsProps) {
  const [geometry, setGeometry] = useState<ConnectorGeometry | null>(null)
  // ref 挂载完成后再触发一次 effect：ref 对象本身不会变，不能只靠它做依赖。
  const [mountTick, setMountTick] = useState(0)
  const laneKey = props.laneKeys.join('\n')
  const bundleKey = props.bundles
    .map((bundle) => `${bundle.lanes.join(',')}>${bundle.keys.join(',')}`)
    .join('\n')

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

    const laneNames = laneKey === '' ? [] : laneKey.split('\n')
    const memberNames = [
      ...new Set(props.bundles.flatMap((bundle) => bundle.keys)),
    ]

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
      const lanes: Point[] = []
      for (const key of laneNames) {
        const el = props.laneRefs.current?.get(key)
        if (!el) continue
        const rect = el.getBoundingClientRect()
        lanes.push({
          key,
          x: rect.right - containerRect.left,
          y: rect.top - containerRect.top + rect.height / 2,
        })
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
        hubLeft: hubRect.left - containerRect.left,
        hubRight: hubRect.right - containerRect.left,
        hubY: hubRect.top - containerRect.top + hubRect.height / 2,
        lanes,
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
    for (const el of props.laneRefs.current?.values() ?? []) {
      observer?.observe(el)
    }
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
    // refs 是稳定身份；重测信号是结构 key 与挂载计数。
    // eslint-disable-next-line react-hooks/exhaustive-deps -- 见上
  }, [laneKey, bundleKey, mountTick])

  if (!geometry) return null

  const accent = props.laneAccent(props.selectedLane)
  const bundleOffset = (index: number, count: number) =>
    (index - (count - 1) / 2) * 14

  return (
    <svg
      aria-hidden='true'
      className='pointer-events-none absolute inset-0 z-0 hidden h-full w-full lg:block'
    >
      {/* 车道 → 网关：选中车道在上色，其余压暗；有流量时选中那根在流动。 */}
      {geometry.lanes.map((lane) => {
        const selected = lane.key === props.selectedLane
        let className = 'pbr-wire pbr-wire-idle'
        if (selected) {
          className = props.laneBusy
            ? 'pbr-wire pbr-wire-live'
            : 'pbr-wire pbr-wire-lit'
        }
        return (
          <path
            key={`lane-${lane.key}`}
            d={bezier(lane.x, lane.y, geometry.hubLeft, geometry.hubY)}
            className={className}
            data-lane-wire={lane.key}
            stroke={selected ? accent : undefined}
            strokeWidth={selected ? 1.6 : 1}
          />
        )
      })}

      {/* 网关 → 成员：一束 = 一组同序车道；顺序名次标在网关出口附近。 */}
      {props.bundles.map((bundle, bundleIndex) => {
        const offset = bundleOffset(bundleIndex, props.bundles.length)
        const selected = bundle.lanes.includes(props.selectedLane)
        return (
          <g
            key={`bundle-${bundle.lanes.join(',')}`}
            data-bundle-lanes={bundle.lanes.join(',')}
            opacity={selected ? 1 : 0.55}
          >
            {bundle.keys.map((key, position) => {
              const member = geometry.members.get(key)
              if (!member) return null
              const fromX = geometry.hubRight
              const fromY = geometry.hubY + offset
              const kind = props.memberStates.get(key) ?? 'waiting'
              const liveThis =
                selected && props.laneBusy && key === props.currentMemberKey
              let className = 'pbr-wire'
              if (liveThis) className = 'pbr-wire pbr-wire-live'
              else if (restingKind(kind)) className = 'pbr-wire pbr-wire-rest'
              // 名次放在线束中段：靠网关太近时 8 条线还没散开，标签会叠在一起；
              // 中段既有足够纵向间距，又能直接读出「第几个」。
              const label = pointAt(fromX, fromY, member.x, member.y, 0.55)
              const labelShift =
                (bundleIndex - (props.bundles.length - 1) / 2) * 12
              return (
                <g key={`${key}-${bundle.lanes.join(',')}`}>
                  <path
                    d={bezier(fromX, fromY, member.x, member.y)}
                    className={className}
                    data-member-wire={key}
                    data-wire-order={position + 1}
                    stroke={
                      selected && key === props.currentMemberKey
                        ? accent
                        : undefined
                    }
                    strokeWidth={
                      selected && key === props.currentMemberKey ? 1.6 : 1
                    }
                  />
                  <text
                    x={label.x + 3}
                    y={label.y + 3 + labelShift}
                    className='pbr-wire-label'
                    data-wire-order={position + 1}
                  >
                    {position + 1}
                  </text>
                </g>
              )
            })}
            {/* 线头的车道色点：一条线束由哪些车道共用。 */}
            {bundle.lanes.map((lane, laneIndex) => (
              <circle
                key={`dot-${lane}`}
                cx={geometry.hubRight + 6}
                cy={
                  geometry.hubY +
                  offset -
                  (bundle.lanes.length - 1) * 2 +
                  laneIndex * 4
                }
                r={1.8}
                fill={props.laneAccent(lane)}
                data-bundle-lane={lane}
              />
            ))}
          </g>
        )
      })}

      {/* 选中车道正在服务的成员：沿它的线飞一个数据点。 */}
      {props.laneBusy &&
        props.currentMemberKey &&
        (() => {
          const bundleIndex = props.bundles.findIndex(
            (bundle) =>
              bundle.lanes.includes(props.selectedLane) &&
              bundle.keys.includes(props.currentMemberKey ?? '')
          )
          if (bundleIndex < 0) return null
          const member = geometry.members.get(props.currentMemberKey ?? '')
          if (!member) return null
          const fromY =
            geometry.hubY + bundleOffset(bundleIndex, props.bundles.length)
          const point = pointAt(
            geometry.hubRight,
            fromY,
            member.x,
            member.y,
            0.5
          )
          return (
            <circle
              className='pbr-wire-packet'
              cx={point.x}
              cy={point.y}
              r={3.5}
            />
          )
        })()}
    </svg>
  )
}
