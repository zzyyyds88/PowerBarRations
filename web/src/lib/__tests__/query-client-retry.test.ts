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
import { AxiosError } from 'axios'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'

import { createAppQueryClient } from '@/lib/query-client'

// QueryClient 的默认重试策略：只对"可能是暂态"的失败重试
// （无状态码 = 网络/超时、5xx、429）；4xx 立即失败，不浪费一次往返。
// 开发环境刻意快速失败，因此这里显式关闭 DEV 以验证生产策略。

beforeEach(() => {
  vi.stubEnv('DEV', false)
})

afterEach(() => {
  vi.unstubAllEnvs()
})

function httpError(status: number): AxiosError {
  return new AxiosError(
    'HTTP error',
    'ERR_BAD_RESPONSE',
    undefined,
    undefined,
    {
      data: { error: { code: 'x', message: 'boom' } },
      status,
      statusText: 'Error',
      headers: {},
      config: { headers: {} as never },
    }
  )
}

async function attemptsFor(failure: unknown): Promise<number> {
  const client = createAppQueryClient()
  const queryFn = vi.fn(async () => {
    throw failure
  })
  await client
    .fetchQuery({
      queryKey: ['retry-policy', String(Math.random())],
      queryFn,
      retryDelay: 0,
    })
    .catch(() => undefined)
  client.clear()
  return queryFn.mock.calls.length
}

it('retries transient failures (5xx, 429 and network errors)', async () => {
  expect(await attemptsFor(httpError(503))).toBeGreaterThan(1)
  expect(await attemptsFor(httpError(429))).toBeGreaterThan(1)
  expect(
    await attemptsFor(new AxiosError('offline', 'ERR_NETWORK'))
  ).toBeGreaterThan(1)
})

it('fails fast on deterministic 4xx failures', async () => {
  expect(await attemptsFor(httpError(400))).toBe(1)
  expect(await attemptsFor(httpError(404))).toBe(1)
  expect(await attemptsFor(httpError(401))).toBe(1)
  expect(await attemptsFor(httpError(403))).toBe(1)
})
