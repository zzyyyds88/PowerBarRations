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
import { useState, type ReactNode } from 'react'

import { cn } from '@/lib/utils'

import { Main } from './main'
import { PageFooterProvider } from './page-footer'

export type ConsolePageProps = {
  title: ReactNode
  /** One line, ≤ ~75 characters. Keep it actionable, not decorative. */
  description?: ReactNode
  actions?: ReactNode
  tabs?: ReactNode
  breadcrumb?: ReactNode
  fixedContent?: boolean
  stackActionsOnMobile?: boolean
  /**
   * Omit the slim toolbar entirely (no actions/tabs strip). Pages without
   * page-level actions need nothing: the shell no longer renders a
   * title/description block anywhere (2026-12-03 用户裁决).
   */
  headerless?: boolean
  children: ReactNode
}

/**
 * The single console page shell (ui-spec §5/§11).
 *
 * Every console destination renders through this component. There is **no
 * page title block** (2026-12-03 用户裁决): `title`/`description` stay in the
 * props for document metadata but are not drawn. Only a slim actions/tabs
 * strip renders, and only when a page actually passes actions or tabs; it is
 * followed by the single scrolling content region. Do not add another
 * implementation.
 *
 * Layout tokens come from `theme.css` (`px-page`, `py-…`, `text-title`, …)
 * so the shell stays the only place that decides page rhythm.
 *
 * PageFooterProvider and the footer portal are mandatory: DataTablePage sends
 * pagination through the portal. Dropping them silently removes pagination.
 */
export function ConsolePage(props: ConsolePageProps) {
  const [footerContainer, setFooterContainer] = useState<HTMLDivElement | null>(
    null
  )

  return (
    <PageFooterProvider container={footerContainer}>
      <Main>
        {!props.headerless && (props.actions != null || props.tabs != null) && (
          <div className='px-page max-sm:px-page-mobile shrink-0 pt-3'>
            {props.actions != null && (
              <div className='flex flex-wrap items-center justify-end gap-1.5 max-sm:justify-start'>
                {props.actions}
              </div>
            )}
            {props.tabs != null && (
              <div className='mt-2 min-w-0'>{props.tabs}</div>
            )}
          </div>
        )}

        <div
          className={cn(
            'min-h-0 flex-1 px-page max-sm:px-page-mobile',
            props.actions != null || props.tabs != null
              ? 'pt-3 pb-page'
              : 'py-page',
            props.fixedContent ? 'overflow-hidden' : 'overflow-auto'
          )}
        >
          {props.children}
        </div>

        <div
          ref={setFooterContainer}
          className='bg-background px-page max-sm:px-page-mobile shrink-0 border-t py-2 empty:hidden'
        />
      </Main>
    </PageFooterProvider>
  )
}
