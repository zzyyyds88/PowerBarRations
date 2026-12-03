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
import { createFileRoute, redirect } from '@tanstack/react-router'

/**
 * 控制台内容设置已并入「站点与品牌」：首页内容、页脚、关于与用户协议都在
 * Site & Branding 的站点信息分节。旧书签 / 旧链接一律落到那里，不留 404。
 */
export const Route = createFileRoute('/_authenticated/system-settings/content')(
  {
    beforeLoad: () => {
      throw redirect({
        to: '/system-settings/site/$section',
        params: { section: 'system-info' },
      })
    },
  }
)
