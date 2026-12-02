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
import { useTranslation } from 'react-i18next'

import { ConsolePage } from '@/components/layout'
import { ChannelSpeedPanel } from '@/features/channel-speed'

import { LiveRoutingCard } from './components/live-routing-card'

/**
 * 实时路由独立页（ui-spec §6 实时路由）。
 *
 * 概览只保留健康/成本/用量；拓扑与故障转移观察放到本页。页面只负责壳与 `lane`
 * 深链，卡片继续复用渠道状态 owner 的实现。
 *
 * 本页**不提供时间区间选择**：拓扑与渠道速度都是实时量，窗口固定
 * （车道统计 24h、渠道速度 30s），避免「实时」页面上挂一个会误导的历史区间。
 */
export function LiveRoutingPage(props: {
  lane?: string
  onLaneChange?: (lane: string) => void
  /** 深链固定的请求 id（`?log=`）：刷新/分享后仍指向同一条。 */
  logId?: number
  onLogChange?: (id: number | null) => void
}) {
  const { t } = useTranslation()

  return (
    <ConsolePage
      title={t('Live routing')}
      description={t(
        'Lane topology, member state and per-channel output speed in real time.'
      )}
    >
      <div className='space-y-(--density-grid)'>
        <LiveRoutingCard
          hideTitle
          lane={props.lane}
          onLaneChange={props.onLaneChange}
          pinnedLogId={props.logId ?? null}
          onPinnedLogChange={props.onLogChange}
        />
        <ChannelSpeedPanel />
      </div>
    </ConsolePage>
  )
}
