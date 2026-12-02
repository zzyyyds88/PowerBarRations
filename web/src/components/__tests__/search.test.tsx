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
import { render, screen } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { describe, expect, it, vi } from 'vitest'

import { Search } from '@/components/search'
import { SearchContext } from '@/context/search-context'

// ui-spec §10：搜索按钮在任何断点都只显示图标，名字进 aria-label，
// ⌘K 提示进 title（不再有可见占位文字与 kbd 徽标）。

function renderSearch(placeholder?: string) {
  const setOpen = vi.fn()
  render(
    <SearchContext.Provider value={{ open: false, setOpen }}>
      <Search placeholder={placeholder} />
    </SearchContext.Provider>
  )
  return { setOpen }
}

describe('search trigger', () => {
  it('is icon-only with an accessible name and no visible label', () => {
    renderSearch()

    const button = screen.getByRole('button', { name: 'Search' })
    expect(button.querySelector('span')).toBeNull()
    expect(button.querySelector('kbd')).toBeNull()
    expect(button.querySelector('svg')).not.toBeNull()
  })

  it('keeps the ⌘K shortcut hint in title', () => {
    renderSearch()

    expect(screen.getByRole('button', { name: 'Search' })).toHaveAttribute(
      'title',
      'Search (⌘K)'
    )
  })

  it('opens the command menu on click', async () => {
    const user = userEvent.setup()
    const { setOpen } = renderSearch()

    await user.click(screen.getByRole('button', { name: 'Search' }))
    expect(setOpen).toHaveBeenCalledWith(true)
  })

  it('uses an explicit placeholder as the accessible name', () => {
    renderSearch('Find anything')

    expect(
      screen.getByRole('button', { name: 'Find anything' })
    ).toHaveAttribute('title', 'Find anything (⌘K)')
  })
})
