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
import { cleanup, screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { api } from '@/lib/api'
import { renderPage as renderConsolePage } from '@/test-utils/render-page'

import { ChannelSpeedPanel } from '..'

vi.mock('@/lib/api', () => ({
  api: {
    get: vi.fn(),
    post: vi.fn(),
    put: vi.fn(),
    delete: vi.fn(),
  },
  getFreshAuthHeaders: vi.fn(async () => ({})),
}))

const mockedGet = vi.mocked(api.get)
const URL = '/api/channel-speed'

const ITEMS = [
  {
    channel: 'channel-fast',
    enabled: true,
    requests: 150,
    successes: 148,
    failures: 2,
    success_rate: 0.9867,
    p50_total_ms: 620,
    p95_total_ms: 1800,
    avg_ttft_ms: 220,
    output_tps: 82.4,
    tps_samples: 120,
    output_tokens_per_second: 50000 / 30,
    generation_tokens_per_second: 120.5,
    tokens_in: 10000,
    tokens_out: 50000,
    tokens_total: 60000,
    estimated_cost: 0.12,
  },
  {
    channel: 'channel-slow',
    enabled: true,
    requests: 40,
    successes: 40,
    failures: 0,
    success_rate: 1,
    p50_total_ms: 900,
    p95_total_ms: 2400,
    avg_ttft_ms: 350,
    output_tps: 21.2,
    tps_samples: 30,
    output_tokens_per_second: 8000 / 30,
    generation_tokens_per_second: 44.2,
    tokens_in: 3000,
    tokens_out: 8000,
    tokens_total: 11000,
    estimated_cost: 0.04,
  },
  {
    channel: 'channel-idle',
    enabled: true,
    requests: 0,
    successes: 0,
    failures: 0,
    success_rate: 0,
    p50_total_ms: 0,
    p95_total_ms: 0,
    avg_ttft_ms: 0,
    output_tps: 0,
    tps_samples: 0,
    output_tokens_per_second: 0,
    generation_tokens_per_second: 0,
    tokens_in: 0,
    tokens_out: 0,
    tokens_total: 0,
    estimated_cost: 0,
  },
  {
    channel: 'channel-paused',
    enabled: false,
    requests: 0,
    successes: 0,
    failures: 0,
    success_rate: 0,
    p50_total_ms: 0,
    p95_total_ms: 0,
    avg_ttft_ms: 0,
    output_tps: 0,
    tps_samples: 0,
    output_tokens_per_second: 0,
    generation_tokens_per_second: 0,
    tokens_in: 0,
    tokens_out: 0,
    tokens_total: 0,
    estimated_cost: 0,
  },
]

function mockData(items = ITEMS) {
  mockedGet.mockImplementation(async (url: string) => {
    if (url === URL) {
      return {
        data: { from: 1, to: 2, items },
      } as never
    }
    throw new Error(`Unexpected GET ${url}`)
  })
}

beforeEach(() => {
  vi.clearAllMocks()
})

afterEach(() => {
  cleanup()
})

describe('渠道速度面板', () => {
  it('shows per-channel realtime speed and collapsed idle channels', async () => {
    mockData()
    renderConsolePage(<ChannelSpeedPanel />)

    expect(await screen.findByText('channel-fast')).toBeInTheDocument()
    // 30s 口径：50000/30 → 1.7k；8000/30 → 266.7；整体 58000/30 → 1.9k。
    expect(screen.getByText('1.7k')).toBeInTheDocument()
    expect(screen.getByText('channel-slow')).toBeInTheDocument()
    expect(screen.getByText('266.7')).toBeInTheDocument()
    expect(screen.getByText('2 / 4')).toBeInTheDocument()
    expect(screen.getByText('1.9k')).toBeInTheDocument()
    expect(screen.getAllByText('Requests/s').length).toBeGreaterThan(0)
    // 实时流量与输出速度同一 30s 窗口：60000/30 → 2.0k；11000/30 → 366.7；总计 2.4k。
    expect(screen.getAllByText('Live traffic').length).toBeGreaterThan(0)
    expect(screen.getByText('2.0k tok/s')).toBeInTheDocument()
    expect(screen.getByText('366.7 tok/s')).toBeInTheDocument()
    expect(screen.getByText('2.4k')).toBeInTheDocument()
    expect(
      screen.getByText(
        'Output speed = all completion tokens in the 30s window; live traffic = input + output tokens in the same window.'
      )
    ).toBeInTheDocument()
    // 空闲渠道默认折叠：先只有标题与数量，展开后才出现渠道行。
    const idleTrigger = screen.getByRole('button', { name: /Idle channels/ })
    expect(screen.queryByText('channel-idle')).not.toBeInTheDocument()
    await userEvent.setup().click(idleTrigger)
    expect(await screen.findByText('channel-idle')).toBeInTheDocument()
    expect(screen.getByText('Idle')).toBeInTheDocument()
    expect(screen.getByText('Paused')).toBeInTheDocument()
    // 时间档位已移除：渠道速度只显示实时值。
    expect(screen.queryByRole('tab')).not.toBeInTheDocument()
    expect(screen.getByText('Live · 30s · 5s')).toBeInTheDocument()
  })

  it('keeps all configured channels visible when the window has no traffic', async () => {
    mockData(
      ITEMS.map((item) => ({
        ...item,
        requests: 0,
        output_tps: 0,
        output_tokens_per_second: 0,
        tokens_in: 0,
        tokens_out: 0,
        tokens_total: 0,
      }))
    )
    renderConsolePage(<ChannelSpeedPanel />)

    await waitFor(() => {
      expect(
        screen.getAllByText('No channel traffic in this window.').length
      ).toBeGreaterThan(0)
    })
    // 无流量时没有活跃卡片：全部渠道都在默认折叠的空闲区里，速度显示 —。
    expect(screen.getByText('0 / 4')).toBeInTheDocument()
    await userEvent
      .setup()
      .click(screen.getByRole('button', { name: /Idle channels/ }))
    expect(await screen.findByText('channel-fast')).toBeInTheDocument()
    expect(screen.getByText('channel-idle')).toBeInTheDocument()
    expect(screen.getAllByText('—').length).toBeGreaterThan(0)
  })

  it('requests only the 30s realtime window', async () => {
    mockData()
    renderConsolePage(<ChannelSpeedPanel />)

    expect(await screen.findByText('channel-fast')).toBeInTheDocument()
    await waitFor(() => {
      const spans = mockedGet.mock.calls
        .map((call) => {
          const params = (
            call[1] as { params?: { from?: number; to?: number } } | undefined
          )?.params
          if (params?.from == null || params.to == null) return 0
          return params.to - params.from
        })
        .filter((span) => span > 0)
      expect(spans.filter((span) => span > 0)).toEqual(
        expect.arrayContaining([30])
      )
      // 只有一个窗口：不应再出现 900s 的 15 分钟请求。
      expect(spans).not.toContain(15 * 60)
    })
    expect(screen.getByText('2.0k tok/s')).toBeInTheDocument()
  })

  it('shows a readable error and retry action', async () => {
    mockedGet.mockRejectedValue(new Error('boom'))
    renderConsolePage(<ChannelSpeedPanel />)

    expect(
      await screen.findByText('Channel speed is unavailable')
    ).toBeInTheDocument()
    await waitFor(() => {
      expect(screen.getByRole('button', { name: 'Retry' })).toBeInTheDocument()
    })
  })
})
