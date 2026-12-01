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
import { createFileRoute, redirect, useRouter } from '@tanstack/react-router'
import { useTranslation } from 'react-i18next'

import { ErrorState } from '@/components/error-state'
import { AuthenticatedLayout } from '@/components/layout'
import { resolveAuthentication } from '@/lib/auth-session'
import { useAuthStore } from '@/stores/auth-store'

/**
 * 会话校验暂时失败（断网、5xx、429）时的可重试错误页。
 *
 * 这类失败不是"未登录"：不能把人踢到 /sign-in（登出会丢掉深链与浏览器会话
 * Cookie 语义）。invalidate 会重新执行本路由的 beforeLoad，URL 保持不变，
 * 恢复后直接回到原页面。
 */
function AuthenticationUnavailable() {
  const { t } = useTranslation()
  const router = useRouter()

  return (
    <div className='flex min-h-svh items-center justify-center p-6'>
      <ErrorState
        className='w-full max-w-md'
        title={t('Failed to load')}
        description={t('Please try again later.')}
        onRetry={() => {
          void router.invalidate()
        }}
      />
    </div>
  )
}

export const Route = createFileRoute('/_authenticated')({
  beforeLoad: async ({ location }) => {
    // PBR：会话是 HttpOnly Cookie，前端以 /api/v1/auth/session 的查询结果为准。
    // resolveAuthentication 命中后会把合成的 bundle 写入 store（user/accessToken 非空）。
    const outcome = await resolveAuthentication()

    // 网络/服务端暂时不可用：保留深链，渲染可重试错误页。
    // 只有 anonymous / stale / 401（含 out_of_sync）才说明会话真的无效，跳登录。
    if (outcome.kind === 'transient_error') {
      throw new Error('Authentication check is temporarily unavailable', {
        cause: outcome.error,
      })
    }

    const { auth } = useAuthStore.getState()

    if (!auth.user || !auth.accessToken) {
      throw redirect({
        to: '/sign-in',
        search: { redirect: location.href },
      })
    }
  },
  component: AuthenticatedLayout,
  errorComponent: AuthenticationUnavailable,
})
