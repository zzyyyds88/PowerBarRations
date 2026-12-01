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
import { beforeEach, expect, it, vi } from 'vitest'

import { api } from '@/lib/api'

import { getApiKeys, listAllApiKeys } from '../api'

vi.mock('@/lib/api', () => ({
  api: {
    get: vi.fn(),
    put: vi.fn(),
    post: vi.fn(),
    delete: vi.fn(),
  },
}))

beforeEach(() => {
  vi.clearAllMocks()
})

it('walks every cursor page instead of silently dropping keys past the first page', async () => {
  vi.mocked(api.get).mockImplementation(async (_url: string, config) => {
    const cursor = (config?.params as { cursor?: string } | undefined)?.cursor
    if (!cursor) {
      return {
        data: {
          items: [
            { id: 1, name: 'alpha', enabled: true },
            { id: 2, name: 'beta', enabled: true },
          ],
          next_cursor: 'page-2',
        },
      } as never
    }
    return {
      data: {
        items: [{ id: 3, name: 'gamma', enabled: false }],
        next_cursor: null,
      },
    } as never
  })

  const keys = await listAllApiKeys()

  expect(keys.map((key) => key.name)).toEqual(['alpha', 'beta', 'gamma'])
  // 每页都带 limit=200（api-spec §2.5 上限），第二页带 cursor。
  const calls = vi.mocked(api.get).mock.calls
  expect(calls).toHaveLength(2)
  expect((calls[0][1]?.params as { limit?: number } | undefined)?.limit).toBe(
    200
  )
  expect((calls[1][1]?.params as { cursor?: string } | undefined)?.cursor).toBe(
    'page-2'
  )
})

it('getApiKeys returns the full list so playground and chat see the same keys', async () => {
  vi.mocked(api.get).mockResolvedValue({
    data: {
      items: [
        { id: 1, name: 'alpha', enabled: true },
        { id: 2, name: 'beta', enabled: true },
      ],
      next_cursor: null,
    },
  } as never)

  const result = await getApiKeys({ p: 1, size: 1 })

  // 即便调用方传了 size=1，全量入口也不会截断成第一条。
  expect(result.data?.items.map((key) => key.name)).toEqual(['alpha', 'beta'])
  expect(result.data?.total).toBe(2)
})
