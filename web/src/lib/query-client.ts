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
import { MutationCache, QueryCache, QueryClient } from '@tanstack/react-query'

import { handleServerError } from './handle-server-error'
import {
  getServerErrorStatus,
  isServerErrorCancelled,
} from './server-error-message'

interface ErrorNotificationMeta extends Record<string, unknown> {
  /** Disable automatic notifications when a caller presents the failure itself. */
  errorToast?: boolean
}

declare module '@tanstack/react-query' {
  interface Register {
    queryMeta: ErrorNotificationMeta
    mutationMeta: ErrorNotificationMeta
  }
}

export function createAppQueryClient(
  onInternalServerError?: () => void
): QueryClient {
  return new QueryClient({
    defaultOptions: {
      queries: {
        retry: (failureCount, error) => {
          // 开发环境保持快速失败；最多重试 3 次。
          if (import.meta.env.DEV || failureCount >= 3) return false
          // 主动取消不是失败，不应重试。
          if (isServerErrorCancelled(error)) return false
          const status = getServerErrorStatus(error)
          // 无 HTTP 状态码：网络错误、超时、连接被拒等暂态失败，值得重试。
          if (status == null) return true
          // 5xx 与 429（限流）可恢复；其余 4xx 是确定性失败，立即交给调用方。
          return status >= 500 || status === 429
        },
        refetchOnWindowFocus: false,
        staleTime: 10 * 1000,
      },
    },
    mutationCache: new MutationCache({
      onError: (error, _variables, _context, mutation) => {
        // A mutation-specific callback owns its fallback or inline error state.
        if (mutation.meta?.errorToast !== false && !mutation.options.onError) {
          handleServerError(error)
        }
      },
    }),
    queryCache: new QueryCache({
      onError: (error, query) => {
        const inlineError = query.meta?.errorToast === false
        if (!inlineError) handleServerError(error)
        // 健康页等把错误内联展示的查询（meta.errorToast=false）即使后台刷新
        // 失败，也不能把整页踢到 /500；它们自己会渲染 ErrorState。
        if (!inlineError && getServerErrorStatus(error) === 500) {
          onInternalServerError?.()
        }
      },
    }),
  })
}
