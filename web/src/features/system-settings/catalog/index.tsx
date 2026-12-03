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
import { Models } from '@/features/models'

/**
 * 模型目录是系统设置里的**独立子项**（2026-12-03 用户裁决）：它是数据面而不是
 * 模型配置表单，因此不进「模型设置」的分节页签，单独占一个设置路由。
 */
export function ModelCatalogSettings() {
  const { t } = useTranslation()
  return (
    <ConsolePage title={t('Model catalog')}>
      <Models embedded />
    </ConsolePage>
  )
}
