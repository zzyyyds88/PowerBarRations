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
import { useQuery } from '@tanstack/react-query'
import { useTranslation } from 'react-i18next'

import { DataTablePage, useDataTable } from '@/components/data-table'
import { ErrorState } from '@/components/error-state'
import { useMediaQuery } from '@/hooks'
import { usePageUrlState } from '@/hooks/use-page-url-state'
import { useTableUrlState } from '@/hooks/use-table-url-state'

import { getModels, searchModels } from '../api'
import { DEFAULT_PAGE_SIZE } from '../constants'
import { modelsQueryKeys } from '../lib'
import { DataTableBulkActions } from './data-table-bulk-actions'
import { useModelsColumns } from './models-columns'

// 模型页 = 单一平面的模型目录（ui-spec §6.3）：四列且没有分区 Tab，
// 因此不再提供「展示策略 / 同步策略」筛选（对应列已删除）。

export function ModelsTable() {
  const { t } = useTranslation()
  const isMobile = useMediaQuery('(max-width: 640px)')
  const { search, navigate } = usePageUrlState()

  // URL state management
  const {
    globalFilter,
    onGlobalFilterChange,
    columnFilters,
    onColumnFiltersChange,
    pagination,
    onPaginationChange,
    ensurePageInRange,
  } = useTableUrlState({
    search,
    navigate,
    pagination: {
      defaultPage: 1,
      defaultPageSize: isMobile ? 10 : DEFAULT_PAGE_SIZE,
    },
    globalFilter: { enabled: true, key: 'filter' },
  })

  const shouldSearch = Boolean(globalFilter?.trim())

  // Fetch models data
  // eslint-disable-next-line @tanstack/query/exhaustive-deps
  const { data, isLoading, isFetching, isError, error, refetch } = useQuery({
    queryKey: modelsQueryKeys.list({
      include_channel_models: true,
      keyword: globalFilter,
      p: pagination.pageIndex + 1,
      page_size: pagination.pageSize,
    }),
    queryFn: async () => {
      // 基座面列表仍返回 {items,total,...}（分页参数由请求端控制）。
      if (shouldSearch) {
        return searchModels({
          include_channel_models: true,
          keyword: globalFilter,
          p: pagination.pageIndex + 1,
          page_size: pagination.pageSize,
        })
      }
      return getModels({
        include_channel_models: true,
        p: pagination.pageIndex + 1,
        page_size: pagination.pageSize,
      })
    },
  })

  const models = data?.items || []
  const totalCount = data?.total || 0

  // Columns configuration
  const columns = useModelsColumns(models)

  // React Table instance
  const { table } = useDataTable({
    data: models,
    getRowId: (model) =>
      model.id > 0 ? `metadata:${model.id}` : `channel:${model.model_name}`,
    columns,
    totalCount,
    // 列集合保持完整（上下文窗口是可编辑档案的一部分）；不压列宽、不钉列，
    // 窄屏交给横向滚动，避免把列挤成 30px 的窄条。
    initialColumnVisibility: {},
    columnFilters,
    pagination,
    globalFilter,
    enableRowSelection: true,
    onColumnFiltersChange,
    onPaginationChange,
    onGlobalFilterChange,
    manualPagination: true,
    manualFiltering: true,
    ensurePageInRange,
  })

  if (isError) {
    return (
      <ErrorState description={error?.message} onRetry={() => void refetch()} />
    )
  }

  return (
    <DataTablePage
      showMobileBulkActions
      mobileProps={{ enableRowSelection: true }}
      table={table}
      columns={columns}
      isLoading={isLoading}
      isFetching={isFetching}
      emptyTitle={t('No Models Found')}
      emptyDescription={
        shouldSearch
          ? t('Try adjusting your search')
          : t('No models available. Create your first model to get started.')
      }
      skeletonKeyPrefix='model-skeleton'
      applyHeaderSize
      // 不启用 wrap：列宽有明确 size/minSize，交给横向滚动而不是把 9 列压成
      // 30px 的窄条（窄屏/缩放时表格会“变形”）。
      // 也不钉左右列：固定列在横向溢出时会盖住中间的 BOUND CHANNELS 等列，
      // 看起来像错位；普通横向滚动能保证表头与单元格始终对齐。
      toolbarProps={{
        searchPlaceholder: t('Filter by model name...'),
        searchDebounceMs: 500,
      }}
      bulkActions={<DataTableBulkActions table={table} />}
    />
  )
}
