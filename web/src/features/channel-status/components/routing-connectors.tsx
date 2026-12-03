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

所有车道的路径始终同屏显示，不做车道切换。同一组「成员顺序完全相同」的车道
共用一条线束：网关右侧每条成员线只画一次，线头用各车道强调色圆点标记，线上标
该顺序的名次。顺序不同的车道另起一束，在网关出口错开。

某条车道此刻有成员在服务时，对应线路加发光 + 流动虚线 + 沿线的电流光点
（SMIL animateMotion，颜色取车道强调色）。位置全部由 DOM 测量。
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
  laneRefs: RefObject<Map<string, HTMLDivElement>>
  memberRefs: RefObject<Map<string, HTMLDivElement>>
  laneKeys: string[]
  bundles: ConnectorBundle[]
  /** 成员 key → 正在服务它的车道（可能多条；用于线路发光与电流光点）。 */
  activeByMember: ReadonlyMap<string, string[]>
  /** 正在服务中的车道集合（车道 → 网关的线同样发光）。 */
  activeLanes: ReadonlySet<string>
  /** 成员 key → 运行态大类（共享状态，用于线型）。 */
  memberStates: ReadonlyMap<string, MemberLiveKind>
  laneAccent: (lane: string) => string
}

const bezier = (fromX: number, fromY: number, toX: number, toY: number) => {
  const mid = Math.max(28, Math.abs(toX - fromX) / 2)
  return `M ${fromX} ${fromY} C ${fromX + mid} ${fromY}, ${toX - mid} ${toY}, ${toX} ${toY}`
}

/** 贝塞尔上 t 处的点（名次标签放在线束中段）。 */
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
  const activeKey = [...props.activeByMember.entries(), [...props.activeLanes]]
    .map((entry) => JSON.stringify(entry))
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
    // refs 是稳定身份；重测信号是结构 key、激活集合与挂载计数。
    // eslint-disable-next-line react-hooks/exhaustive-deps -- 见上
  }, [laneKey, bundleKey, activeKey, mountTick])

  if (!geometry) return null

  const bundleOffset = (index: number, count: number) =>
    (index - (count - 1) / 2) * 14

  // 沿线的电流光点：每条「车道 → 成员」的激活路径一颗，颜色取车道强调色。
  const sparks: { key: string; d: string; color: string }[] = []
  for (const bundle of props.bundles) {
    for (const key of bundle.keys) {
      const member = geometry.members.get(key)
      if (!member) continue
      const lanes = props.activeByMember.get(key) ?? []
      for (const lane of lanes) {
        const bundleIndex = props.bundles.indexOf(bundle)
        const fromY =
          geometry.hubY + bundleOffset(bundleIndex, props.bundles.length)
        sparks.push({
          key: `${lane}-${key}`,
          d: bezier(geometry.hubRight, fromY, member.x, member.y),
          color: props.laneAccent(lane),
        })
      }
    }
  }

  return (
    <svg
      aria-hidden='true'
      className='pointer-events-none absolute inset-0 z-0 hidden h-full w-full lg:block'
    >
      <defs>
        <filter id='pbr-wire-glow' x='-30%' y='-30%' width='160%' height='160%'>
          <feGaussianBlur stdDeviation='2.2' result='blur' />
          <feMerge>
            <feMergeNode in='blur' />
            <feMergeNode in='SourceGraphic' />
          </feMerge>
        </filter>
      </defs>

      {/* 车道 → 网关：有流量时该车道自己的线发光流动。 */}
      {geometry.lanes.map((lane) => {
        const active = props.activeLanes.has(lane.key)
        return (
          <path
            key={`lane-${lane.key}`}
            d={bezier(lane.x, lane.y, geometry.hubLeft, geometry.hubY)}
            className={
              active ? 'pbr-wire pbr-wire-live' : 'pbr-wire pbr-wire-idle'
            }
            data-lane-wire={lane.key}
            data-active={active || undefined}
            filter={active ? 'url(#pbr-wire-glow)' : undefined}
            stroke={active ? props.laneAccent(lane.key) : undefined}
            strokeWidth={active ? 1.8 : 1}
          />
        )
      })}

      {/* 网关 → 成员：一束 = 一组同序车道；顺序名次标在线束中段。 */}
      {props.bundles.map((bundle, bundleIndex) => {
        const offset = bundleOffset(bundleIndex, props.bundles.length)
        return (
          <g
            key={`bundle-${bundle.lanes.join(',')}`}
            data-bundle-lanes={bundle.lanes.join(',')}
          >
            {bundle.keys.map((key, position) => {
              const member = geometry.members.get(key)
              if (!member) return null
              const fromX = geometry.hubRight
              const fromY = geometry.hubY + offset
              const kind = props.memberStates.get(key) ?? 'waiting'
              const lanes = props.activeByMember.get(key) ?? []
              const d = bezier(fromX, fromY, member.x, member.y)
              let className = 'pbr-wire'
              if (lanes.length > 0) className = 'pbr-wire pbr-wire-live'
              else if (restingKind(kind)) className = 'pbr-wire pbr-wire-rest'
              // 名次放在线束中段：靠网关太近时 8 条线还没散开，标签会叠在一起。
              const label = pointAt(fromX, fromY, member.x, member.y, 0.55)
              const labelShift =
                (bundleIndex - (props.bundles.length - 1) / 2) * 12
              return (
                <g key={`${key}-${bundle.lanes.join(',')}`}>
                  <path
                    d={d}
                    className={className}
                    data-member-wire={key}
                    data-wire-order={position + 1}
                    data-active={lanes.length > 0 || undefined}
                    filter={
                      lanes.length > 0 ? 'url(#pbr-wire-glow)' : undefined
                    }
                    stroke={
                      lanes.length > 0 ? props.laneAccent(lanes[0]) : undefined
                    }
                    strokeWidth={lanes.length > 0 ? 1.8 : 1}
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

      {/* 电流光点：沿激活路径反复飞过，颜色是该车道的强调色。 */}
      {sparks.map((spark, index) => (
        <circle
          key={`spark-${spark.key}`}
          r={3}
          fill={spark.color}
          className='pbr-wire-spark'
          data-wire-spark={spark.key}
        >
          <animateMotion
            dur='1.5s'
            begin={`${(index % 5) * 0.18}s`}
            repeatCount='indefinite'
            path={spark.d}
          />
        </circle>
      ))}
    </svg>
  )
}
