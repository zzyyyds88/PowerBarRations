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
import { SearchIcon } from 'lucide-react'
import { useTranslation } from 'react-i18next'

import { useSearch } from '@/context/search-context'
import { cn } from '@/lib/utils'

import { Button } from './ui/button'

type SearchProps = {
  className?: string
  type?: React.HTMLInputTypeAttribute
  placeholder?: string
}

/**
 * Global search trigger (ui-spec §5/§10): icon only at every breakpoint.
 * The accessible name lives in `aria-label`; the ⌘K shortcut is surfaced
 * through `title` so the trigger keeps a single square footprint.
 */
export function Search({ className = '', placeholder }: SearchProps) {
  const { t } = useTranslation()
  const { setOpen } = useSearch()
  const resolvedPlaceholder = placeholder ?? t('Search')
  return (
    <Button
      variant='outline'
      size='icon-sm'
      className={cn('text-muted-foreground shrink-0', className)}
      onClick={() => setOpen(true)}
      aria-label={resolvedPlaceholder}
      title={`${resolvedPlaceholder} (⌘${t('K')})`}
    >
      <SearchIcon aria-hidden='true' size={16} />
    </Button>
  )
}
