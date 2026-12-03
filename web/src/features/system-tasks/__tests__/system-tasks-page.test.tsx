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
import { cleanup, screen, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { afterEach, expect, test, vi } from 'vitest'

import type { SystemTask } from '@/features/system-settings/types'
import { renderPage as renderConsolePage } from '@/test-utils/render-page'

import { SystemTasks } from '../index'

vi.mock('@/features/system-settings/api', () => ({
  listSystemTasks: vi.fn(),
}))

async function listSystemTasksMock() {
  const { listSystemTasks } = await import('@/features/system-settings/api')
  return vi.mocked(listSystemTasks)
}

function makeTask(overrides: Partial<SystemTask> = {}): SystemTask {
  return {
    id: 1,
    task_id: 'task-1',
    type: 'log_cleanup',
    status: 'running',
    state: { progress: 40 },
    created_at: 1,
    updated_at: 1,
    ...overrides,
  }
}

function renderPage() {
  return renderConsolePage(<SystemTasks />, { path: '/logs/tasks' }).client
}

afterEach(() => {
  cleanup()
})

// ui-spec §6.10：系统任务页标题为「系统任务」，不出现 "Root" 徽标与角色门。
test('renders the system tasks page without a title block or Root badge', async () => {
  const mock = await listSystemTasksMock()
  mock.mockResolvedValue([])

  renderPage()

  expect(await screen.findByText('No system tasks yet.')).toBeVisible()
  // 页面标题块已全站取消（2026-12-03）；标题只作为分节文案存在。
  expect(
    screen.queryByRole('heading', { level: 2, name: 'System tasks' })
  ).toBeNull()
  expect(screen.queryByText('Root')).not.toBeInTheDocument()
  expect(screen.queryByText('System Info')).not.toBeInTheDocument()
})

// ui-spec §6.10：任务面板分活跃/历史两节；活跃任务进度可见。
test('splits active and historical tasks into separate sections', async () => {
  const mock = await listSystemTasksMock()
  mock.mockResolvedValue([
    makeTask({ task_id: 'active-1', status: 'running' }),
    makeTask({ task_id: 'done-1', status: 'succeeded', state: {} }),
  ])

  renderPage()

  // 「Active Tasks」现在是常驻头部（刷新按钮同行）；用历史区等待数据落地。
  expect(await screen.findByText('Task History')).toBeVisible()
  expect(screen.getByText('Active Tasks')).toBeVisible()
  expect(screen.getByText('40%')).toBeVisible()
})

// ui-spec §6.10：采用上游 task-logs 的详细形态，详情展开 payload/state/result/error。
test('opens the task details dialog with payload, state, result and error', async () => {
  const mock = await listSystemTasksMock()
  mock.mockResolvedValue([
    makeTask({
      task_id: 'cleanup-9',
      status: 'failed',
      payload: { target_timestamp: 1700000000, batch_size: 500 },
      state: { processed: 250, progress: 50 },
      result: { deleted_count: 250 },
      error: 'database is locked',
    }),
  ])

  renderPage()
  const user = userEvent.setup()
  await user.click(await screen.findByRole('button', { name: 'View details' }))

  const dialog = await screen.findByRole('dialog', { name: 'Task Details' })
  expect(within(dialog).getByText('Payload')).toBeVisible()
  expect(within(dialog).getByText('State')).toBeVisible()
  expect(within(dialog).getByText('Result')).toBeVisible()
  expect(within(dialog).getByText('database is locked')).toBeVisible()
  expect(within(dialog).getByText(/target_timestamp/)).toBeVisible()
})

// ui-spec §6.10：task-plugins 子系统已删，任务详情不得出现 plugin/作者/厂商。
test('task details never mention plugins, authors or vendors', async () => {
  const mock = await listSystemTasksMock()
  mock.mockResolvedValue([
    makeTask({
      task_id: 'cleanup-1',
      status: 'succeeded',
      payload: { batch_size: 100 },
    }),
  ])

  renderPage()
  const user = userEvent.setup()
  await user.click(await screen.findByRole('button', { name: 'View details' }))

  const dialog = await screen.findByRole('dialog', { name: 'Task Details' })
  for (const forbidden of ['Plugin', 'Plugin author', 'Vendor']) {
    expect(within(dialog).queryByText(forbidden)).toBeNull()
  }
})
