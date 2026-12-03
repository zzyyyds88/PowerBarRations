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
import { Plus } from 'lucide-react'
import { useTranslation } from 'react-i18next'

import { DataTableEmptyActionProvider } from '@/components/data-table'
import { ConsolePage } from '@/components/layout'
import { Button } from '@/components/ui/button'

import { ModelsDialogs } from './components/models-dialogs'
import { ModelsPrimaryButtons } from './components/models-primary-buttons'
import { ModelsProvider, useModels } from './components/models-provider'
import { ModelsRoleHint } from './components/models-role-hint'
import { ModelsTable } from './components/models-table'

/** 目录空态复用页头的「新建模型」；对话框状态仍由 ModelsProvider 拥有。 */
function ModelsTableWithEmptyAction() {
  const { t } = useTranslation()
  const { setOpen, setCurrentRow } = useModels()

  return (
    <DataTableEmptyActionProvider
      action={
        <Button
          size='sm'
          onClick={() => {
            setCurrentRow(null)
            setOpen('create-model')
          }}
        >
          <Plus className='size-4' aria-hidden='true' />
          {t('Add Model')}
        </Button>
      }
    >
      <ModelsTable />
    </DataTableEmptyActionProvider>
  )
}

function ModelsContent({ embedded = false }: { embedded?: boolean }) {
  const { t } = useTranslation()

  // 嵌入系统设置（模型与路由 → 模型目录，2026-12-02）：设置页已提供页头与分节，
  // 这里只给动作、提示与表格，不再套一层 ConsolePage；表格自身限高滚动，
  // 避免把设置页拉成无限长。
  if (embedded) {
    return (
      <>
        <div className='flex flex-col gap-3'>
          <div className='flex flex-wrap items-center justify-between gap-2'>
            <ModelsRoleHint />
            <ModelsPrimaryButtons />
          </div>
          <div className='border-border/70 max-h-[60vh] overflow-auto rounded-md border'>
            <ModelsTableWithEmptyAction />
          </div>
        </div>

        <ModelsDialogs />
      </>
    )
  }

  return (
    <>
      <ConsolePage
        title={t('Model catalog')}
        description={t(
          'Model metadata, match rules and the channels that declare them.'
        )}
        fixedContent
      >
        <div className='flex h-full min-h-0 flex-col gap-3'>
          {/* 动作与说明同一行：标题块移除后不再单独拉一条空操作带。 */}
          <div className='flex flex-wrap items-center justify-between gap-2'>
            <ModelsRoleHint />
            <ModelsPrimaryButtons />
          </div>
          <div className='min-h-0 flex-1'>
            <ModelsTableWithEmptyAction />
          </div>
        </div>
      </ConsolePage>

      <ModelsDialogs />
    </>
  )
}

export function Models({ embedded = false }: { embedded?: boolean } = {}) {
  return (
    <ModelsProvider>
      <ModelsContent embedded={embedded} />
    </ModelsProvider>
  )
}
