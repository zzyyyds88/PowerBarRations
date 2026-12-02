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
import { useQuery } from '@tanstack/react-query'
import { useMemo } from 'react'

import { getChannelSpeed, type ChannelSpeedItem } from '../api'

const AUTO_REFRESH_MS = 5_000
/** 渠道速度固定为最近 30s：更长窗口会把空闲与首字等待摊平，不再是「实时」。 */
const REALTIME_WINDOW_SECONDS = 30
const QUERY_PREFIX = ['channel-speed'] as const

export interface ChannelSpeedState {
  /** 原始列表（含窗口内无请求的渠道，速度为零值）。 */
  items: ChannelSpeedItem[]
  /** 渠道名 → 该项，供拓扑行按渠道取 30s 输出速度。 */
  byChannel: Map<string, ChannelSpeedItem>
  isPending: boolean
  isError: boolean
  error: unknown
  /** 正在后台刷新（含手动刷新）；不影响已有数据。 */
  isFiltering: boolean
  refetch: () => void
}

/**
 * 渠道实时速度（`GET /api/channel-speed`，30s 窗口，5s 刷新）。
 *
 * 2026-12-02 二次重做后不再有独立面板：实时路由的成员行与车道行直接消费
 * 本 hook 的 `byChannel`。窗口与刷新策略保持原面板口径（api-spec §6.14）。
 */
export function useChannelSpeed(): ChannelSpeedState {
  const query = useQuery({
    queryKey: [...QUERY_PREFIX, 'realtime', REALTIME_WINDOW_SECONDS],
    queryFn: () => {
      const to = Math.floor(Date.now() / 1000)
      return getChannelSpeed({ from: to - REALTIME_WINDOW_SECONDS, to })
    },
    staleTime: AUTO_REFRESH_MS - 1_000,
    refetchInterval: AUTO_REFRESH_MS,
    refetchIntervalInBackground: false,
    refetchOnWindowFocus: false,
    meta: { errorToast: false },
  })

  const items = useMemo(() => query.data?.items ?? [], [query.data])
  const byChannel = useMemo(
    () => new Map(items.map((item) => [item.channel, item])),
    [items]
  )

  return {
    items,
    byChannel,
    isPending: query.isPending,
    isError: query.isError,
    error: query.error,
    isFiltering: query.isFetching,
    refetch: () => {
      void query.refetch()
    },
  }
}
