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
/*
实时路由卡（已迁入概览）：车道选择、当前成员/限流倒计时、最近请求 attempts 链。
HTTP 与 SSE 是可控边界；卡片逻辑、查询与渲染走真实实现。
*/
import dayjs from 'dayjs'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { api } from '@/lib/api'
import { renderPage as renderConsolePage } from '@/test-utils/render-page'

import { LiveRoutingCard } from '../components/live-routing-card'

vi.mock('@/lib/api', () => ({
  api: {
    get: vi.fn(),
    post: vi.fn(),
    put: vi.fn(),
    delete: vi.fn(),
  },
  getFreshAuthHeaders: vi.fn(async () => ({})),
}))

vi.mock('@/lib/route-events', async (importOriginal) => {
  const mod = (await importOriginal()) as typeof import('@/lib/route-events')
  return {
    ...mod,
    openRouteEventStream: vi.fn(() => ({ close: vi.fn() })),
  }
})

const mockedGet = vi.mocked(api.get)
const mockedPost = vi.mocked(api.post)

const LANES = [
  {
    name: 'lane-a',
    enabled: true,
    mode: 'failover',
    active_member: '',
    orphan_member_count: 0,
    members: [
      {
        channel: 'alpha',
        model: 'model',
        upstream_model: 'model',
        priority: 10,
        enabled: true,
        channel_enabled: true,
      },
      {
        channel: 'beta',
        model: 'model',
        upstream_model: 'model',
        priority: 5,
        enabled: true,
        channel_enabled: true,
      },
    ],
  },
  {
    name: 'lane-b',
    enabled: true,
    mode: 'failover',
    active_member: '',
    orphan_member_count: 0,
    members: [
      {
        channel: 'gamma',
        model: 'model',
        upstream_model: 'model',
        priority: 10,
        enabled: true,
        channel_enabled: true,
      },
    ],
  },
]

const HEALTH = {
  'lane-a': {
    lane: 'lane-a',
    source: 'explicit',
    mode: 'failover',
    current_member: 'alpha/model',
    probe_member: '',
    affinity: null,
    members: [
      {
        member: 'alpha/model',
        channel: 'alpha',
        upstream_model: 'model',
        circuit: 'closed',
        consecutive_failures: 0,
        failure_score: 0,
        rolling_success_rate: 1,
        cooldown_until: null,
        circuit_open_until: null,
        current: true,
        probing: false,
        available: true,
        enabled: true,
      },
      {
        member: 'beta/model',
        channel: 'beta',
        upstream_model: 'model',
        circuit: 'closed',
        consecutive_failures: 0,
        failure_score: 0,
        rolling_success_rate: 0,
        cooldown_until: null,
        paced_until: dayjs().add(30, 'second').toISOString(),
        circuit_open_until: null,
        last_error_kind: 'soft_rate_limit',
        current: false,
        probing: false,
        available: true,
        enabled: true,
      },
    ],
  },
  'lane-b': {
    lane: 'lane-b',
    source: 'explicit',
    mode: 'failover',
    current_member: '',
    probe_member: '',
    affinity: null,
    members: [
      {
        member: 'gamma/model',
        channel: 'gamma',
        upstream_model: 'model',
        circuit: 'closed',
        consecutive_failures: 0,
        failure_score: 0,
        rolling_success_rate: 1,
        cooldown_until: null,
        circuit_open_until: null,
        current: false,
        probing: false,
        available: true,
        enabled: true,
      },
    ],
  },
}

const STATS = [
  {
    bucket_ts: 1790000000,
    group: 'lane-a',
    requests: 8,
    successes: 7,
    prompt_tokens: 0,
    completion_tokens: 0,
    estimated_cost: 0,
  },
  {
    bucket_ts: 1790000000,
    group: 'lane-b',
    requests: 2,
    successes: 2,
    prompt_tokens: 0,
    completion_tokens: 0,
    estimated_cost: 0,
  },
]

const LOG = {
  id: 1,
  ts: dayjs().toISOString(),
  lane: 'lane-a',
  request_model: 'lane-a',
  route_source: 'explicit',
  channel: 'alpha',
  channel_id: 1,
  upstream_model: 'model',
  key_name: 'mock-key',
  token_id: 1,
  user_id: 1,
  username: '',
  type: 1,
  ip: '',
  inbound_format: 'openai',
  success: true,
  http_status: 200,
  error_kind: '',
  error_summary: '',
  prompt_tokens: 1,
  completion_tokens: 2,
  cache_read_tokens: 0,
  cache_write_tokens: 0,
  reasoning_tokens: 0,
  ttft_ms: 100,
  total_ms: 1200,
  is_stream: true,
  attempts: [
    {
      attempt_num: 1,
      member: 'alpha/model',
      status: 'success',
      duration_ms: 1200,
    },
  ],
  total_attempts: 1,
  estimated_cost: 0,
}

const RANGE = { from: 1790000000, to: 1790086400, key: '24h' }

// 30s 输出速度：alpha 有流量（50000/30 ≈ 1.7k tok/s），beta 窗口内 0 请求（显示 —）。
const SPEED = [
  {
    channel: 'alpha',
    enabled: true,
    requests: 100,
    successes: 100,
    failures: 0,
    success_rate: 1,
    output_tokens_per_second: 50000 / 30,
  },
  {
    channel: 'beta',
    enabled: true,
    requests: 0,
    successes: 0,
    failures: 0,
    success_rate: 0,
    output_tokens_per_second: 0,
  },
]

function stubCard(options: { lanes?: unknown[] } = {}) {
  mockedGet.mockImplementation(async (url: string) => {
    if (url === '/api/v1/lane-summaries') {
      return { data: { items: options.lanes ?? LANES } } as never
    }
    if (url === '/api/channel-speed') {
      return { data: { from: 1, to: 2, items: SPEED } } as never
    }
    if (url === '/api/stats') {
      return {
        data: { granularity: 'hour', group_by: 'lane', items: STATS },
      } as never
    }
    if (url.startsWith('/api/v1/lanes/') && url.endsWith('/health')) {
      const name = decodeURIComponent(
        url.slice('/api/v1/lanes/'.length, -'/health'.length)
      )
      return { data: HEALTH[name as keyof typeof HEALTH] } as never
    }
    if (url.startsWith('/api/v1/lanes/')) {
      return {
        data: { mode: 'failover', active_member: '', config: {} },
      } as never
    }
    if (url === '/api/v1/logs') {
      return { data: { items: [LOG], next_cursor: null } } as never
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

describe('实时路由卡', () => {
  it('renders current/cooldown states, recent attempts and lane switching', async () => {
    stubCard()
    const onLaneChange = vi.fn()
    renderConsolePage(
      <LiveRoutingCard
        range={RANGE}
        lane='lane-a'
        onLaneChange={onLaneChange}
      />,
      { path: '/overview' }
    )

    expect(await screen.findByText('Live routing')).toBeInTheDocument()
    expect(await screen.findByText('Current member')).toBeInTheDocument()
    // 状态话术统一为短标签 + 紧凑时长（`Rate limited` + `30s`），不再拼句子。
    expect(screen.getByText(/Rate limited/)).toBeInTheDocument()
    expect(screen.getByText(/^\d+s$/)).toBeInTheDocument()
    expect(screen.queryByText(/left/)).not.toBeInTheDocument()
    // 速度同时出现在车道行（本车道合计）与成员卡（单渠道）。
    expect(screen.getAllByText('1.7k tok/s').length).toBeGreaterThanOrEqual(2)
    // 2026-12-02 版式重做：页脚换成「实时请求」列表 + 「路由故事」两段。
    expect(
      await screen.findByText('How the last request was routed')
    ).toBeInTheDocument()
    // 密钥名同时出现在请求列表行与路由故事里，断言存在而非唯一。
    expect(screen.getAllByText('mock-key').length).toBeGreaterThan(0)

    await userEvent
      .setup()
      .click(screen.getByRole('button', { name: /lane-b/ }))
    expect(onLaneChange).toHaveBeenCalledWith('lane-b')
  })

  it('shows the empty state when no lanes exist', async () => {
    stubCard({ lanes: [] })
    renderConsolePage(<LiveRoutingCard range={RANGE} />, { path: '/overview' })

    expect(await screen.findByText('No lanes yet')).toBeInTheDocument()
    expect(
      screen.getByRole('link', { name: 'Open routing' })
    ).toBeInTheDocument()
  })

  it('probes the selected lane from the card header', async () => {
    stubCard()
    mockedPost.mockResolvedValue({
      data: { lane: 'lane-a', probed: 2, penalty_cleared: { members: 1 } },
    } as never)
    renderConsolePage(<LiveRoutingCard range={RANGE} lane='lane-a' />, {
      path: '/overview',
    })
    await screen.findByText('Current member')

    await userEvent
      .setup()
      .click(screen.getByRole('button', { name: 'Probe now' }))
    await waitFor(() => {
      expect(mockedPost).toHaveBeenCalledWith('/api/v1/lanes/lane-a/probe')
    })
  })

  it('renders the page title once, in the topology card header', async () => {
    stubCard()
    const { container } = renderConsolePage(<LiveRoutingCard range={RANGE} />, {
      path: '/live-routing',
    })

    expect(await screen.findByText('Current member')).toBeInTheDocument()
    expect(
      screen.getAllByRole('heading', { name: 'Live routing' })
    ).toHaveLength(1)
    expect(screen.getByText(/^(Live|Polling)$/)).toBeInTheDocument()
    // 卡片标题与 Live 徽章/车道数/当前车道同一行。
    expect(
      container.querySelector('section[aria-label="Live routing"] h2')
    ).not.toBeNull()
  })

  it('stacks story above a full-width request list', async () => {
    stubCard()
    const { container } = renderConsolePage(
      <LiveRoutingCard range={RANGE} lane='lane-a' />,
      { path: '/overview' }
    )
    await screen.findByText('Current member')

    // 拓扑区完整展示、不封顶：不再有内滚窗口裁掉成员行。
    expect(screen.getByRole('button', { name: /lane-a/ })).toBeInTheDocument()
    expect(container.querySelector('[data-topology-scroll]')).toBeNull()

    const story = container.querySelector(
      'section[aria-label^="How the last request"]'
    )
    const requests = container.querySelector('section[aria-label="Requests"]')
    const storyEl = story as Element
    const requestsEl = requests as Element
    expect(story).not.toBeNull()
    expect(requests).not.toBeNull()
    // 故事在请求列表之前（DOM 顺序），且不再有左右分栏网格。
    expect(
      storyEl.compareDocumentPosition(requestsEl) &
        Node.DOCUMENT_POSITION_FOLLOWING
    ).toBeTruthy()
    expect(container.querySelector('[data-live-detail-grid]')).toBeNull()
    // 请求列表容器回到全宽（父级不是两列 grid）。
    expect(requests?.parentElement?.className).not.toContain('grid')
    // 故事区是卡内分段，没有独立卡片边框。
    expect(story?.className).toContain('border-t')
    expect(story?.className).not.toContain('rounded-xl')
  })

  it('flattens lanes and members so switching lanes only changes highlight', async () => {
    stubCard()
    const first = renderConsolePage(
      <LiveRoutingCard range={RANGE} lane='lane-a' />,
      { path: '/overview' }
    )
    expect(await screen.findByText('Current member')).toBeInTheDocument()

    // 车道平铺：两条车道各一行，顺序只在自己的行内（lane-a: alpha→beta）。
    expect(
      first.container
        .querySelector('[data-lane-row="lane-a"]')
        ?.getAttribute('aria-pressed')
    ).toBe('true')
    expect(
      first.container
        .querySelector('[data-lane-row="lane-b"]')
        ?.getAttribute('aria-pressed')
    ).toBe('false')
    const orders = [
      ...first.container.querySelectorAll(
        '[data-lane-row="lane-a"] [data-lane-order]'
      ),
    ].map((el) => el.getAttribute('data-lane-order'))
    expect(orders).toEqual(['1', '2'])

    // 成员平铺：3 个成员只出现一次；lane-b 独有成员压暗但状态照常展示。
    const members = [
      ...first.container.querySelectorAll<HTMLElement>('[data-member]'),
    ]
    expect(members.map((el) => el.getAttribute('data-member'))).toEqual([
      'alpha/model',
      'beta/model',
      'gamma/model',
    ])
    expect(members.map((el) => el.hasAttribute('data-dimmed'))).toEqual([
      false,
      false,
      true,
    ])
    // 固定行高是平铺卡不抖动的前提。
    for (const row of members) {
      expect(row.style.minHeight).toBe('62px')
    }
    first.unmount()

    const second = renderConsolePage(
      <LiveRoutingCard range={RANGE} lane='lane-b' />,
      { path: '/overview' }
    )
    // 切换后 alpha 仍按共享状态展示（只是压暗），所以 Ready 可能不止一处。
    expect((await screen.findAllByText('Ready')).length).toBeGreaterThan(0)
    const membersB = [
      ...second.container.querySelectorAll<HTMLElement>('[data-member]'),
    ]
    // 切换车道前后成员数量、顺序完全一致：只换高亮，不重排、不伸缩。
    expect(membersB.map((el) => el.getAttribute('data-member'))).toEqual([
      'alpha/model',
      'beta/model',
      'gamma/model',
    ])
    expect(membersB.map((el) => el.hasAttribute('data-dimmed'))).toEqual([
      true,
      true,
      false,
    ])
    expect(
      second.container
        .querySelector('[data-lane-row="lane-b"]')
        ?.getAttribute('aria-pressed')
    ).toBe('true')
  })
})
